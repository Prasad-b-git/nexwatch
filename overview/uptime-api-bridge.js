/**
 * NexWatch — Uptime Kuma API Bridge
 *
 * Uptime Kuma does not expose a public REST API; it uses Socket.IO.
 * This tiny Express server connects to Uptime Kuma via Socket.IO,
 * caches the monitor + heartbeat state, and exposes a simple REST
 * endpoint consumed by the overview page at GET /monitors.
 *
 * Deploy: runs as a Docker service ("uptime-api-bridge") on the
 * internal Docker network; nginx proxies /uptime-api/ -> :4000.
 *
 * Dependencies (package.json already in nexwatch/overview/):
 *   express socket.io-client
 */

"use strict";

const express  = require("express");
const { io }   = require("socket.io-client");

const KUMA_URL  = process.env.KUMA_URL  || "http://uptime-kuma:3001";
const KUMA_USER = process.env.KUMA_USER || "";
const KUMA_PASS = process.env.KUMA_PASS || "";
const PORT      = parseInt(process.env.PORT || "4000", 10);

// ── In-memory state cache ──────────────────────────────────────────────────
const state = {
  monitors:   {},   // id -> monitor object
  heartbeats: {},   // id -> latest heartbeat
  uptimes:    {},   // id -> { day: float (0-1) }
  connected:  false,
};

// ── Socket.IO client ───────────────────────────────────────────────────────
let socket;

function connect() {
  socket = io(KUMA_URL, {
    transports: ["websocket"],
    reconnection: true,
    reconnectionDelay: 3000,
    timeout: 10000,
  });

  socket.on("connect", () => {
    state.connected = true;
    console.log("[bridge] connected to Uptime Kuma");
    if (KUMA_USER && KUMA_PASS) {
      socket.emit("login", { username: KUMA_USER, password: KUMA_PASS }, (res) => {
        if (res.ok) console.log("[bridge] logged in as", KUMA_USER);
        else        console.error("[bridge] login failed:", res);
      });
    }
  });

  socket.on("disconnect", () => {
    state.connected = false;
    console.warn("[bridge] disconnected from Uptime Kuma, will reconnect…");
  });

  socket.on("monitorList", (list) => {
    state.monitors = list;
  });

  socket.on("heartbeatList", (id, list, _overwrite) => {
    if (Array.isArray(list) && list.length > 0) {
      state.heartbeats[id] = list[list.length - 1];
    }
  });

  socket.on("heartbeat", (beat) => {
    state.heartbeats[beat.monitorID] = beat;
  });

  socket.on("uptime", (id, duration, value) => {
    if (!state.uptimes[id]) state.uptimes[id] = {};
    if (duration === 24) state.uptimes[id].day = value;
  });
}

connect();

// ── Express REST layer ─────────────────────────────────────────────────────
const app = express();

app.use((_req, res, next) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  next();
});

/** GET /monitors — returns all active monitors with latest heartbeat + 24h uptime */
app.get("/monitors", (_req, res) => {
  const monitors = Object.values(state.monitors).map((m) => ({
    id:          m.id,
    name:        m.name,
    type:        m.type,
    url:         m.url,
    active:      m.active,
    heartbeat:   state.heartbeats[m.id] ?? null,
    uptime_24h:  state.uptimes[m.id]?.day ?? null,
  }));
  res.json({ connected: state.connected, monitors });
});

/** GET /health — liveness probe */
app.get("/health", (_req, res) => {
  res.json({ ok: true, connected: state.connected, monitors: Object.keys(state.monitors).length });
});

app.listen(PORT, () => console.log(`[bridge] listening on :${PORT}`));
