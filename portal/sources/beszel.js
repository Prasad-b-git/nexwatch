/**
 * NexWatch — Beszel data source adapter
 *
 * Authenticates against Beszel's PocketBase backend with a superuser account
 * and exposes a normalized list of servers with live infra metrics.
 *
 * The browser NEVER talks to PocketBase directly — only this server does.
 *
 * Beszel `systems` record shape (relevant fields):
 *   { id, name, host, port, status: "up"|"down"|"paused"|"pending",
 *     info: { cpu, mp (mem %), dp (disk %), m (cpu model), c (cores),
 *             u (uptime secs), v (agent version), la (load avg [1,5,15]) } }
 */

"use strict";

const PocketBase = require("pocketbase/cjs");

class BeszelSource {
  /**
   * @param {object} opts
   * @param {string} opts.url   Beszel hub base URL (e.g. http://beszel:8090)
   * @param {string} opts.email Superuser email
   * @param {string} opts.password Superuser password
   */
  constructor({ url, email, password }) {
    this.url = url;
    this.email = email;
    this.password = password;
    this.pb = new PocketBase(url);
    this.pb.autoCancellation(false);
    this.connected = false;
  }

  async _ensureAuth() {
    if (this.pb.authStore.isValid) return;
    // Beszel stores admins in the "_superusers" collection (PocketBase v0.22+)
    await this.pb.collection("_superusers").authWithPassword(this.email, this.password);
    this.connected = true;
    // One-time: disable PocketBase's "login from new location" auth alerts.
    // The portal logs in programmatically from changing container IPs, which
    // would spam (and bounce, since users have .local emails) these notices.
    if (!this._authAlertsDisabled) {
      this._authAlertsDisabled = true;
      this._disableAuthAlerts().catch(() => { this._authAlertsDisabled = false; });
    }
  }

  /** Turns off PocketBase authAlert emails on the auth collections. */
  async _disableAuthAlerts() {
    for (const col of ["users", "_superusers"]) {
      try {
        await this.pb.send(`/api/collections/${col}`, {
          method: "PATCH",
          body: { authAlert: { enabled: false } },
        });
      } catch { /* non-fatal */ }
    }
  }

  /**
   * Returns normalized servers:
   *   [{ id, name, host, status, cpu, mem, disk, cores, cpuModel,
   *      uptimeSecs, agentVersion, loadAvg, lastUpdate,
   *      diskTotalGb, diskUsedGb, memTotalGb, memUsedGb }]
   *
   * The systems.info summary only carries percentages. Absolute GB values
   * (total/used disk + memory) live in the system_stats time-series, so we
   * fetch the latest 1-minute stats record per system and merge them in.
   */
  async getServers() {
    try {
      await this._ensureAuth();
      const records = await this.pb.collection("systems").getFullList({
        sort: "name",
        fields: "id,name,host,port,status,info,updated",
      });

      // Fetch latest stats (GB values) for all "up" systems in parallel.
      const statsById = await this._latestStatsBySystem(records);

      this.connected = true;
      return records.map((r) => {
        const info = r.info || {};
        const st = statsById[r.id] || {};
        return {
          id: r.id,
          name: r.name,
          host: r.host,
          status: r.status, // up | down | paused | pending
          cpu: round(info.cpu),
          mem: round(info.mp),
          disk: round(info.dp),
          cores: info.c ?? info.cores ?? null,
          cpuModel: info.m || info.cpuModel || "",
          uptimeSecs: info.u ?? 0,
          agentVersion: info.v || "",
          loadAvg: Array.isArray(info.la) ? info.la : null,
          lastUpdate: r.updated,
          // Absolute GB values (Beszel stores disk/mem in GB as floats)
          diskTotalGb: st.d ?? null,
          diskUsedGb: st.du ?? null,
          memTotalGb: st.m ?? null,
          memUsedGb: st.mu ?? null,
        };
      });
    } catch (err) {
      this.connected = false;
      // Re-auth on next call in case token expired
      this.pb.authStore.clear();
      throw new Error(`Beszel: ${err.message}`);
    }
  }

  /**
   * Returns time-series history for ONE system, for native portal charts.
   * @param {string} systemId
   * @param {string} range  "1h" | "12h" | "24h" | "1w"
   * Each point: { t (ms), cpu, mem, disk, memUsed, memTotal, diskUsed,
   *               diskTotal, netSent, netRecv }
   */
  async getSystemHistory(systemId, range = "1h") {
    await this._ensureAuth();
    // Beszel stores stats at different granularities by `type`. Pick the type +
    // window that gives a reasonable number of points.
    const RANGES = {
      "1h":  { type: "1m",  sinceMs: 1 * 3600e3 },
      "12h": { type: "10m", sinceMs: 12 * 3600e3 },
      "24h": { type: "20m", sinceMs: 24 * 3600e3 },
      "1w":  { type: "120m", sinceMs: 7 * 24 * 3600e3 },
    };
    const r = RANGES[range] || RANGES["1h"];
    const since = new Date(Date.now() - r.sinceMs).toISOString().replace("T", " ");

    const recs = await this.pb.collection("system_stats").getList(1, 1000, {
      filter: `system="${systemId}" && type="${r.type}" && created >= "${since}"`,
      sort: "created",
      fields: "created,stats",
    });

    return recs.items.map((rec) => {
      const s = rec.stats || {};
      return {
        t: new Date(rec.created.replace(" ", "T") + (rec.created.endsWith("Z") ? "" : "Z")).getTime(),
        cpu: round(s.cpu),
        mem: round(s.mp),
        disk: round(s.dp),
        memUsed: s.mu ?? null,
        memTotal: s.m ?? null,
        diskUsed: s.du ?? null,
        diskTotal: s.d ?? null,
        netSent: s.ns ?? 0,    // MB/s
        netRecv: s.nr ?? 0,
      };
    });
  }

  /**
   * Returns { systemId: { d, du, m, mu } } — the latest 1-minute stats record
   * per system. One query per up system; safe for ~20 servers.
   */
  async _latestStatsBySystem(systems) {
    const out = {};
    const upSystems = systems.filter((s) => s.status === "up");
    await Promise.all(
      upSystems.map(async (s) => {
        try {
          const rec = await this.pb.collection("system_stats").getList(1, 1, {
            filter: `system="${s.id}" && type="1m"`,
            sort: "-created",
            fields: "stats",
          });
          if (rec.items.length) {
            const st = rec.items[0].stats || {};
            out[s.id] = { d: st.d, du: st.du, m: st.m, mu: st.mu };
          }
        } catch {
          /* leave undefined — card falls back to percentage only */
        }
      })
    );
    return out;
  }

  // ── Write operations (so the portal replaces Beszel's admin UI) ──────────

  /**
   * Returns the hub's ed25519 public key + version.
   * Needed to generate the agent install command.
   */
  async getHubInfo() {
    await this._ensureAuth();
    const info = await this.pb.send("/api/beszel/info", { method: "GET" });
    return { key: info.key, version: info.v };
  }

  /**
   * Returns (creating if necessary) a universal token agents use to register.
   */
  async getUniversalToken() {
    await this._ensureAuth();
    const res = await this.pb.send("/api/beszel/universal-token", { method: "GET" });
    // Beszel returns { token, active } or similar
    return res.token || res;
  }

  /**
   * Returns the id of a user record (systems require a users relation).
   * Creates a service user on a fresh install if none exists.
   */
  async _anyUserId() {
    // Prefer the user that actually OWNS systems — otherwise the embedded charts
    // authenticate as a user with no systems and every stats query returns 0.
    // We look at an existing system's `users` relation; fall back to the oldest
    // user; finally create one on a fresh install.
    try {
      const sys = await this.pb.collection("systems").getList(1, 1, { fields: "users" });
      const owner = sys.items[0]?.users?.[0];
      if (owner) return owner;
    } catch { /* no systems yet */ }

    const users = await this.pb.collection("users").getList(1, 1, {
      sort: "created", fields: "id",
    });
    if (users.items.length) return users.items[0].id;

    // Fresh install — create a service user (admin role) to own systems.
    const pw = "nexwatch-" + Math.random().toString(36).slice(2, 12);
    const created = await this.pb.collection("users").create({
      email: "service@nexwatch.local",
      password: pw,
      passwordConfirm: pw,
      role: "admin",
      verified: true,
    });
    return created.id;
  }

  /**
   * Registers a new server in Beszel.
   * @param {{name:string, host:string, port?:string}} server
   */
  async createServer({ name, host, port }) {
    await this._ensureAuth();
    const userId = await this._anyUserId();
    const rec = await this.pb.collection("systems").create({
      name,
      host,
      port: port || "45876",
      status: "pending",
      users: [userId],
      info: {},
    });
    return { id: rec.id, name: rec.name, host: rec.host };
  }

  /** Removes a server from Beszel. */
  async deleteServer(id) {
    await this._ensureAuth();
    await this.pb.collection("systems").delete(id);
    return { ok: true };
  }

  // ── SMTP (Beszel uses PocketBase's built-in mailer) ──────────────────────

  /** Returns current SMTP settings (password is never returned by PocketBase). */
  async getSmtp() {
    await this._ensureAuth();
    const s = await this.pb.send("/api/settings", { method: "GET" });
    return {
      enabled: s.smtp?.enabled || false,
      host: s.smtp?.host || "",
      port: s.smtp?.port || 587,
      username: s.smtp?.username || "",
      tls: s.smtp?.tls || false,
      senderAddress: s.meta?.senderAddress || "",
      senderName: s.meta?.senderName || "NexWatch",
    };
  }

  /**
   * Writes SMTP settings into Beszel's PocketBase mailer.
   * @param {object} cfg { host, port, username, password, tls, senderAddress, senderName, enabled }
   */
  async setSmtp(cfg) {
    await this._ensureAuth();
    const smtp = {
      enabled: cfg.enabled !== false,
      host: cfg.host,
      port: Number(cfg.port) || 587,
      username: cfg.username,
      tls: !!cfg.tls,                    // true for port 465 (implicit TLS)
      authMethod: "",                    // PLAIN (default)
    };
    // Only set the password when a real one is provided. Re-saving SMTP to
    // change e.g. the recipient must NOT wipe the stored password (PocketBase
    // never returns it, so the form's password field is usually blank).
    if (cfg.password && cfg.password !== "PLACEHOLDER_KEEP_EXISTING") {
      smtp.password = cfg.password;
    }
    await this.pb.send("/api/settings", {
      method: "PATCH",
      body: {
        meta: {
          senderName: cfg.senderName || "NexWatch",
          senderAddress: cfg.senderAddress || cfg.username,
        },
        smtp,
      },
    });
    return { ok: true };
  }

  /**
   * Registers the recipient address for ALERT emails.
   *
   * CRITICAL: Beszel sends threshold alerts to the email list stored in the
   * OWNING USER's `user_settings.settings.emails` — NOT to the user's login
   * email, and NOT to the SMTP test recipient. If that list is empty, alerts
   * fire internally but no email is ever sent. So whenever SMTP is configured
   * we also write the recipient into every user's alert settings.
   */
  async setAlertRecipientEmail(toEmail) {
    await this._ensureAuth();
    const users = await this.pb.collection("users").getFullList({ fields: "id" });
    for (const u of users) {
      const settings = { emails: [toEmail], webhooks: [] };
      try {
        const existing = await this.pb.collection("user_settings").getFirstListItem(
          `user="${u.id}"`, { fields: "id" }
        );
        await this.pb.collection("user_settings").update(existing.id, { settings });
      } catch {
        await this.pb.collection("user_settings").create({ user: u.id, settings });
      }
    }
    return { ok: true, users: users.length };
  }

  /** Sends a PocketBase test email to `toEmail`. */
  async testSmtp(toEmail) {
    await this._ensureAuth();
    await this.pb.send("/api/settings/test/email", {
      method: "POST",
      body: { email: toEmail, template: "verification" },
    });
    return { ok: true };
  }

  // ── Alert rules (threshold alerts on CPU/Memory/Disk/Status) ─────────────
  // Beszel's `alerts` collection: { name, value, min, system, user, triggered }
  //   name  : "CPU" | "Memory" | "Disk" | "Status" | …
  //   value : threshold percent (for Status it's unused)
  //   min   : sustained minutes before firing (max 60)

  /** Lists alert rules for a system, keyed by metric name. */
  async getAlerts(systemId) {
    await this._ensureAuth();
    const recs = await this.pb.collection("alerts").getFullList({
      filter: `system="${systemId}"`,
      fields: "id,name,value,min,system",
    });
    const byName = {};
    for (const r of recs) byName[r.name] = { id: r.id, value: r.value, min: r.min };
    return byName;
  }

  /**
   * Creates or updates an alert rule for a system+metric.
   * @param {string} systemId
   * @param {string} name   "CPU"|"Memory"|"Disk"|"Status"
   * @param {number} value  threshold %
   * @param {number} min    sustained minutes
   */
  async upsertAlert(systemId, name, value, min) {
    await this._ensureAuth();
    const userId = await this._anyUserId();
    const existing = await this.pb.collection("alerts").getFullList({
      filter: `system="${systemId}" && name="${name}"`, fields: "id",
    });
    const body = {
      name, value: Number(value) || 0, min: Math.min(Number(min) || 1, 60),
      system: systemId, user: userId, triggered: false,
    };
    if (existing.length) {
      await this.pb.collection("alerts").update(existing[0].id, body);
      return { id: existing[0].id, updated: true };
    }
    const rec = await this.pb.collection("alerts").create(body);
    return { id: rec.id, created: true };
  }

  /** Deletes an alert rule for a system+metric (disables it). */
  async deleteAlert(systemId, name) {
    await this._ensureAuth();
    const existing = await this.pb.collection("alerts").getFullList({
      filter: `system="${systemId}" && name="${name}"`, fields: "id",
    });
    for (const r of existing) await this.pb.collection("alerts").delete(r.id);
    return { deleted: existing.length };
  }

  /**
   * Returns the alert trigger history (most recent first), each row:
   *   { id, metric, value, systemName, triggeredAt, resolvedAt|null }
   * resolvedAt null = still active.
   */
  async getAlertHistory(limit = 100) {
    await this._ensureAuth();
    // Map system id -> name for display.
    const systems = await this.pb.collection("systems").getFullList({ fields: "id,name" });
    const nameById = {};
    for (const s of systems) nameById[s.id] = s.name;

    const recs = await this.pb.collection("alerts_history").getList(1, limit, {
      sort: "-created",
      fields: "id,name,value,system,created,resolved",
    });
    return recs.items.map((r) => ({
      id: r.id,
      metric: r.name,                       // CPU | Memory | Disk | Status | …
      value: r.value,
      systemName: nameById[r.system] || "(removed server)",
      triggeredAt: r.created,
      resolvedAt: r.resolved || null,
    }));
  }

  /** Returns the list of all system ids+names (for applying global rules). */
  async listSystemIds() {
    await this._ensureAuth();
    const recs = await this.pb.collection("systems").getFullList({ fields: "id,name" });
    return recs.map((r) => ({ id: r.id, name: r.name }));
  }

  // ── Embedded-UI auth ─────────────────────────────────────────────────────

  /**
   * Returns a PocketBase auth payload for the embedded Beszel UI.
   * The Beszel frontend authenticates as a `users` record (not a superuser),
   * so we ensure a viewer user exists and return a token + record for it.
   * The portal injects this into the iframe's localStorage as `pocketbase_auth`.
   */
  async getViewerAuth() {
    await this._ensureAuth();

    // IMPORTANT: Beszel restricts each `systems` record to the users in its
    // `users` relation. So the embedded UI must authenticate as the user that
    // OWNS the systems — otherwise the system list / stats are empty.
    const password = process.env.BESZEL_VIEWER_PASSWORD || "nexwatch-viewer-pw";

    const ownerId = await this._anyUserId();
    const owner = await this.pb.collection("users").getOne(ownerId, { fields: "id,email" });

    const userPb = new PocketBase(this.url);
    userPb.autoCancellation(false);

    // Try the known password FIRST. Resetting the password on every call rotates
    // the token salt and invalidates all previously-issued tokens (including the
    // one seeded into the iframe), which made charts intermittently empty. Only
    // reset if auth fails (first run / password drifted).
    let authData;
    try {
      authData = await userPb.collection("users").authWithPassword(owner.email, password);
    } catch {
      await this.pb.collection("users").update(owner.id, { password, passwordConfirm: password });
      authData = await userPb.collection("users").authWithPassword(owner.email, password);
    }

    this._viewerToken = authData.token;       // cache for proxy injection
    this._viewerTokenAt = Date.now();
    this._viewerUserId = owner.id;
    return { token: authData.token, record: authData.record };
  }

  /**
   * Returns a viewer token for proxy header injection, refreshing if stale.
   * The embedded Beszel charts query system_stats which require auth; the
   * PocketBase SDK in the iframe doesn't reliably attach the token, so the
   * portal proxy injects it on every Beszel API request.
   */
  async getViewerToken() {
    const ageMs = Date.now() - (this._viewerTokenAt || 0);
    // Tokens are long-lived; refresh hourly to be safe.
    if (!this._viewerToken || ageMs > 3600_000) {
      try { await this.getViewerAuth(); } catch (e) { /* keep old token */ }
    }
    return this._viewerToken || null;
  }

  isConnected() {
    return this.connected;
  }
}

function round(n) {
  if (typeof n !== "number" || Number.isNaN(n)) return 0;
  return Math.round(n * 10) / 10;
}

module.exports = BeszelSource;
