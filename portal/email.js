/**
 * NexWatch — branded alert email
 *
 * Builds a polished HTML email for infra/uptime alerts and sends it via SMTP
 * (nodemailer). The portal sends these itself so we control the design — Beszel's
 * built-in mailer is plain-text only.
 *
 * Template knobs (set in Settings): subjectPrefix, accentColor, footerText.
 */

"use strict";

const nodemailer = require("nodemailer");

/** Build a nodemailer transport from a saved SMTP config. */
function makeTransport(smtp) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: Number(smtp.port) || 587,
    secure: !!smtp.tls, // true => 465 implicit TLS; false => STARTTLS on 587
    auth: smtp.username ? { user: smtp.username, pass: smtp.password } : undefined,
  });
}

/**
 * Verify SMTP connection + auth without sending. Returns {ok} or throws with
 * the real provider error (e.g. Gmail 535 BadCredentials).
 */
async function verifySmtp(smtp) {
  const t = makeTransport(smtp);
  await t.verify();
  return { ok: true };
}

const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Renders the branded HTML alert email.
 * @param {object} a   { kind:"triggered"|"resolved", scope:"infra"|"uptime",
 *                       server, title, detail, metric, value, link }
 * @param {object} tpl { brandName, accentColor, footerText }
 */
function renderAlertHtml(a, tpl) {
  const accent = tpl.accentColor || "#1a7bff";
  const brand = tpl.brandName || "NexWatch";
  const resolved = a.kind === "resolved";
  const statusColor = resolved ? "#22c55e" : "#ef4444";
  const statusLabel = resolved ? "RESOLVED" : "ALERT";
  const footer = tpl.footerText || "You are receiving this because you manage servers in NexWatch.";

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0d1117;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0d1117;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#131c28;border:1px solid #1e2d45;border-radius:12px;overflow:hidden;">
        <!-- Header -->
        <tr><td style="padding:20px 28px;border-bottom:1px solid #1e2d45;">
          <table role="presentation" width="100%"><tr>
            <td style="font-size:18px;font-weight:700;color:#e2e8f0;">
              Nex<span style="color:${accent};">Watch</span>
            </td>
            <td align="right">
              <span style="display:inline-block;background:${statusColor}22;color:${statusColor};font-size:11px;font-weight:700;letter-spacing:.05em;padding:5px 12px;border-radius:6px;">${statusLabel}</span>
            </td>
          </tr></table>
        </td></tr>
        <!-- Body -->
        <tr><td style="padding:28px;">
          <div style="font-size:13px;color:#7a8caa;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;">
            ${a.scope === "uptime" ? "Uptime Check" : "Infrastructure"}
          </div>
          <div style="font-size:22px;font-weight:700;color:#e2e8f0;margin-bottom:4px;">${esc(a.server)}</div>
          <div style="font-size:16px;color:${resolved ? "#22c55e" : "#f59e0b"};font-weight:600;margin-bottom:18px;">${esc(a.title)}</div>
          <table role="presentation" width="100%" style="background:#0f1722;border:1px solid #1e2d45;border-radius:8px;">
            <tr><td style="padding:16px 18px;font-size:14px;color:#b1b8c0;line-height:1.6;">
              ${esc(a.detail)}
            </td></tr>
          </table>
          ${a.link ? `
          <div style="margin-top:22px;">
            <a href="${esc(a.link)}" style="display:inline-block;background:${accent};color:#fff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 22px;border-radius:8px;">View in ${esc(brand)} →</a>
          </div>` : ""}
        </td></tr>
        <!-- Footer -->
        <tr><td style="padding:18px 28px;border-top:1px solid #1e2d45;font-size:12px;color:#5b6b85;line-height:1.5;">
          ${esc(footer)}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

/** Plain-text fallback for clients that don't render HTML. */
function renderAlertText(a) {
  return `${a.title}\n\n${a.detail}\n${a.link ? "\n" + a.link : ""}`;
}

/**
 * Sends a branded alert email.
 * @param {object} smtp  saved SMTP config (incl. password)
 * @param {string} to    recipient
 * @param {object} a     alert payload (see renderAlertHtml)
 * @param {object} tpl   template config
 */
async function sendAlertEmail(smtp, to, a, tpl) {
  const transport = makeTransport(smtp);
  const prefix = tpl.subjectPrefix || "[NexWatch]";
  const subject = `${prefix} ${a.server} — ${a.title}`;
  await transport.sendMail({
    from: { name: tpl.brandName || "NexWatch", address: smtp.senderAddress || smtp.username },
    to,
    subject,
    text: renderAlertText(a),
    html: renderAlertHtml(a, tpl),
  });
  return { ok: true };
}

module.exports = { verifySmtp, sendAlertEmail, renderAlertHtml, makeTransport };
