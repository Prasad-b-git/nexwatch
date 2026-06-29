/**
 * NexWatch — Uptime Kuma data source adapter
 *
 * Uptime Kuma has no REST API — it pushes state over Socket.IO. This adapter
 * maintains a persistent Socket.IO connection, logs in, and keeps an in-memory
 * cache of monitors + their latest heartbeat + 24h uptime, refreshed in real time.
 *
 * Normalized monitor shape:
 *   { id, name, type, url, hostname, port, active,
 *     status: "up"|"down"|"pending"|"maintenance",
 *     latencyMs, uptime24h (0-1), msg, tags: [string] }
 */

"use strict";

const { io } = require("socket.io-client");

// Uptime Kuma heartbeat status codes
const STATUS = { 0: "down", 1: "up", 2: "pending", 3: "maintenance" };

class KumaSource {
  /**
   * @param {object} opts
   * @param {string} opts.url   Kuma base URL (e.g. http://uptime-kuma:3001)
   * @param {string} opts.username
   * @param {string} opts.password
   */
  constructor({ url, username, password }) {
    this.url = url;
    this.username = username;
    this.password = password;

    this.monitors = {};   // id -> raw monitor
    this.heartbeats = {}; // id -> latest heartbeat
    this.uptime = {};     // id -> { 24: float }
    this.connected = false;

    this._connect();
  }

  _connect() {
    const socket = io(this.url, {
      transports: ["websocket"],
      reconnection: true,
      reconnectionDelay: 3000,
      timeout: 10000,
    });
    this.socket = socket;

    socket.on("connect", () => {
      this.connected = true;
      console.log("[kuma] connected");
      // First-run: if Kuma has no admin yet, create one with our credentials so
      // the engine is fully provisioned without ever opening its UI.
      socket.emit("needSetup", (need) => {
        if (need) {
          console.log("[kuma] first run — creating admin via setup");
          socket.emit("setup", this.username, this.password, (res) => {
            if (res && res.ok) { console.log("[kuma] admin created"); this._login(); }
            else console.error("[kuma] setup failed:", res && res.msg);
          });
        } else {
          this._login();
        }
      });
    });

    socket.on("disconnect", () => {
      this.connected = false;
      console.warn("[kuma] disconnected, reconnecting…");
    });

    this._login = () => {
      socket.emit("login",
        { username: this.username, password: this.password, token: "" },
        (res) => {
          if (res && res.ok) console.log("[kuma] logged in as", this.username);
          else console.error("[kuma] login failed:", res && res.msg);
        }
      );
    };

    socket.on("connect_error", (e) => {
      this.connected = false;
      console.warn("[kuma] connect_error:", e.message);
    });

    // Full monitor list (keyed by id)
    socket.on("monitorList", (list) => {
      this.monitors = list || {};
      console.log("[kuma] monitorList received:", Object.keys(this.monitors).length, "monitors");
    });

    // Incremental add/update of a single monitor
    socket.on("updateMonitorIntoList", (list) => {
      Object.assign(this.monitors, list || {});
    });

    // Monitor deleted
    socket.on("deleteMonitorFromList", (id) => {
      delete this.monitors[id];
    });

    // Notification list (used to find-or-update the NexWatch SMTP notification)
    socket.on("notificationList", (list) => {
      this._notifications = list || [];
    });

    // Initial heartbeat history per monitor
    socket.on("heartbeatList", (monitorId, list) => {
      if (Array.isArray(list) && list.length) {
        this.heartbeats[monitorId] = list[list.length - 1];
      }
    });

    // Live heartbeat
    socket.on("heartbeat", (beat) => {
      if (beat && beat.monitorID != null) {
        this.heartbeats[beat.monitorID] = beat;
      }
    });

    // Uptime percentages: (monitorID, period, value) — period 24 = 24h
    socket.on("uptime", (monitorId, period, value) => {
      if (!this.uptime[monitorId]) this.uptime[monitorId] = {};
      this.uptime[monitorId][period] = value;
    });
  }

  /** Returns normalized monitors. */
  getMonitors() {
    return Object.values(this.monitors).map((m) => {
      const hb = this.heartbeats[m.id] || null;
      const status = hb ? (STATUS[hb.status] ?? "pending") : "pending";
      return {
        id: m.id,
        name: m.name,
        type: m.type,            // http | tcp | ping | port | ...
        url: m.url || null,
        hostname: m.hostname || null,
        port: m.port || null,
        active: m.active !== false,
        status,
        latencyMs: hb && hb.ping != null ? hb.ping : null,
        uptime24h: this.uptime[m.id]?.[24] ?? null,
        msg: hb ? hb.msg : null,
        tags: Array.isArray(m.tags) ? m.tags.map((t) => t.name || t) : [],
      };
    });
  }

  // ── Write operations (so the portal replaces Kuma's admin UI) ────────────

  /** Promise wrapper around a Socket.IO emit with ack callback. */
  _emit(event, ...args) {
    return new Promise((resolve, reject) => {
      if (!this.connected) return reject(new Error("Kuma not connected"));
      const timeout = setTimeout(() => reject(new Error(`Kuma '${event}' timed out`)), 15000);
      this.socket.emit(event, ...args, (res) => {
        clearTimeout(timeout);
        if (res && res.ok) resolve(res);
        else reject(new Error((res && res.msg) || `Kuma '${event}' failed`));
      });
    });
  }

  /** Find-or-create a tag by name; returns its id (cached). */
  async _ensureTag(name) {
    if (!this._tagCache) this._tagCache = {};
    if (this._tagCache[name]) return this._tagCache[name];

    // Try to find existing tag
    const existing = await new Promise((resolve) => {
      this.socket.emit("getTags", (res) => resolve(res && res.ok ? res.tags : []));
    });
    const found = (existing || []).find((t) => t.name === name);
    if (found) {
      this._tagCache[name] = found.id;
      return found.id;
    }
    // Create it
    const res = await this._emit("addTag", { name, color: "#1a7bff" });
    this._tagCache[name] = res.tag.id;
    return res.tag.id;
  }

  /**
   * Creates a monitor. `serverTag` (the Beszel server name) is attached as a
   * tag so the unify layer links it to that server automatically.
   *
   * @param {object} m  partial monitor (name, type, url|hostname, port, etc.)
   * @param {string} [serverTag]
   */
  async createMonitor(m, serverTag) {
    // Sensible defaults Kuma's "add" handler expects. Several fields have
    // NOT NULL DB constraints and must be present even when empty.
    const monitor = {
      type: "http",
      interval: 60,
      retryInterval: 60,
      resendInterval: 0,
      maxretries: 3,
      timeout: 30,
      method: "GET",
      accepted_statuscodes: ["200-299"],
      notificationIDList: {},
      conditions: [],            // NOT NULL — must be an array
      kafkaProducerBrokers: [],  // stringified by Kuma; must not be undefined
      kafkaProducerSaslOptions: {},
      rabbitmqNodes: [],
      active: true,
      upsideDown: false,
      ...m,
    };
    const res = await this._emit("add", monitor);
    const monitorID = res.monitorID;

    if (serverTag) {
      try {
        const tagId = await this._ensureTag(serverTag);
        await this._emit("addMonitorTag", tagId, monitorID, "");
      } catch (e) {
        console.warn("[kuma] tag attach failed:", e.message);
      }
    }
    return { id: monitorID };
  }

  /** Fetches the full config of one monitor (for editing). */
  async getMonitor(id) {
    const res = await this._emit("getMonitor", Number(id));
    return res.monitor;
  }

  /**
   * Edits an existing monitor. Fetches the current full config, merges the
   * provided fields, and saves — so required fields aren't dropped.
   * @param {number} id
   * @param {object} changes  partial fields to update (name, url, keyword, hostname, port, type…)
   */
  async editMonitor(id, changes) {
    const current = await this.getMonitor(id);
    // accepted_statuscodes comes back as JSON string; editMonitor wants an array
    let accepted = current.accepted_statuscodes;
    if (typeof current.accepted_statuscodes_json === "string") {
      try { accepted = JSON.parse(current.accepted_statuscodes_json); } catch {}
    }
    const merged = {
      ...current,
      accepted_statuscodes: accepted || ["200-299"],
      conditions: Array.isArray(current.conditions) ? current.conditions : [],
      ...changes,
      id: Number(id),
    };
    await this._emit("editMonitor", merged);
    return { ok: true };
  }

  /** Deletes a monitor by id. */
  async deleteMonitor(id) {
    await this._emit("deleteMonitor", id);
    return { ok: true };
  }

  /**
   * Deletes every monitor linked to a server (by its tag === serverName).
   * Used when a server is removed so its checks don't become orphans.
   * Returns the number deleted.
   */
  async deleteMonitorsByTag(serverName) {
    const tag = String(serverName).toLowerCase();
    const ids = Object.values(this.monitors)
      .filter((m) => (m.tags || []).some((t) => String(t.name || t).toLowerCase() === tag))
      .map((m) => m.id);
    for (const id of ids) {
      try { await this._emit("deleteMonitor", id); }
      catch (e) { console.warn(`[kuma] could not delete monitor ${id}:`, e.message); }
    }
    return ids.length;
  }

  // ── SMTP notification ────────────────────────────────────────────────────

  /** Builds the Kuma SMTP notification object from a generic config. */
  _smtpNotification(cfg) {
    return {
      type: "smtp",
      name: "NexWatch Email",
      isDefault: true,             // auto-applies to all monitors
      applyExisting: true,         // attach to monitors that already exist
      smtpHost: cfg.host,
      smtpPort: Number(cfg.port) || 587,
      smtpSecure: !!cfg.tls,       // true for 465
      smtpIgnoreSTARTTLS: false,
      smtpUsername: cfg.username,
      smtpPassword: cfg.password,
      customSubject: "[NexWatch] {{NAME}} is {{STATUS}}",
      smtpFrom: cfg.senderAddress || cfg.username,
      smtpTo: cfg.toEmail || cfg.username,
      smtpCC: "",
      smtpBCC: "",
    };
  }

  /** Creates or updates the NexWatch SMTP notification. */
  async setSmtp(cfg) {
    const notification = this._smtpNotification(cfg);
    const existingId = (this._notifications || []).find((n) => n.name === "NexWatch Email")?.id || null;
    const res = await this._emit("addNotification", notification, existingId);
    return { id: res.id };
  }

  /** Sends a Kuma test email using the given config. */
  async testSmtp(cfg) {
    const notification = this._smtpNotification(cfg);
    await this._emit("testNotification", notification);
    return { ok: true };
  }

  isConnected() {
    return this.connected;
  }
}

module.exports = KumaSource;
