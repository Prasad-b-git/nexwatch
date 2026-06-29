/**
 * NexWatch — portal authentication
 *
 * Single-login auth for the product. Credentials live in env
 * (PORTAL_USER / PORTAL_PASS); the engine credentials are never exposed to the
 * browser. Sessions are signed, stateless cookies (HMAC of user+expiry).
 *
 * This is intentionally simple for a single-tenant internal product. For
 * multi-user, swap this module for Authelia/OIDC without touching routes.
 */

"use strict";

const crypto = require("crypto");

const USER = process.env.PORTAL_USER || "admin";
const PASS = process.env.PORTAL_PASS || "nexwatch";
const SECRET = process.env.PORTAL_SECRET || crypto.randomBytes(32).toString("hex");
const SESSION_HOURS = parseInt(process.env.PORTAL_SESSION_HOURS || "12", 10);
const COOKIE = "nexwatch_session";

function sign(value) {
  return crypto.createHmac("sha256", SECRET).update(value).digest("hex");
}

/** Validates a login attempt (constant-time compare). */
function checkCredentials(user, pass) {
  const u = Buffer.from(String(user || ""));
  const p = Buffer.from(String(pass || ""));
  const eu = Buffer.from(USER);
  const ep = Buffer.from(PASS);
  const userOk = u.length === eu.length && crypto.timingSafeEqual(u, eu);
  const passOk = p.length === ep.length && crypto.timingSafeEqual(p, ep);
  return userOk && passOk;
}

/** Issues a signed session token. */
function issueToken() {
  const expiry = Date.now() + SESSION_HOURS * 3600_000;
  const payload = `${USER}.${expiry}`;
  return `${payload}.${sign(payload)}`;
}

/** Verifies a session token. */
function verifyToken(token) {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [user, expiry, mac] = parts;
  const payload = `${user}.${expiry}`;
  if (sign(payload) !== mac) return false;
  if (Date.now() > Number(expiry)) return false;
  return true;
}

/** Express middleware: require a valid session, else 401. */
function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE];
  if (verifyToken(token)) return next();
  res.status(401).json({ error: "unauthorized" });
}

module.exports = {
  COOKIE,
  SESSION_HOURS,
  checkCredentials,
  issueToken,
  verifyToken,
  requireAuth,
};
