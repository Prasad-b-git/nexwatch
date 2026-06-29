/**
 * NexWatch — alert watcher
 *
 * Polls Beszel's alert history and sends BRANDED HTML emails from the portal
 * (instead of Beszel's plain-text built-in mailer). Detects two events:
 *   - a new trigger (alerts_history row appears)            -> "ALERT" email
 *   - a trigger resolves (row's `resolved` becomes set)     -> "RESOLVED" email
 *
 * Dedupe: we track which history-record ids we've already emailed for each
 * state, so restarts / re-polls don't double-send.
 */

"use strict";

const { sendAlertEmail } = require("./email");
const store = require("./config-store");

class AlertWatcher {
  constructor({ beszel, intervalMs = 30000 }) {
    this.beszel = beszel;
    this.intervalMs = intervalMs;
    this.seenTriggered = new Set(); // history ids we've emailed a trigger for
    this.seenResolved = new Set();  // history ids we've emailed a resolve for
    this.primed = false;            // skip emailing pre-existing history on first run
    this.timer = null;
  }

  start() {
    this.tick(); // prime immediately
    this.timer = setInterval(() => this.tick(), this.intervalMs);
  }

  stop() { if (this.timer) clearInterval(this.timer); }

  describe(h) {
    switch (h.metric) {
      case "Status":
        return { title: "Agent went offline", detail: `The monitoring agent on ${h.systemName} stopped reporting.` };
      case "CPU":
        return { title: `High CPU usage`, detail: `CPU stayed above ${h.value}% on ${h.systemName}.` };
      case "Memory":
        return { title: `High memory usage`, detail: `Memory stayed above ${h.value}% on ${h.systemName}.` };
      case "Disk":
        return { title: `High disk usage`, detail: `Disk usage exceeded ${h.value}% on ${h.systemName}.` };
      default:
        return { title: `${h.metric} alert`, detail: `${h.metric} crossed ${h.value} on ${h.systemName}.` };
    }
  }

  async tick() {
    const cfg = store.load();
    const recipient = cfg.recipient || cfg.smtp.username;
    if (!cfg.smtp.host || !cfg.smtp.password || !recipient) return; // not configured yet

    let history;
    try {
      history = await this.beszel.getAlertHistory(50);
    } catch {
      return; // beszel unreachable; try next tick
    }

    // First run (priming after startup): don't re-email the historical backlog,
    // BUT do email alerts that are STILL ACTIVE and recent — an ongoing problem
    // shouldn't be silently swallowed just because the portal restarted.
    if (!this.primed) {
      const ACTIVE_GRACE_MS = 30 * 60 * 1000; // re-notify active alerts < 30 min old
      const now = Date.now();
      for (const h of history) {
        const isActive = !h.resolvedAt;
        const triggeredMs = Date.parse((h.triggeredAt || "").replace(" ", "T") + "Z");
        const recent = triggeredMs && (now - triggeredMs) < ACTIVE_GRACE_MS;
        if (isActive && recent) {
          // Leave it UNSEEN so the normal loop below emails it this tick.
          continue;
        }
        this.seenTriggered.add(h.id);
        if (h.resolvedAt) this.seenResolved.add(h.id);
      }
      this.primed = true;
      // fall through — emit emails for the still-active recent alerts left unseen
    }

    for (const h of history) {
      const d = this.describe(h);
      const base = {
        scope: "infra",
        server: h.systemName,
        metric: h.metric,
        value: h.value,
        link: process.env.PUBLIC_DOMAIN ? `${process.env.PUBLIC_DOMAIN}/` : "",
      };

      // New trigger?
      if (!this.seenTriggered.has(h.id)) {
        this.seenTriggered.add(h.id);
        await this._send(recipient, cfg, { ...base, kind: "triggered", title: d.title, detail: d.detail });
      }
      // Newly resolved?
      if (h.resolvedAt && !this.seenResolved.has(h.id)) {
        this.seenResolved.add(h.id);
        await this._send(recipient, cfg, {
          ...base, kind: "resolved",
          title: `${d.title} — resolved`,
          detail: `${h.systemName} has returned to normal.`,
        });
      }
    }
  }

  async _send(recipient, cfg, payload) {
    try {
      await sendAlertEmail(cfg.smtp, recipient, payload, cfg.template);
      console.log(`[alert-watcher] emailed ${payload.kind} alert: ${payload.server} / ${payload.metric}`);
    } catch (e) {
      console.error("[alert-watcher] email failed:", e.message);
    }
  }
}

module.exports = AlertWatcher;
