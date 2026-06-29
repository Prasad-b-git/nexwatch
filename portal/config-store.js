/**
 * NexWatch — portal config store
 *
 * Small JSON file persisting the portal's own copy of the SMTP credentials and
 * the email-template settings. We need our own copy because PocketBase (Beszel)
 * never returns the saved SMTP password, but the portal mailer needs it to send.
 *
 * Stored in the portal's data dir (mounted volume), NOT in the image.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const DIR = process.env.PORTAL_DATA_DIR || "/data";
const FILE = path.join(DIR, "portal-config.json");

const DEFAULTS = {
  smtp: { host: "", port: 587, username: "", password: "", tls: false, senderAddress: "" },
  recipient: "",
  template: {
    brandName: "NexWatch",
    subjectPrefix: "[NexWatch]",
    accentColor: "#1a7bff",
    footerText: "You are receiving this because you manage servers in NexWatch.",
  },
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
  } catch {
    cache = JSON.parse(JSON.stringify(DEFAULTS));
  }
  return cache;
}

function save(partial) {
  const cur = load();
  // Deep-merge known sections; preserve existing password if a new one isn't given.
  const next = {
    ...cur,
    ...partial,
    smtp: { ...cur.smtp, ...(partial.smtp || {}) },
    template: { ...cur.template, ...(partial.template || {}) },
  };
  if (partial.smtp && (partial.smtp.password === undefined || partial.smtp.password === "")) {
    next.smtp.password = cur.smtp.password; // keep existing password
  }
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(next, null, 2));
  } catch (e) {
    console.error("[config-store] write failed:", e.message);
  }
  cache = next;
  return next;
}

/** Returns config with the password REDACTED (safe to send to the browser). */
function safeGet() {
  const c = load();
  return {
    smtp: { ...c.smtp, password: c.smtp.password ? "********" : "" },
    recipient: c.recipient,
    template: c.template,
  };
}

module.exports = { load, save, safeGet };
