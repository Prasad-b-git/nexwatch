/**
 * NexWatch — Unified Portal backend
 *
 * The COMPLETE product. Beszel and Kuma are invisible engines behind it:
 *   - reads infra metrics from Beszel (PocketBase REST)
 *   - reads uptime checks from Kuma (Socket.IO)
 *   - WRITES to both (add/remove servers, add/remove checks) so their admin
 *     dashboards are never needed
 *   - has its own single login; engine credentials stay server-side
 *
 * Browser only ever talks to this service. Beszel/Kuma ports are not exposed.
 *
 * Public:
 *   GET  /                    dashboard (redirects to /login if no session)
 *   GET  /login               login page
 *   POST /api/login           { user, pass } -> sets session cookie
 *   POST /api/logout
 *
 * Authenticated:
 *   GET    /api/overview              unified snapshot
 *   GET    /api/hub-info              { key, version, agentInstall }
 *   POST   /api/servers              { name, host, port? }  -> add server
 *   DELETE /api/servers/:id          remove server
 *   POST   /api/servers/:id/checks   bulk-create the standard check set
 *   POST   /api/checks               { name, type, ... , serverTag }
 *   DELETE /api/checks/:id
 */

"use strict";

const path = require("path");
const express = require("express");
const cookieParser = require("cookie-parser");
const { createProxyMiddleware } = require("http-proxy-middleware");

const BeszelSource = require("./sources/beszel");
const KumaSource = require("./sources/kuma");
const { unify } = require("./unify");
const auth = require("./auth");
const store = require("./config-store");
const { verifySmtp, sendAlertEmail } = require("./email");
const AlertWatcher = require("./alert-watcher");

// ── Config ───────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || "5000", 10);
const PUBLIC_DOMAIN = process.env.PUBLIC_DOMAIN || "https://monitor.example.com";

const beszel = new BeszelSource({
  url: process.env.BESZEL_URL || "http://beszel:8090",
  email: process.env.BESZEL_EMAIL || "",
  password: process.env.BESZEL_PASSWORD || "",
});

const kuma = new KumaSource({
  url: process.env.KUMA_URL || "http://uptime-kuma:3001",
  username: process.env.KUMA_USER || "admin",
  password: process.env.KUMA_PASS || "",
});

// ── Snapshot cache ───────────────────────────────────────────────────────────
let snapshot = {
  summary: null, servers: [], unmatchedMonitors: [],
  sources: { beszel: false, kuma: false }, updatedAt: null, error: null,
};

async function refresh() {
  try {
    const servers = await beszel.getServers();
    const monitors = kuma.getMonitors();
    const u = unify(servers, monitors);
    snapshot = {
      ...u,
      sources: { beszel: beszel.isConnected(), kuma: kuma.isConnected() },
      updatedAt: new Date().toISOString(), error: null,
    };
  } catch (err) {
    const monitors = kuma.getMonitors();
    snapshot = {
      ...snapshot, unmatchedMonitors: monitors,
      sources: { beszel: false, kuma: kuma.isConnected() },
      updatedAt: new Date().toISOString(), error: err.message,
    };
    console.error("[refresh]", err.message);
  }
}
const REFRESH_MS = parseInt(process.env.REFRESH_MS || "10000", 10);
refresh();
setInterval(refresh, REFRESH_MS);

// ── App ──────────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());
app.use(cookieParser());

const pub = path.join(__dirname, "public");

// ── Embedded Beszel UI (charts) ──────────────────────────────────────────────
// We proxy Beszel's HTTP server through the portal so its rich charts can be
// shown in an iframe, same-origin, inside the portal shell. Beszel's frontend
// uses ROOT-absolute asset paths (/assets, /static, /api, /_), so we proxy those
// namespaces at the portal root. The Beszel app HTML is reached at /beszel-app.
const BESZEL_URL = process.env.BESZEL_URL || "http://beszel:8090";

// Beszel is configured with APP_URL=.../beszel-app, so its HTML references assets
// as /beszel-app/assets/… BUT Beszel's file server actually serves them at
// /assets/… (the base path applies only to the HTML/router, not file routes).
// So we strip the /beszel-app prefix on the way to Beszel. The SPA's client-side
// router still uses BASE_PATH from the injected HTML, so navigation works.
// CSS injected into Beszel's HTML to hide its own chrome (navbar, footer,
// add-system button) so the embedded view shows ONLY the charts — making it
// feel like a native part of the portal, not "Beszel inside an iframe".
const HIDE_BESZEL_CHROME = `
<style id="nexwatch-embed">
  /* Beszel's navbar: a flex row with h-14/h-16 + bg-card + rounded-md my-4.
     Hiding by this class signature removes the engine's own chrome so the
     embed shows only the charts. */
  .h-14.bg-card.rounded-md, .md\\:h-16.bg-card { display: none !important; }
  /* footer repo link / version row */
  a[href*="github.com"] { display: none !important; }
</style>
<script id="nexwatch-goto">
  // If the embed asked us to open a specific system, wait for the SPA's systems
  // list to render on the home page, then client-side navigate (link click) so
  // the systems store stays populated and the charts load.
  (function () {
    try {
      var sid = sessionStorage.getItem('nexwatch_goto_system');
      window.__nwGoto = { sid: sid, state: 'init', tries: 0 };
      if (!sid) return;
      var linkStableFor = 0;
      var iv = setInterval(function () {
        window.__nwGoto.tries++;
        // Already on the system page? done.
        if (location.pathname.indexOf('/system/' + sid) !== -1) {
          window.__nwGoto.state = 'arrived';
          clearInterval(iv); sessionStorage.removeItem('nexwatch_goto_system'); return;
        }
        var links = document.querySelectorAll('a[href*="/system/"]');
        var target = null;
        for (var i = 0; i < links.length; i++) {
          if (links[i].getAttribute('href').indexOf('/system/' + sid) !== -1) { target = links[i]; break; }
        }
        window.__nwGoto.linkCount = links.length;
        // Require the link to be present for several consecutive checks AND wait
        // a minimum time, so the React systems store is fully settled before we
        // navigate (clicking too early renders a blank system page).
        if (target) {
          linkStableFor++;
          window.__nwGoto.state = 'waiting-stable(' + linkStableFor + ')';
          if (linkStableFor >= 5 && window.__nwGoto.tries >= 8) {
            window.__nwGoto.state = 'clicking';
            clearInterval(iv);
            sessionStorage.removeItem('nexwatch_goto_system');
            target.click();
          }
        } else {
          linkStableFor = 0;
          if (window.__nwGoto.tries > 100) { window.__nwGoto.state = 'timeout'; clearInterval(iv); }
        }
      }, 200);
    } catch (e) { window.__nwGoto = { error: e.message }; }
  })();
</script>`;

// Keep a fresh viewer token in memory so the proxy can inject it synchronously.
let proxyViewerToken = null;
async function refreshProxyToken() {
  // Force a FRESH viewer auth (don't reuse a possibly-stale cached token that
  // may belong to a user without system access).
  try { const { token } = await beszel.getViewerAuth(); proxyViewerToken = token; }
  catch (e) { /* keep previous */ }
}
refreshProxyToken();
setInterval(refreshProxyToken, 10 * 60 * 1000); // every 10 min

const beszelProxy = createProxyMiddleware({
  target: BESZEL_URL,
  changeOrigin: true,
  ws: true, // PocketBase realtime / SSE
  pathRewrite: { "^/beszel-app": "" },
  selfHandleResponse: true,
  onProxyReq: (proxyReq, req) => {
    // The embedded Beszel SPA queries protected collections (system_stats, etc.)
    // but the PocketBase SDK in the iframe doesn't reliably attach a valid token.
    // We inject the portal's fresh viewer token, BUT only for DATA reads — never
    // for auth endpoints (auth-refresh/auth-with-password), or we'd clobber the
    // SDK's own session handling and bounce it to Beszel's login screen.
    const url = req.url || "";
    const isApi = url.includes("/api/");
    const isAuthEndpoint = url.includes("/auth-"); // auth-refresh, auth-with-password
    // The chart's stats reads are the ONLY place the SDK sends a token that
    // returns 0 rows (its session user doesn't match the stats' owner filter).
    // For those two collections we FORCE our viewer token, which does have
    // access. We override here (not just fallback) because the SDK always sends
    // its own (wrong) token. Everything else keeps the SDK's own auth so the
    // SPA's session/render isn't disturbed.
    const isStatsRead =
      url.includes("system_stats") || url.includes("container_stats");
    if (isStatsRead && proxyViewerToken) {
      // Strip the portal cookie — PocketBase may read an auth token from cookies
      // and prefer it over our header, returning 0 rows. Force OUR token only.
      proxyReq.removeHeader("Cookie");
      proxyReq.removeHeader("cookie");
      proxyReq.removeHeader("Authorization");
      proxyReq.removeHeader("authorization");
      proxyReq.setHeader("Authorization", proxyViewerToken);
    } else if (isApi && !isAuthEndpoint && proxyViewerToken && !proxyReq.getHeader("Authorization")) {
      proxyReq.setHeader("Authorization", proxyViewerToken);
    }
  },
  onProxyRes: (proxyRes, req, res) => {
    const ct = proxyRes.headers["content-type"] || "";

    // Only buffer + rewrite HTML (to inject chrome-hiding CSS). Everything else
    // — assets, JSON, and especially SSE (/api/realtime, text/event-stream) —
    // must STREAM through untouched, or the live data subscription breaks and
    // the charts never render.
    if (!ct.includes("text/html")) {
      res.status(proxyRes.statusCode || 200);
      for (const [k, v] of Object.entries(proxyRes.headers)) res.setHeader(k, v);
      proxyRes.pipe(res);
      return;
    }

    const chunks = [];
    proxyRes.on("data", (c) => chunks.push(c));
    proxyRes.on("end", () => {
      let body = Buffer.concat(chunks).toString("utf8");
      body = body.replace("</head>", `${HIDE_BESZEL_CHROME}</head>`);
      res.status(proxyRes.statusCode || 200);
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (k.toLowerCase() === "content-length") continue;
        res.setHeader(k, v);
      }
      res.end(body);
    });
  },
});
app.use("/beszel-app", beszelProxy);

// ── Auth routes ──────────────────────────────────────────────────────────────
app.post("/api/login", (req, res) => {
  const { user, pass } = req.body || {};
  if (!auth.checkCredentials(user, pass)) {
    return res.status(401).json({ error: "Invalid username or password" });
  }
  res.cookie(auth.COOKIE, auth.issueToken(), {
    httpOnly: true,
    sameSite: "lax",
    secure: req.headers["x-forwarded-proto"] === "https",
    maxAge: auth.SESSION_HOURS * 3600_000,
  });
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  res.clearCookie(auth.COOKIE);
  res.json({ ok: true });
});

// ── Agent installer (public, served as a shell script) ───────────────────────
// Agents have no session, so this must be unauthenticated. The script itself
// carries no secrets — the hub key + name are passed by the operator via env.
const fs = require("fs");
app.get("/install-agent.sh", (_req, res) => {
  res.type("text/x-shellscript");
  res.set("Cache-Control", "no-store");
  fs.createReadStream(path.join(pub, "install-agent.sh")).pipe(res);
});
app.get("/uninstall-agent.sh", (_req, res) => {
  res.type("text/x-shellscript");
  res.set("Cache-Control", "no-store");
  fs.createReadStream(path.join(pub, "uninstall-agent.sh")).pipe(res);
});

// ── Embedded Beszel charts: auth bootstrap ───────────────────────────────────
// Returns a tiny HTML page that seeds Beszel's PocketBase auth into localStorage
// then loads the Beszel SPA at the requested system. Loaded as the iframe src.
// Auth-gated by the portal session (?sid not needed — uses the cookie).
app.get("/embed/system/:id", auth.requireAuth, async (req, res) => {
  try {
    const { token, record } = await beszel.getViewerAuth();
    const systemId = String(req.params.id).replace(/[^a-zA-Z0-9]/g, "");
    const pbAuth = JSON.stringify({ token, record });
    res.set("Cache-Control", "no-store");
    res.type("html").send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>NexWatch Metrics</title>
<style>html,body{margin:0;height:100%;background:#0d1117}</style></head>
<body>
<script>
  // Seed Beszel's PocketBase auth so the embedded SPA is already logged in.
  try {
    localStorage.setItem('pocketbase_auth', ${JSON.stringify(pbAuth)});
    localStorage.setItem('lo', '');          // clear any "logged out" flag
    localStorage.setItem('ui-theme', 'dark');
    // Tell the Beszel app (once loaded) which system to open. Beszel's charts
    // only load after the systems LIST is populated (home route does that), so
    // we land on the home page and let it auto-navigate to the system without a
    // full reload (which would re-empty the systems store and hang the charts).
    sessionStorage.setItem('nexwatch_goto_system', '${systemId}');
  } catch (e) {}
  // Go straight to the system detail page.
  location.replace('/beszel-app/system/${systemId}');
</script>
</body></html>`);
  } catch (e) {
    res.status(502).type("html").send(`<p style="color:#fff;font-family:sans-serif">Could not load metrics: ${e.message}</p>`);
  }
});

// ── Public pages ─────────────────────────────────────────────────────────────
app.get("/login", (_req, res) => res.sendFile(path.join(pub, "login.html")));

app.get("/", (req, res) => {
  if (!auth.verifyToken(req.cookies?.[auth.COOKIE])) return res.redirect("/login");
  res.sendFile(path.join(pub, "index.html"));
});

// ── Authenticated API ────────────────────────────────────────────────────────
app.get("/api/overview", auth.requireAuth, (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(snapshot);
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    sources: { beszel: beszel.isConnected(), kuma: kuma.isConnected() },
    servers: snapshot.servers.length, updatedAt: snapshot.updatedAt,
  });
});

// Hub info + ready-to-paste agent install command
app.get("/api/hub-info", auth.requireAuth, async (_req, res) => {
  try {
    const info = await beszel.getHubInfo();
    // The script is downloaded over the web URL (ngrok/https), but the agent's
    // tunnel must reach Beszel's raw TCP port 45876 directly — which an HTTP
    // tunnel cannot carry. AGENT_HUB is the directly-reachable host:port.
    const agentHub = process.env.AGENT_HUB
      || `${PUBLIC_DOMAIN.replace(/^https?:\/\//, "")}:45876`;
    const agentInstall =
      `curl -sSL ${PUBLIC_DOMAIN}/install-agent.sh | ` +
      `NEXWATCH_HUB="${agentHub}" ` +
      `NEXWATCH_KEY="${info.key}" ` +
      `NEXWATCH_NAME="<server-name>" bash`;
    res.json({ ...info, agentHub, agentInstall });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Add a server (registers in Beszel)
app.post("/api/servers", auth.requireAuth, async (req, res) => {
  try {
    const { name, host, port } = req.body || {};
    if (!name || !host) return res.status(400).json({ error: "name and host are required" });
    const created = await beszel.createServer({ name, host, port });
    await refresh();
    res.json(created);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Remove a server. Unregisters it from the hub AND returns the command to
// uninstall the agent from the actual server (the agent keeps running until
// it's removed on the box itself).
app.delete("/api/servers/:id", auth.requireAuth, async (req, res) => {
  try {
    // Find the server's name BEFORE deleting (needed to remove its checks).
    const srv = snapshot.servers.find((s) => s.id === req.params.id);
    const serverName = srv ? srv.name : null;

    await beszel.deleteServer(req.params.id);

    // Also delete this server's uptime checks so they don't become orphans.
    let checksRemoved = 0;
    if (serverName) {
      try { checksRemoved = await kuma.deleteMonitorsByTag(serverName); }
      catch (e) { console.warn("[delete-server] check cleanup:", e.message); }
    }

    await refresh();
    const uninstallCmd = `curl -sSL ${PUBLIC_DOMAIN}/uninstall-agent.sh | bash`;
    res.json({ ok: true, uninstallCmd, checksRemoved });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ── Alert rules (CPU/Memory/Disk/Status thresholds) ─────────────────────────

const ALERT_METRICS = ["CPU", "Memory", "Disk", "Status"];

// Get a server's alert rules
app.get("/api/servers/:id/alerts", auth.requireAuth, async (req, res) => {
  try {
    res.json(await beszel.getAlerts(req.params.id));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Set a server's alert rules. Body: { CPU:{value,min,enabled}, Memory:{…}, … }
app.put("/api/servers/:id/alerts", auth.requireAuth, async (req, res) => {
  try {
    const rules = req.body || {};
    const results = {};
    for (const metric of ALERT_METRICS) {
      const r = rules[metric];
      if (!r || r.enabled === false) {
        await beszel.deleteAlert(req.params.id, metric);
        results[metric] = "off";
      } else {
        await beszel.upsertAlert(req.params.id, metric, r.value, r.min);
        results[metric] = "on";
      }
    }
    res.json({ ok: true, results });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Time-series history for native charts
app.get("/api/servers/:id/history", auth.requireAuth, async (req, res) => {
  try {
    const range = ["1h", "12h", "24h", "1w"].includes(req.query.range) ? req.query.range : "1h";
    res.set("Cache-Control", "no-store");
    res.json(await beszel.getSystemHistory(req.params.id, range));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Alert trigger history (most recent first)
app.get("/api/alerts/history", auth.requireAuth, async (_req, res) => {
  try {
    res.json(await beszel.getAlertHistory(100));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Apply a set of alert rules to ALL servers (global defaults).
app.put("/api/alerts/global", auth.requireAuth, async (req, res) => {
  try {
    const rules = req.body || {};
    const systems = await beszel.listSystemIds();
    let applied = 0;
    for (const sys of systems) {
      for (const metric of ALERT_METRICS) {
        const r = rules[metric];
        if (!r || r.enabled === false) await beszel.deleteAlert(sys.id, metric);
        else await beszel.upsertAlert(sys.id, metric, r.value, r.min);
      }
      applied++;
    }
    res.json({ ok: true, serversApplied: applied });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Bulk-create the standard Odoo-stack check set for a server
app.post("/api/servers/:id/checks", auth.requireAuth, async (req, res) => {
  try {
    const { name, host, odooDomain } = req.body || {};
    if (!name || !host) return res.status(400).json({ error: "name and host required" });
    const created = [];

    if (odooDomain) {
      // Strip any scheme/trailing slash the user pasted so we don't end up with
      // https://https://… (a common mistake that breaks the check).
      const cleanDomain = String(odooDomain)
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .trim();
      created.push(await kuma.createMonitor({
        name: `${name} — Odoo Web`, type: "http",
        url: `https://${cleanDomain}/web/login`,
        keyword: "Odoo", accepted_statuscodes: ["200-299"],
      }, name));
    }
    created.push(await kuma.createMonitor({ name: `${name} — nginx 443`, type: "port", hostname: host, port: 443 }, name));
    created.push(await kuma.createMonitor({ name: `${name} — Ping`, type: "ping", hostname: host }, name));
    // NOTE: PostgreSQL (:5432) is intentionally NOT checked over the public
    // internet — it must not be exposed externally, so an external TCP check
    // would always (correctly) fail. Postgres health is implied by the Odoo
    // HTTP check (Odoo can't serve without its database). To monitor Postgres
    // directly, use the agent's systemd service reporting on the server itself.

    res.json({ ok: true, created: created.length });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Add a single custom check
app.post("/api/checks", auth.requireAuth, async (req, res) => {
  try {
    const { serverTag, ...monitor } = req.body || {};
    if (!monitor.name || !monitor.type) return res.status(400).json({ error: "name and type required" });
    const created = await kuma.createMonitor(monitor, serverTag);
    res.json(created);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Get one check's config (for the edit form)
app.get("/api/checks/:id", auth.requireAuth, async (req, res) => {
  try {
    const m = await kuma.getMonitor(Number(req.params.id));
    res.json({
      id: m.id, name: m.name, type: m.type, url: m.url || "",
      keyword: m.keyword || "", hostname: m.hostname || "", port: m.port || "",
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Edit a check
app.patch("/api/checks/:id", auth.requireAuth, async (req, res) => {
  try {
    const changes = req.body || {};
    await kuma.editMonitor(Number(req.params.id), changes);
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Delete a check
app.delete("/api/checks/:id", auth.requireAuth, async (req, res) => {
  try {
    await kuma.deleteMonitor(Number(req.params.id));
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ── SMTP + email template (the portal sends branded alert emails itself) ─────

// Current SMTP + template config (password redacted)
app.get("/api/smtp", auth.requireAuth, (_req, res) => {
  res.json(store.safeGet());
});

// Save SMTP creds + recipient + template. The portal keeps its own copy (it
// needs the password to send), still configures Kuma (for uptime emails), and
// DISABLES Beszel's plain-text mailer so you only get the branded portal email.
app.post("/api/smtp", auth.requireAuth, async (req, res) => {
  const body = req.body || {};
  if (!body.host || !body.username) {
    return res.status(400).json({ error: "host and username are required" });
  }
  const recipient = body.toEmail || body.username;

  // Persist for the portal mailer (keeps existing password if blank/placeholder).
  const password = body.password && body.password !== "********" ? body.password : "";
  store.save({
    smtp: {
      host: body.host, port: Number(body.port) || 587, username: body.username,
      password, tls: !!body.tls, senderAddress: body.senderAddress || body.username,
    },
    recipient,
    template: body.template || undefined,
  });

  const results = { portal: "ok", kuma: null, beszelDisabled: null };

  // Kuma still sends its own uptime notifications via SMTP (it has no template
  // engine we can fully replace cheaply). Configure it too.
  try { await kuma.setSmtp(body); results.kuma = "ok"; }
  catch (e) { results.kuma = e.message; }

  // Turn OFF Beszel's built-in plain email so we don't double-send. We clear
  // the user_settings alert email list — Beszel then logs history but sends no
  // email, while the portal watcher sends the branded one.
  try { await beszel.setAlertRecipientEmail(""); results.beszelDisabled = "ok"; }
  catch (e) { results.beszelDisabled = e.message; }

  res.json({ ok: true, results });
});

// Test the SMTP CONNECTION (verify creds without sending). Uses typed-in values
// if a password is provided, else the saved one. Surfaces the real provider error.
app.post("/api/smtp/verify", auth.requireAuth, async (req, res) => {
  const body = req.body || {};
  const saved = store.load().smtp;
  const smtp = {
    host: body.host || saved.host,
    port: body.port || saved.port,
    username: body.username || saved.username,
    password: body.password && body.password !== "********" ? body.password : saved.password,
    tls: body.tls !== undefined ? !!body.tls : saved.tls,
  };
  if (!smtp.host || !smtp.username || !smtp.password) {
    return res.status(400).json({ error: "host, username and password are required to test" });
  }
  try {
    await verifySmtp(smtp);
    res.json({ ok: true, message: "Connection + login succeeded ✓" });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Send a branded TEST email through the portal mailer.
app.post("/api/smtp/test", auth.requireAuth, async (req, res) => {
  const body = req.body || {};
  const cfg = store.load();
  const smtp = {
    host: body.host || cfg.smtp.host,
    port: body.port || cfg.smtp.port,
    username: body.username || cfg.smtp.username,
    password: body.password && body.password !== "********" ? body.password : cfg.smtp.password,
    tls: body.tls !== undefined ? !!body.tls : cfg.smtp.tls,
    senderAddress: body.senderAddress || cfg.smtp.senderAddress || cfg.smtp.username,
  };
  const to = body.toEmail || cfg.recipient || smtp.username;
  if (!smtp.host || !smtp.password || !to) {
    return res.status(400).json({ error: "SMTP host, password and a recipient are required" });
  }
  try {
    await sendAlertEmail(smtp, to, {
      kind: "resolved", scope: "infra", server: "Test Server",
      title: "Test alert email", metric: "CPU", value: 80,
      detail: "This is a test of your NexWatch branded alert email. If you can read this, alerts will be delivered.",
      link: process.env.PUBLIC_DOMAIN ? `${process.env.PUBLIC_DOMAIN}/` : "",
    }, cfg.template);
    res.json({ ok: true, message: `Test email sent to ${to} ✓` });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Static assets (css/js/icon) — but NOT index.html directly (gated above)
app.use(express.static(pub, { index: false }));

// Start the alert watcher — polls Beszel history and sends branded emails.
const alertWatcher = new AlertWatcher({ beszel, intervalMs: 30000 });
alertWatcher.start();

app.listen(PORT, () => {
  console.log(`[nexwatch-portal] listening on :${PORT}`);
});
