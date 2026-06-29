/* ── NexWatch portal — frontend ───────────────────────────────────────────
 * Talks ONLY to /api/overview on this same service.
 * Renders the unified per-server view + alerts.
 */
"use strict";

const REFRESH_MS = 10_000;
let currentView = "servers";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ── View switching ──────────────────────────────────────────────────────────
document.querySelectorAll(".nav-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    currentView = tab.dataset.view;
    showView(currentView);
    if (currentView === "settings") { loadSmtp(); loadGlobalAlerts(); }
    if (currentView === "alerts") loadAlertHistory();
  });
});

// ── Helpers ─────────────────────────────────────────────────────────────────
function barClass(pct) {
  if (pct >= 90) return "crit";
  if (pct >= 75) return "warn";
  return "";
}
function uptimeClass(pct) {
  if (pct >= 99) return "green";
  if (pct >= 95) return "amber";
  return "red";
}
function fmtUptime(secs) {
  if (!secs) return "—";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  if (d > 0) return `${d}d ${h}h`;
  const m = Math.floor((secs % 3600) / 60);
  return `${h}h ${m}m`;
}

// ── Render: one server card (infra metrics + uptime checks together) ────────
function renderServerCard(s) {
  const checks = s.monitors
    .map((m) => {
      const up = m.uptime24h != null ? (m.uptime24h * 100).toFixed(1) + "%" : "—";
      const upCls = m.uptime24h != null ? uptimeClass(m.uptime24h * 100) : "";
      const lat = m.latencyMs != null ? `${m.latencyMs} ms` : "—";
      return `
        <div class="check">
          <span class="check-dot ${m.status}"></span>
          <span class="check-name">${esc(m.name)}</span>
          <span class="check-type">${esc(m.type)}</span>
          <span class="check-latency">${lat}</span>
          <span class="check-uptime ${upCls}">${up}</span>
          <button class="check-edit" data-edit-check data-id="${esc(m.id)}" title="Edit check">✎</button>
          <button class="check-del" data-del-check data-id="${esc(m.id)}" data-name="${esc(m.name)}" title="Delete check">×</button>
        </div>`;
    })
    .join("");

  const checksBlock = s.monitors.length
    ? `<div class="sc-checks">
         <div class="sc-checks-title">
           <span>Uptime Checks</span>
           <span>${s.monitorsSummary.up}/${s.monitorsSummary.total} up</span>
         </div>
         ${checks}
       </div>`
    : `<div class="sc-checks"><div class="no-checks">No uptime checks linked. Tag a Kuma monitor with "<b>${esc(s.name)}</b>" to link it here.</div></div>`;

  return `
    <div class="server-card ${s.health}">
      <div class="sc-head">
        <span class="sc-dot ${s.health}"></span>
        <span class="sc-name">${esc(s.name)}</span>
        <span class="sc-host">${esc(s.host || "")}</span>
      </div>
      <div class="sc-metrics">
        ${metric("CPU", s.cpu)}
        ${metric("MEM", s.mem, fmtUsage(s.memUsedGb, s.memTotalGb))}
        ${metric("DISK", s.disk, fmtUsage(s.diskUsedGb, s.diskTotalGb))}
      </div>
      ${s.diskTotalGb != null ? `
      <div class="sc-storage">
        <span class="storage-icon">💾</span>
        <span>Storage: <b>${fmtGb(s.diskUsedGb)}</b> used of <b>${fmtGb(s.diskTotalGb)}</b>
        (<span class="${s.disk >= 90 ? 'storage-crit' : s.disk >= 75 ? 'storage-warn' : 'storage-ok'}">${fmtGb(s.diskTotalGb - s.diskUsedGb)} free</span>)</span>
      </div>` : ""}
      <div class="sc-meta">
        <span>${esc(s.cpuModel || "—")}</span>
        <span>Uptime: ${fmtUptime(s.uptimeSecs)}</span>
        ${s.agentVersion ? `<span>agent v${esc(s.agentVersion)}</span>` : ""}
      </div>
      ${checksBlock}
      <div class="sc-actions">
        <button class="btn btn-primary btn-sm" data-view-charts data-id="${esc(s.id)}" data-name="${esc(s.name)}">View charts</button>
        <button class="btn btn-ghost btn-sm" data-alerts data-id="${esc(s.id)}" data-name="${esc(s.name)}">Alerts</button>
        <button class="btn btn-ghost btn-sm" data-add-check data-name="${esc(s.name)}" data-host="${esc(s.host || "")}">+ Add check</button>
        <span class="spacer"></span>
        <button class="btn btn-danger btn-sm" data-del-server data-id="${esc(s.id)}" data-name="${esc(s.name)}">Remove</button>
      </div>
    </div>`;
}

function metric(label, pct, sub) {
  pct = pct ?? 0;
  return `
    <div class="metric">
      <div class="metric-top">
        <span class="metric-label">${label}</span>
        <span class="metric-num">${pct}%</span>
      </div>
      <div class="bar"><div class="${barClass(pct)}" style="width:${Math.min(pct,100)}%"></div></div>
      ${sub ? `<div class="metric-sub">${sub}</div>` : ""}
    </div>`;
}

// Format GB nicely: <1024 → "512 GB", else "1.5 TB"
function fmtGb(gb) {
  if (gb == null) return "";
  if (gb >= 1024) return (gb / 1024).toFixed(1) + " TB";
  if (gb >= 100) return Math.round(gb) + " GB";
  return gb.toFixed(1) + " GB";
}

// "12.3 / 50 GB" used/total
function fmtUsage(used, total) {
  if (used == null || total == null) return "";
  return `${fmtGb(used)} / ${fmtGb(total)}`;
}

// ── Render: unmatched monitors ──────────────────────────────────────────────
function renderMonitorRow(m) {
  const up = m.uptime24h != null ? (m.uptime24h * 100).toFixed(1) + "%" : "—";
  const upCls = m.uptime24h != null ? uptimeClass(m.uptime24h * 100) : "";
  const lat = m.latencyMs != null ? `${m.latencyMs} ms` : "—";
  return `
    <div class="mrow">
      <span class="check-dot ${m.status}"></span>
      <span class="check-name">${esc(m.name)}</span>
      <span class="check-type">${esc(m.type)}</span>
      <span class="check-latency">${lat}</span>
      <span class="check-uptime ${upCls}">${up}</span>
      <button class="check-edit" data-edit-check data-id="${esc(m.id)}" title="Edit check">✎</button>
      <button class="check-del" data-del-check data-id="${esc(m.id)}" data-name="${esc(m.name)}" title="Delete check">×</button>
    </div>`;
}

// ── Render: alerts (everything down) ────────────────────────────────────────
function renderAlerts(data) {
  const rows = [];
  data.servers.forEach((s) => {
    if (s.status === "down") {
      rows.push(alertRow("server", `${s.name} — agent offline`, s.host));
    }
    s.monitors.forEach((m) => {
      if (m.status === "down") rows.push(alertRow("uptime", `${s.name} — ${m.name}`, m.msg || ""));
    });
  });
  data.unmatchedMonitors.forEach((m) => {
    if (m.status === "down") rows.push(alertRow("uptime", m.name, m.msg || ""));
  });

  $("alerts-list").innerHTML = rows.length
    ? rows.join("")
    : `<div class="empty">✓ No active alerts — everything is healthy</div>`;
}

function alertRow(kind, name, detail) {
  return `
    <div class="mrow alert-row">
      <span class="alert-kind">${kind}</span>
      <span class="check-name">${esc(name)}</span>
      <span class="check-latency" style="flex:1;text-align:left;color:var(--muted)">${esc(detail)}</span>
    </div>`;
}

// ── Alert history ────────────────────────────────────────────────────────────
// Human-readable description per metric.
function describeAlert(h) {
  switch (h.metric) {
    case "Status": return "Agent went offline";
    case "CPU":    return `CPU above ${h.value}%`;
    case "Memory": return `Memory above ${h.value}%`;
    case "Disk":   return `Disk above ${h.value}%`;
    default:       return `${h.metric} above ${h.value}`;
  }
}

// PocketBase timestamps look like "2026-06-24 07:09:02.020Z" — normalize to a
// value Date() parses reliably across browsers (space -> T, ensure trailing Z).
function parsePbDate(s) {
  if (!s) return null;
  let v = String(s).replace(" ", "T");
  if (!v.endsWith("Z")) v += "Z";
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function fmtDateTime(iso) {
  const t = parsePbDate(iso);
  if (t == null) return "—";
  return new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function fmtDuration(from, to) {
  const start = parsePbDate(from);
  if (start == null) return "";
  const end = to ? parsePbDate(to) : Date.now();
  if (end == null) return "";
  const mins = Math.max(1, Math.round((end - start) / 60000));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return `${h}h ${m}m`;
}

async function loadAlertHistory() {
  const box = $("alert-history");
  try {
    const rows = await (await fetch("/api/alerts/history")).json();
    if (!Array.isArray(rows) || rows.length === 0) {
      box.innerHTML = `<div class="empty">No alerts have triggered yet.</div>`;
      return;
    }
    box.innerHTML = `
      <table class="history-table">
        <thead><tr>
          <th>Status</th><th>Server</th><th>Alert</th>
          <th>Triggered</th><th>Resolved</th><th>Duration</th>
        </tr></thead>
        <tbody>
          ${rows.map((h) => {
            const active = !h.resolvedAt;
            return `<tr>
              <td><span class="hist-badge ${active ? "active" : "resolved"}">${active ? "ACTIVE" : "Resolved"}</span></td>
              <td class="hist-server">${esc(h.systemName)}</td>
              <td>${esc(describeAlert(h))}</td>
              <td class="hist-time">${fmtDateTime(h.triggeredAt)}</td>
              <td class="hist-time">${h.resolvedAt ? fmtDateTime(h.resolvedAt) : "—"}</td>
              <td class="hist-time">${fmtDuration(h.triggeredAt, h.resolvedAt)}</td>
            </tr>`;
          }).join("")}
        </tbody>
      </table>`;
  } catch (e) {
    box.innerHTML = `<div class="empty" style="color:var(--red)">Could not load history: ${esc(e.message)}</div>`;
  }
}

// ── Main fetch + render loop ────────────────────────────────────────────────
async function refresh() {
  try {
    const r = await fetch("/api/overview", { cache: "no-store" });
    if (!r.ok) throw new Error(`API ${r.status}`);
    const data = await r.json();
    render(data);
  } catch (e) {
    $("banner").textContent = `Cannot reach portal API: ${e.message}`;
    $("banner").classList.remove("hidden");
  }
}

function render(data) {
  // Source pills
  setPill("source-beszel", data.sources.beszel, "Infra");
  setPill("source-kuma", data.sources.kuma, "Uptime");
  $("last-updated").textContent = data.updatedAt
    ? "Updated " + new Date(data.updatedAt).toLocaleTimeString()
    : "—";

  // Banner for partial outages
  if (data.error) {
    $("banner").textContent = `Infrastructure engine: ${data.error}`;
    $("banner").classList.remove("hidden");
  } else {
    $("banner").classList.add("hidden");
  }

  // Summary cards
  const sm = data.summary;
  if (sm) {
    setStat("s-servers", sm.servers.up, sm.servers.down === 0 ? "green" : "red");
    $("s-servers-sub").textContent = `of ${sm.servers.total} agents connected`;
    setStat("s-monitors", sm.monitors.up, sm.monitors.down === 0 ? "green" : "red");
    $("s-monitors-sub").textContent = `of ${sm.monitors.total} checks passing`;
    setStat("s-alerts", sm.alerts, sm.alerts === 0 ? "green" : "red");
    const cpu = sm.avgCpu ?? 0;
    setStat("s-cpu", cpu + "%", cpu >= 85 ? "red" : cpu >= 70 ? "amber" : "green");

    const badge = $("alerts-badge");
    badge.textContent = sm.alerts;
    badge.classList.toggle("hidden", sm.alerts === 0);

    // Aggregate storage across all servers that report it
    let totalGb = 0, usedGb = 0, haveData = false;
    data.servers.forEach((s) => {
      if (s.diskTotalGb != null && s.diskTotalGb > 0) {
        totalGb += s.diskTotalGb; usedGb += (s.diskUsedGb || 0); haveData = true;
      }
    });
    if (haveData) {
      const pct = Math.round((usedGb / totalGb) * 100);
      setStat("s-storage", fmtGb(usedGb) + " / " + fmtGb(totalGb), pct >= 90 ? "red" : pct >= 75 ? "amber" : "green");
      $("s-storage-sub").textContent = `${fmtGb(totalGb - usedGb)} free (${pct}% used)`;
    } else {
      setStat("s-storage", "—", "");
      $("s-storage-sub").textContent = "no agents reporting disk";
    }
  }

  // Server grid
  const grid = $("server-grid");
  grid.innerHTML = data.servers.length
    ? data.servers.map(renderServerCard).join("")
    : `<div class="empty">No servers reporting yet. Install the agent on a server (see RUNBOOK.md).</div>`;

  // Unmatched monitors
  const downUnmatched = data.unmatchedMonitors;
  if (downUnmatched.length) {
    $("unmatched-wrap").classList.remove("hidden");
    $("unmatched-list").innerHTML = downUnmatched.map(renderMonitorRow).join("");
  } else {
    $("unmatched-wrap").classList.add("hidden");
  }

  // Alerts view
  renderAlerts(data);
}

function setStat(id, val, cls) {
  const el = $(id);
  el.textContent = val;
  el.className = "stat-value " + (cls || "");
}
function setPill(id, ok, label) {
  const el = $(id);
  el.className = "source-pill " + (ok ? "ok" : "down");
  el.textContent = `${label} ●`;
}

// ── Embedded charts (Beszel detail view) ────────────────────────────────────
function showView(name) {
  ["servers", "alerts", "settings", "charts"].forEach((v) =>
    $(`view-${v}`).classList.toggle("hidden", v !== name)
  );
  document.querySelectorAll(".nav-tab").forEach((t) =>
    t.classList.toggle("active", t.dataset.view === name)
  );
}

// ── Native metric charts ─────────────────────────────────────────────────────
let chartsState = { id: null, name: null, range: "1h" };

function openCharts(id, name) {
  chartsState = { id, name, range: "1h" };
  $("charts-title").textContent = `${name} — Metrics`;
  document.querySelectorAll(".range-tab").forEach((t) => t.classList.toggle("active", t.dataset.range === "1h"));
  showView("charts");
  loadCharts();
}

$("charts-back").addEventListener("click", () => showView("servers"));

// Range selector
$("range-tabs").addEventListener("click", (e) => {
  const t = e.target.closest(".range-tab");
  if (!t) return;
  document.querySelectorAll(".range-tab").forEach((x) => x.classList.remove("active"));
  t.classList.add("active");
  chartsState.range = t.dataset.range;
  loadCharts();
});

// Chart definitions: how to pull a series from a history point + formatting.
const CHART_DEFS = [
  { key: "cpu",  title: "CPU Usage",     sub: "System-wide CPU utilization", color: "#1a7bff", unit: "%", max: 100, val: (p) => p.cpu },
  { key: "mem",  title: "Memory Usage",  sub: "RAM utilization",             color: "#0ea5e9", unit: "%", max: 100, val: (p) => p.mem,
    cur: (p) => p.memUsed != null ? `${fmtGb(p.memUsed)} / ${fmtGb(p.memTotal)}` : null },
  { key: "disk", title: "Disk Usage",    sub: "Root filesystem",             color: "#f59e0b", unit: "%", max: 100, val: (p) => p.disk,
    cur: (p) => p.diskUsed != null ? `${fmtGb(p.diskUsed)} / ${fmtGb(p.diskTotal)}` : null },
  { key: "net",  title: "Network",       sub: "Send / receive (MB/s)",       color: "#22c55e", unit: " MB/s", max: null, val: (p) => (p.netSent || 0) + (p.netRecv || 0) },
];

async function loadCharts() {
  const grid = $("charts-grid");
  grid.innerHTML = `<div class="loading">Loading metrics…</div>`;
  try {
    const data = await (await fetch(`/api/servers/${chartsState.id}/history?range=${chartsState.range}`)).json();
    if (!Array.isArray(data) || data.length === 0) {
      grid.innerHTML = `<div class="chart-empty">No metric history yet for this range. Data appears as the agent reports (first points within a minute).</div>`;
      return;
    }
    grid.innerHTML = CHART_DEFS.map((d) => renderChartCard(d, data)).join("");
    // Draw each SVG after insertion
    CHART_DEFS.forEach((d) => drawChart(d, data));
  } catch (e) {
    grid.innerHTML = `<div class="chart-empty" style="color:var(--red)">Could not load metrics: ${esc(e.message)}</div>`;
  }
}

function renderChartCard(def, data) {
  const last = data[data.length - 1];
  const curVal = def.cur && def.cur(last) ? def.cur(last) : (def.val(last).toFixed(1) + def.unit);
  return `
    <div class="chart-card">
      <div class="chart-card-head">
        <div>
          <div class="chart-card-title">${def.title}</div>
          <div class="chart-card-sub">${def.sub}</div>
        </div>
        <div class="chart-current" style="color:${def.color}">${esc(curVal)}</div>
      </div>
      <svg class="chart-svg" id="chart-${def.key}" preserveAspectRatio="none"></svg>
    </div>`;
}

// Draw a simple area+line chart into the SVG (no external library).
function drawChart(def, data) {
  const svg = $(`chart-${def.key}`);
  if (!svg) return;
  const W = svg.clientWidth || 400, H = 160;
  const padL = 34, padR = 8, padT = 10, padB = 18;
  const plotW = W - padL - padR, plotH = H - padT - padB;

  const xs = data.map((p) => p.t);
  const ys = data.map((p) => def.val(p) || 0);
  const xMin = xs[0], xMax = xs[xs.length - 1] || xs[0] + 1;
  const yMax = def.max != null ? def.max : Math.max(1, Math.ceil(Math.max(...ys) * 1.2));

  const X = (t) => padL + ((t - xMin) / (xMax - xMin || 1)) * plotW;
  const Y = (v) => padT + plotH - (Math.min(v, yMax) / yMax) * plotH;

  // Grid lines + y labels (0, 50%, 100% or 0/mid/max)
  let grid = "";
  [0, 0.5, 1].forEach((f) => {
    const y = padT + plotH - f * plotH;
    grid += `<line class="chart-grid-line" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}"/>`;
    grid += `<text class="chart-axis-label" x="4" y="${y + 3}">${Math.round(f * yMax)}${def.unit.trim() === "%" ? "" : ""}</text>`;
  });

  // Area + line path
  let line = "", area = "";
  data.forEach((p, i) => {
    const x = X(p.t), y = Y(def.val(p) || 0);
    line += (i === 0 ? "M" : "L") + x.toFixed(1) + "," + y.toFixed(1) + " ";
  });
  area = line + `L${X(xMax).toFixed(1)},${(padT + plotH).toFixed(1)} L${X(xMin).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

  // x labels (start + end time)
  const fmtT = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const xLabels = `
    <text class="chart-axis-label" x="${padL}" y="${H - 4}">${fmtT(xMin)}</text>
    <text class="chart-axis-label" x="${W - padR}" y="${H - 4}" text-anchor="end">${fmtT(xMax)}</text>`;

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = `
    <defs>
      <linearGradient id="grad-${def.key}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${def.color}" stop-opacity="0.35"/>
        <stop offset="100%" stop-color="${def.color}" stop-opacity="0.02"/>
      </linearGradient>
    </defs>
    ${grid}
    <path d="${area}" fill="url(#grad-${def.key})"/>
    <path d="${line}" fill="none" stroke="${def.color}" stroke-width="2" stroke-linejoin="round"/>
    ${xLabels}`;
}

// Redraw charts on window resize (SVG width changes)
let resizeTimer;
window.addEventListener("resize", () => {
  if (currentView !== "charts" || !chartsState.id) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(loadCharts, 200);
});

// ── Management: logout ──────────────────────────────────────────────────────
$("btn-logout").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  window.location.href = "/login";
});

// ── Modal helpers ───────────────────────────────────────────────────────────
function openModal(id) { $(id).classList.remove("hidden"); }
function closeModal(id) { $(id).classList.add("hidden"); }
document.querySelectorAll("[data-close]").forEach((b) =>
  b.addEventListener("click", (e) => e.target.closest(".modal-overlay").classList.add("hidden"))
);
document.querySelectorAll(".modal-overlay").forEach((ov) =>
  ov.addEventListener("click", (e) => { if (e.target === ov) ov.classList.add("hidden"); })
);

// ── Add Server ──────────────────────────────────────────────────────────────
$("btn-add-server").addEventListener("click", () => {
  $("srv-name").value = ""; $("srv-host").value = ""; $("srv-port").value = "45876"; $("srv-odoo").value = "";
  $("srv-checks").checked = true;
  $("install-box").classList.add("hidden");
  $("srv-err").textContent = "";
  openModal("modal-add-server");
});

$("srv-submit").addEventListener("click", async () => {
  const name = $("srv-name").value.trim();
  const host = $("srv-host").value.trim();
  const port = $("srv-port").value.trim();
  const odoo = $("srv-odoo").value.trim();
  $("srv-err").textContent = "";
  if (!name || !host) { $("srv-err").textContent = "Name and host are required"; return; }

  try {
    // 1. Register server in Beszel
    const r = await fetch("/api/servers", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, host, port }),
    });
    if (!r.ok) throw new Error((await r.json()).error || "Failed to add server");

    // 2. Optionally create the standard check set
    if ($("srv-checks").checked) {
      await fetch(`/api/servers/${(await r.clone().json()).id}/checks`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, host, odooDomain: odoo || null }),
      });
    }

    // 3. Fetch the agent install command and show it
    const info = await (await fetch("/api/hub-info")).json();
    const cmd = (info.agentInstall || "").replace("<server-name>", name);
    $("install-cmd").textContent = cmd;
    $("install-box").classList.remove("hidden");
    refresh();
  } catch (e) {
    $("srv-err").textContent = e.message;
  }
});

$("copy-cmd").addEventListener("click", () => {
  navigator.clipboard.writeText($("install-cmd").textContent);
  $("copy-cmd").textContent = "Copied ✓";
  setTimeout(() => ($("copy-cmd").textContent = "Copy command"), 1500);
});

$("copy-uninstall").addEventListener("click", () => {
  navigator.clipboard.writeText($("uninstall-cmd").textContent);
  $("copy-uninstall").textContent = "Copied ✓";
  setTimeout(() => ($("copy-uninstall").textContent = "Copy command"), 1500);
});

// ── Delete server + Add check (event delegation on the grid) ────────────────
$("server-grid").addEventListener("click", async (e) => {
  const del = e.target.closest("[data-del-server]");
  if (del) {
    if (!confirm(`Remove server "${del.dataset.name}"? This unregisters it from monitoring and stops its checks.`)) return;
    try {
      const r = await fetch(`/api/servers/${del.dataset.id}`, { method: "DELETE" });
      const d = await r.json();
      refresh();
      // Show the agent-uninstall command for the operator to run on the box.
      if (d.uninstallCmd) {
        $("uninstall-server").textContent = del.dataset.name;
        $("uninstall-cmd").textContent = d.uninstallCmd;
        openModal("modal-uninstall");
      }
    } catch (err) {
      alert("Remove failed: " + err.message);
    }
    return;
  }
  const charts = e.target.closest("[data-view-charts]");
  if (charts) {
    openCharts(charts.dataset.id, charts.dataset.name);
    return;
  }
  const alertsBtn = e.target.closest("[data-alerts]");
  if (alertsBtn) {
    openAlerts(alertsBtn.dataset.id, alertsBtn.dataset.name);
    return;
  }
  const editChk = e.target.closest("[data-edit-check]");
  if (editChk) {
    openEditCheck(editChk.dataset.id);
    return;
  }
  const delChk = e.target.closest("[data-del-check]");
  if (delChk) {
    if (!confirm(`Delete check "${delChk.dataset.name}"?`)) return;
    await fetch(`/api/checks/${delChk.dataset.id}`, { method: "DELETE" });
    refresh();
    return;
  }
  const add = e.target.closest("[data-add-check]");
  if (add) {
    const m = $("modal-add-check");
    delete m.dataset.editId;                       // add mode
    m.querySelector(".modal-head h3").innerHTML = `Add Check — <span id="chk-server">${esc(add.dataset.name)}</span>`;
    $("chk-submit").textContent = "Add Check";
    $("chk-name").value = `${add.dataset.name} — `;
    $("chk-host").value = add.dataset.host;
    $("chk-ping-host").value = add.dataset.host;
    $("chk-url").value = ""; $("chk-keyword").value = ""; $("chk-port").value = "443";
    $("chk-err").textContent = "";
    $("chk-type").value = "http"; updateCheckFields();
    m.dataset.serverName = add.dataset.name;
    openModal("modal-add-check");
  }
});

// Same edit/delete handling for the "Other Monitors" (unmatched) list.
$("unmatched-list").addEventListener("click", async (e) => {
  const editChk = e.target.closest("[data-edit-check]");
  if (editChk) { openEditCheck(editChk.dataset.id); return; }
  const delChk = e.target.closest("[data-del-check]");
  if (delChk) {
    if (!confirm(`Delete check "${delChk.dataset.name}"?`)) return;
    await fetch(`/api/checks/${delChk.dataset.id}`, { method: "DELETE" });
    refresh();
  }
});

// Open the modal pre-filled with an existing check's config (edit mode).
async function openEditCheck(id) {
  try {
    const c = await (await fetch(`/api/checks/${id}`)).json();
    const m = $("modal-add-check");
    m.dataset.editId = id;                          // edit mode
    m.dataset.serverName = "";                      // keep existing tag as-is
    m.querySelector(".modal-head h3").textContent = "Edit Check";
    $("chk-submit").textContent = "Save Changes";
    $("chk-err").textContent = "";
    $("chk-name").value = c.name || "";
    $("chk-type").value = c.type === "port" ? "port" : (c.type === "ping" ? "ping" : "http");
    $("chk-url").value = c.url || "";
    $("chk-keyword").value = c.keyword || "";
    $("chk-host").value = c.hostname || "";
    $("chk-port").value = c.port || "443";
    $("chk-ping-host").value = c.hostname || "";
    updateCheckFields();
    openModal("modal-add-check");
  } catch (e) {
    alert("Could not load check: " + e.message);
  }
}

// ── Add Check modal field toggling ──────────────────────────────────────────
function updateCheckFields() {
  const t = $("chk-type").value;
  $("chk-http-fields").classList.toggle("hidden", t !== "http");
  $("chk-port-fields").classList.toggle("hidden", t !== "port");
  $("chk-ping-fields").classList.toggle("hidden", t !== "ping");
}
$("chk-type").addEventListener("change", updateCheckFields);

// Normalize a URL the user typed: ensure exactly one https:// prefix.
function cleanUrl(raw) {
  let u = raw.trim();
  u = u.replace(/^(https?:\/\/)+/i, "");   // strip any/all leading schemes
  return "https://" + u;
}

$("chk-submit").addEventListener("click", async () => {
  const modal = $("modal-add-check");
  const editId = modal.dataset.editId;
  const serverTag = modal.dataset.serverName;
  const type = $("chk-type").value;
  const name = $("chk-name").value.trim();
  $("chk-err").textContent = "";
  if (!name) { $("chk-err").textContent = "Check name is required"; return; }

  const monitor = { name, type };
  if (serverTag) monitor.serverTag = serverTag;
  if (type === "http") {
    const url = $("chk-url").value.trim();
    if (!url) { $("chk-err").textContent = "URL is required"; return; }
    monitor.url = cleanUrl(url);
    const kw = $("chk-keyword").value.trim();
    monitor.keyword = kw;   // allow clearing the keyword on edit
  } else if (type === "port") {
    monitor.hostname = $("chk-host").value.trim();
    monitor.port = Number($("chk-port").value);
  } else if (type === "ping") {
    monitor.hostname = $("chk-ping-host").value.trim();
  }

  try {
    const url = editId ? `/api/checks/${editId}` : "/api/checks";
    const method = editId ? "PATCH" : "POST";
    const r = await fetch(url, {
      method, headers: { "Content-Type": "application/json" },
      body: JSON.stringify(monitor),
    });
    if (!r.ok) throw new Error((await r.json()).error || "Failed to save check");
    closeModal("modal-add-check");
    refresh();
  } catch (e) {
    $("chk-err").textContent = e.message;
  }
});

// ── Settings: SMTP ──────────────────────────────────────────────────────────
const PRESETS = {
  gmail:  { host: "smtp.gmail.com", port: "587", tls: false },
  custom: { host: "", port: "587", tls: false },
};

$("smtp-preset").addEventListener("change", () => {
  const p = PRESETS[$("smtp-preset").value];
  if (p) {
    $("smtp-host").value = p.host;
    $("smtp-port").value = p.port;
    $("smtp-tls").checked = p.tls;
  }
  $("gmail-hint").style.display = $("smtp-preset").value === "gmail" ? "block" : "none";
});

async function loadSmtp() {
  try {
    const cfg = await (await fetch("/api/smtp")).json();
    const s = cfg.smtp || {};
    if (s.host) $("smtp-host").value = s.host;
    if (s.port) $("smtp-port").value = s.port;
    if (s.username) $("smtp-username").value = s.username;
    if (s.senderAddress) $("smtp-from").value = s.senderAddress;
    $("smtp-tls").checked = !!s.tls;
    // Password is redacted ("********") if one is saved — show a placeholder.
    $("smtp-password").value = "";
    $("smtp-password").placeholder = s.password === "********" ? "•••••••• (saved — leave blank to keep)" : "16-char app password";
    if (cfg.recipient) $("smtp-to").value = cfg.recipient;
    // Template
    const t = cfg.template || {};
    if (t.subjectPrefix) $("tpl-prefix").value = t.subjectPrefix;
    if (t.accentColor) $("tpl-accent").value = t.accentColor;
    if (t.footerText) $("tpl-footer").value = t.footerText;
    // Default host to Gmail if nothing set
    if (!s.host) { $("smtp-host").value = "smtp.gmail.com"; $("smtp-port").value = "587"; }
  } catch (_) { /* ignore — first run */ }
}

function readSmtpForm() {
  return {
    host: $("smtp-host").value.trim(),
    port: $("smtp-port").value.trim(),
    username: $("smtp-username").value.trim(),
    password: $("smtp-password").value,           // blank => keep existing
    senderAddress: ($("smtp-from").value.trim() || $("smtp-username").value.trim()),
    senderName: "NexWatch",
    toEmail: ($("smtp-to").value.trim() || $("smtp-username").value.trim()),
    tls: $("smtp-tls").checked,
    enabled: true,
    template: {
      brandName: "NexWatch",
      subjectPrefix: $("tpl-prefix").value.trim() || "[NexWatch]",
      accentColor: $("tpl-accent").value || "#1a7bff",
      footerText: $("tpl-footer").value.trim() || "You are receiving this because you manage servers in NexWatch.",
    },
  };
}

function setSmtpStatus(msg, cls) {
  const el = $("smtp-status");
  el.textContent = msg;
  el.className = "settings-status " + (cls || "info");
}

$("smtp-save").addEventListener("click", async () => {
  const cfg = readSmtpForm();
  if (!cfg.host || !cfg.username) {
    setSmtpStatus("Host and username are required.", "err");
    return;
  }
  setSmtpStatus("Saving…", "info");
  try {
    const r = await fetch("/api/smtp", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cfg),
    });
    const d = await r.json();
    if (d.ok) setSmtpStatus("✓ Saved. Branded alert emails are now active.", "ok");
    else setSmtpStatus("Save failed: " + (d.error || JSON.stringify(d.results)), "err");
  } catch (e) {
    setSmtpStatus("Error: " + e.message, "err");
  }
});

// Test SMTP CONNECTION (verify credentials, no email sent)
$("smtp-verify").addEventListener("click", async () => {
  const cfg = readSmtpForm();
  if (!cfg.host || !cfg.username) {
    setSmtpStatus("Fill host and username first.", "err");
    return;
  }
  setSmtpStatus("Testing SMTP connection…", "info");
  try {
    const r = await fetch("/api/smtp/verify", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cfg),
    });
    const d = await r.json();
    if (d.ok) setSmtpStatus("✓ " + d.message, "ok");
    else setSmtpStatus("✗ " + d.error, "err");
  } catch (e) {
    setSmtpStatus("Error: " + e.message, "err");
  }
});

$("smtp-test").addEventListener("click", async () => {
  const cfg = readSmtpForm();
  setSmtpStatus(`Sending branded test email to ${cfg.toEmail}…`, "info");
  try {
    const r = await fetch("/api/smtp/test", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cfg),
    });
    const d = await r.json();
    if (d.ok) setSmtpStatus("✓ " + d.message, "ok");
    else setSmtpStatus("✗ " + d.error, "err");
  } catch (e) {
    setSmtpStatus("Error: " + e.message, "err");
  }
});

// ── Alert rules ─────────────────────────────────────────────────────────────
// Metric definitions: Status has no threshold (just downtime minutes).
const ALERT_DEFS = [
  { key: "CPU",    label: "CPU usage",    unit: "%", defVal: 80, defMin: 5, hasValue: true },
  { key: "Memory", label: "Memory (RAM)", unit: "%", defVal: 80, defMin: 5, hasValue: true },
  { key: "Disk",   label: "Disk usage",   unit: "%", defVal: 90, defMin: 5, hasValue: true },
  { key: "Status", label: "Agent down",   unit: "",  defVal: 0,  defMin: 3, hasValue: false },
];

// Builds the alert-rule rows inside a container, pre-filled from `rules`.
function buildAlertRows(container, rules) {
  container.innerHTML = ALERT_DEFS.map((d) => {
    const r = rules[d.key];
    const enabled = !!r;
    const value = r ? r.value : d.defVal;
    const min = r ? r.min : d.defMin;
    return `
      <div class="alert-rule" data-metric="${d.key}">
        <label class="alert-toggle">
          <input type="checkbox" class="ar-enabled" ${enabled ? "checked" : ""}/>
          <span class="ar-label">${d.label}</span>
        </label>
        <div class="alert-fields">
          ${d.hasValue ? `
            <span class="ar-when">when above</span>
            <input class="ar-value" type="number" min="1" max="100" value="${value}"/>
            <span class="ar-unit">${d.unit}</span>` : `
            <span class="ar-when">when offline</span>`}
          <span class="ar-for">for</span>
          <input class="ar-min" type="number" min="1" max="60" value="${min}"/>
          <span class="ar-unit">min</span>
        </div>
      </div>`;
  }).join("");
}

// Reads the rows back into a rules object.
function readAlertRows(container) {
  const out = {};
  container.querySelectorAll(".alert-rule").forEach((row) => {
    const metric = row.dataset.metric;
    const def = ALERT_DEFS.find((d) => d.key === metric);
    out[metric] = {
      enabled: row.querySelector(".ar-enabled").checked,
      value: def.hasValue ? Number(row.querySelector(".ar-value").value) : 0,
      min: Number(row.querySelector(".ar-min").value),
    };
  });
  return out;
}

async function openAlerts(id, name) {
  $("alerts-server").textContent = name;
  $("alerts-err").textContent = "";
  $("modal-alerts").dataset.serverId = id;
  $("alert-rows").innerHTML = `<div class="loading">Loading…</div>`;
  openModal("modal-alerts");
  try {
    const rules = await (await fetch(`/api/servers/${id}/alerts`)).json();
    buildAlertRows($("alert-rows"), rules);
  } catch (e) {
    $("alerts-err").textContent = "Could not load alert rules: " + e.message;
  }
}

$("alerts-save").addEventListener("click", async () => {
  const id = $("modal-alerts").dataset.serverId;
  const rules = readAlertRows($("alert-rows"));
  $("alerts-err").textContent = "Saving…";
  try {
    const r = await fetch(`/api/servers/${id}/alerts`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rules),
    });
    if (!r.ok) throw new Error((await r.json()).error || "Save failed");
    closeModal("modal-alerts");
  } catch (e) {
    $("alerts-err").textContent = e.message;
  }
});

// ── Global default alert rules (Settings page) ──────────────────────────────
function loadGlobalAlerts() {
  // Build with sensible defaults (all enabled). Global rules aren't read back
  // from a single source — they're applied to every server on save.
  buildAlertRows($("global-alert-rows"), {
    CPU: { value: 80, min: 5 }, Memory: { value: 80, min: 5 },
    Disk: { value: 90, min: 5 }, Status: { value: 0, min: 3 },
  });
}

$("global-alerts-save").addEventListener("click", async () => {
  const rules = readAlertRows($("global-alert-rows"));
  const el = $("global-alerts-status");
  el.textContent = "Applying to all servers…"; el.className = "settings-status info";
  try {
    const r = await fetch("/api/alerts/global", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rules),
    });
    const d = await r.json();
    if (d.ok) { el.textContent = `✓ Applied to ${d.serversApplied} server(s).`; el.className = "settings-status ok"; }
    else throw new Error(d.error || "Failed");
  } catch (e) {
    el.textContent = "Error: " + e.message; el.className = "settings-status err";
  }
});

refresh();
setInterval(refresh, REFRESH_MS);
