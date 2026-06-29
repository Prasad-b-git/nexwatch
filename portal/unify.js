/**
 * NexWatch — Unification layer
 *
 * Combines Beszel servers (infra metrics) and Kuma monitors (uptime checks)
 * into ONE per-server view. This is the core value of the product: each
 * physical server appears once, carrying both its CPU/MEM/DISK metrics AND
 * its HTTP/TCP/ping checks.
 *
 * MATCHING STRATEGY (in priority order):
 *   1. Explicit tag: a Kuma monitor tagged with the Beszel server's name
 *      (e.g. tag "prod-01") is attached to that server. ← recommended,
 *      and exactly what monitor-templates/full-stack-template.json produces.
 *   2. Hostname/IP match: monitor.hostname === server.host.
 *   3. URL host match: the host portion of monitor.url matches server.host
 *      or server.name.
 *
 * Monitors that match no server are returned under `unmatchedMonitors` so
 * nothing is silently dropped.
 */

"use strict";

/**
 * @param {Array} servers  normalized Beszel servers
 * @param {Array} monitors normalized Kuma monitors
 * @returns {{ servers: Array, unmatchedMonitors: Array, summary: object }}
 */
function unify(servers, monitors) {
  // Index monitors so each is assigned to at most one server.
  const assigned = new Set();

  const unifiedServers = servers.map((srv) => {
    const srvMonitors = monitors.filter((m) => {
      if (assigned.has(m.id)) return false;
      if (matches(srv, m)) {
        assigned.add(m.id);
        return true;
      }
      return false;
    });

    // Derive a combined health for the server:
    //   - "down" if the agent is down OR any of its uptime checks is down
    //   - "degraded" if metrics are critical (cpu/mem/disk >= 90)
    //   - "up" otherwise
    const anyMonitorDown = srvMonitors.some((m) => m.active && m.status === "down");
    const metricsCritical =
      srv.cpu >= 90 || srv.mem >= 90 || srv.disk >= 90;

    let health = "up";
    if (srv.status === "down" || anyMonitorDown) health = "down";
    else if (srv.status === "paused" || srv.status === "pending") health = "unknown";
    else if (metricsCritical) health = "degraded";

    return {
      ...srv,
      health,
      monitors: srvMonitors,
      monitorsSummary: {
        total: srvMonitors.length,
        up: srvMonitors.filter((m) => m.status === "up").length,
        down: srvMonitors.filter((m) => m.status === "down").length,
      },
    };
  });

  const unmatchedMonitors = monitors.filter((m) => !assigned.has(m.id));

  // Top-level summary for the header cards.
  const summary = {
    servers: {
      total: servers.length,
      up: unifiedServers.filter((s) => s.status === "up").length,
      down: unifiedServers.filter((s) => s.status === "down").length,
    },
    monitors: {
      total: monitors.length,
      up: monitors.filter((m) => m.status === "up").length,
      down: monitors.filter((m) => m.status === "down").length,
    },
    alerts:
      unifiedServers.filter((s) => s.health === "down").length +
      unmatchedMonitors.filter((m) => m.status === "down").length,
    avgCpu: avg(unifiedServers.filter((s) => s.status === "up").map((s) => s.cpu)),
  };

  return { servers: unifiedServers, unmatchedMonitors, summary };
}

/** Does Kuma monitor `m` belong to Beszel server `srv`? */
function matches(srv, m) {
  const serverName = (srv.name || "").toLowerCase();
  const serverHost = (srv.host || "").toLowerCase();

  // 1. Tag match (preferred)
  if (m.tags.some((t) => String(t).toLowerCase() === serverName)) return true;

  // 2. Hostname / IP match
  if (m.hostname && m.hostname.toLowerCase() === serverHost) return true;

  // 3. URL host match
  if (m.url) {
    const host = hostOf(m.url);
    if (host && (host === serverHost || host === serverName)) return true;
  }

  return false;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function avg(arr) {
  if (!arr.length) return 0;
  return Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
}

module.exports = { unify, matches };
