"use strict";

const fs = require("node:fs");
const path = require("node:path");
const nodemailer = require("nodemailer");
const config = require("./config");
const { get, all, run, setting, logEmail, now } = require("./db");
const { decryptSecret, uid } = require("./crypto");

const TEMPLATE_KEYS = ["verify", "welcome", "reset", "notification", "drain"];
const CACHE = new Map();

function fileTemplate(key) {
  const file = path.join(config.templateDir, "emails", `${key}.html`);
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function rawTemplate(key) {
  const row = get("SELECT * FROM email_templates WHERE key = ?", key);
  if (row) return { subject: row.subject, html: row.html };
  const html = fileTemplate(key);
  const subject = (html.match(/<!--subject:([\s\S]*?)-->/) || [, key])[1].trim();
  return { subject, html };
}

function render(template, vars) {
  return String(template).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    if (Object.hasOwn(vars, key)) return vars[key];
    const fallback = {
      site_name: setting("site_name", "Orbit Finance"),
      tagline: setting("tagline", ""),
      year: String(new Date().getFullYear()),
      site_url: config.origin,
      support_email: setting("support_email", ""),
      company_address: setting("company_address", "")
    };
    return fallback[key] ?? "";
  });
}

function transport() {
  const host = setting("smtp_host", "");
  if (!host) return null;
  const secure = setting("smtp_secure", "STARTTLS");
  const options = {
    host,
    port: Number(setting("smtp_port", 587)),
    secure: secure === "TLS",
    ignoreTLS: secure === "None",
    requireTLS: secure === "STARTTLS",
    auth: setting("smtp_user", "") ? {
      user: setting("smtp_user", ""),
      pass: decryptSecret(setting("smtp_pass_enc", ""))
    } : undefined,
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 20000
  };
  return nodemailer.createTransport(options);
}

async function sendTemplate(key, to, vars = {}, { templateOverride } = {}) {
  const source = rawTemplate(templateOverride || key);
  const subject = render(source.subject, vars);
  const html = render(source.html, vars);
  const text = html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const fromName = setting("mail_sender", "") || setting("site_name", "Orbit Finance");
  const fromEmail = setting("mail_from", "");
  const id = uid("EM");
  const base = { id, to_email: to, subject, template: templateOverride || key, body: html };

  if (!fromEmail) {
    logEmail({ ...base, status: "outbox" });
    console.log(`\n[mail:outbox] to=${to} subject="${subject}"\n${text.slice(0, 400)}\n`);
    return { queued: false, reason: "SMTP is not configured" };
  }
  try {
    const info = await transport().sendMail({ from: `"${fromName}" <${fromEmail}>`, to, subject, html, text });
    logEmail({ ...base, status: "sent", error: info?.messageId || "" });
    return { queued: true, id: info?.messageId };
  } catch (error) {
    logEmail({ ...base, status: "failed", error: error.message });
    console.error(`[mail:failed] ${to} ${error.message}`);
    return { queued: false, reason: error.message };
  }
}

async function testSmtp() {
  if (!setting("smtp_host", "")) throw new Error("Enter an SMTP host first.");
  const info = await transport().verify();
  return info;
}

function listTemplates() {
  const rows = all("SELECT key, subject, updated_at FROM email_templates");
  const map = new Map(rows.map((row) => [row.key, row]));
  return TEMPLATE_KEYS.map((key) => ({
    key,
    subject: map.get(key)?.subject || render(rawTemplate(key).subject, {}),
    updatedAt: map.get(key)?.updated_at || null,
    custom: map.has(key)
  }));
}

function getTemplate(key) {
  if (!TEMPLATE_KEYS.includes(key)) throw new Error("Unknown email template.");
  const source = rawTemplate(key);
  return { key, subject: source.subject, html: source.html };
}

function saveTemplate(key, subject, html) {
  if (!TEMPLATE_KEYS.includes(key)) throw new Error("Unknown email template.");
  if (!subject?.trim() || !html?.trim()) throw new Error("Subject and HTML body are required.");
  const stamp = now();
  run(
    "INSERT INTO email_templates (key, subject, html, updated_at) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET subject=excluded.subject, html=excluded.html, updated_at=excluded.updated_at",
    key, subject.trim(), html, stamp
  );
}

function resetTemplate(key) {
  run("DELETE FROM email_templates WHERE key = ?", key);
}

function defaults(vars) {
  return {
    site_name: setting("site_name", "Orbit Finance"),
    tagline: setting("tagline", ""),
    site_url: config.origin,
    support_email: setting("support_email", ""),
    company_address: setting("company_address", ""),
    year: String(new Date().getFullYear()),
    ...vars
  };
}

module.exports = { sendTemplate, testSmtp, listTemplates, getTemplate, saveTemplate, resetTemplate, render, defaults, TEMPLATE_KEYS };
