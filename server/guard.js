"use strict";

const crypto = require("node:crypto");
const { get, run, setting, now } = require("./db");
const { decryptSecret } = require("./crypto");
const config = require("./config");
const disposable = require("./email-domains");

const MINUTE = 60000;
const FAIL_WINDOW = 15 * MINUTE;
const FAIL_FREE = 5;

function wait(key) {
  const row = get("SELECT * FROM rate_limits WHERE key = ?", key);
  if (!row || row.expires_at <= now()) return 0;
  return Math.max(1, Math.ceil((Date.parse(row.expires_at) - Date.now()) / 1000));
}

function limitWait(key, max) {
  const row = get("SELECT * FROM rate_limits WHERE key = ?", key);
  if (!row || row.expires_at <= now() || row.count < max) return 0;
  return Math.max(1, Math.ceil((Date.parse(row.expires_at) - Date.now()) / 1000));
}

function bump(key, ttlMs) {
  const stamp = now();
  const row = get("SELECT * FROM rate_limits WHERE key = ?", key);
  if (row && row.expires_at > stamp) {
    run("UPDATE rate_limits SET count = count + 1 WHERE key = ?", key);
    return row.count + 1;
  }
  run("INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, expires_at = excluded.expires_at",
    key, new Date(Date.now() + ttlMs).toISOString());
  return 1;
}

// ---- per email, login failure backoff -------------------------------------
function loginWait(email) {
  return wait(`login_lock:${email}`);
}

function loginFail(email) {
  const count = bump(`login_fail:${email}`, FAIL_WINDOW);
  if (count < FAIL_FREE) return 0;
  const delay = Math.min(30 * 2 ** (count - FAIL_FREE), 15 * 60);
  run("INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 0, ?) ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at",
    `login_lock:${email}`, new Date(Date.now() + delay * 1000).toISOString());
  return delay;
}

function loginClear(email) {
  run("DELETE FROM rate_limits WHERE key IN (?,?)", `login_fail:${email}`, `login_lock:${email}`);
}

// ---- per email, registration ---------------------------------------------
function registerWait(email) {
  return limitWait(`register:${email}`, 3);
}

function registerBump(email) {
  bump(`register:${email}`, 24 * 60 * MINUTE);
}

// ---- per email, code issuance --------------------------------------------
function codeWait(email) {
  return limitWait(`code:${email}`, 5);
}

function codeBump(email) {
  bump(`code:${email}`, 60 * MINUTE);
}

// ---- per wallet, nonce ----------------------------------------------------
function nonceWait(address) {
  return limitWait(`wallet:${String(address).toLowerCase()}`, 10);
}

function nonceBump(address) {
  bump(`wallet:${String(address).toLowerCase()}`, 10 * MINUTE);
}

// ---- form token / honeypot ----------------------------------------------
function mac(issued) {
  return crypto.createHmac("sha256", config.secret).update(`form:${issued}`).digest("base64url");
}

function formToken() {
  const issued = Date.now().toString(36);
  return `${issued}.${mac(issued)}`;
}

function formTokenWait(token) {
  const [issued, signature] = String(token || "").split(".");
  if (!issued || !signature) return "Refresh the page and try again.";
  if (mac(issued) !== signature) return "The form token is not valid. Refresh the page.";
  const age = Date.now() - parseInt(issued, 36);
  if (!Number.isFinite(age) || age < 0) return "The form token is not valid. Refresh the page.";
  if (age > 30 * MINUTE) return "This form expired. Refresh the page and try again.";
  if (age < 2000) return "That was too fast. Wait a moment and submit again.";
  return "";
}

function honeypot(value) {
  return String(value ?? "").trim();
}

// ---- disposable domains ---------------------------------------------------
function domainBlocked(email) {
  const domain = String(email || "").split("@").pop().toLowerCase();
  if (!domain) return false;
  const extra = String(setting("blocked_email_domains", ""))
    .split(/[\s,]+/).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return disposable.includes(domain) || extra.includes(domain);
}

// ---- optional captcha -----------------------------------------------------
async function captcha(body, req) {
  const provider = setting("captcha_provider", "none");
  if (provider === "none") return;
  const token = String(body?.captchaToken || "");
  if (!token) throw new Error("Complete the captcha check.");
  const secret = decryptSecret(setting("captcha_secret_enc", ""));
  if (!secret) throw new Error("Captcha is enabled but not configured.");
  const endpoint = provider === "hcaptcha" ? "https://hcaptcha.com/siteverify" : "https://challenges.cloudflare.com/turnstile/v0/siteverify";
  const payload = new URLSearchParams({ secret, response: token });
  if (req.ip) payload.set("remoteip", req.ip);
  try {
    const response = await fetch(endpoint, { method: "POST", body: payload, signal: AbortSignal.timeout(8000) });
    const data = await response.json();
    if (!data.success) throw new Error("The captcha check did not pass.");
  } catch (error) {
    if (/captcha/i.test(error.message)) throw error;
    throw new Error("The captcha service could not be reached. Try again.");
  }
}

// ---- response helper ------------------------------------------------------
function tooMany(res, seconds, message) {
  const retryAfter = Math.max(1, Math.ceil(seconds));
  res.setHeader("Retry-After", String(retryAfter));
  return res.status(429).json({
    error: message || `Too many attempts. Try again in ${retryAfter} second${retryAfter === 1 ? "" : "s"}.`,
    retryAfter
  });
}

// ---- housekeeping ---------------------------------------------------------
function sweep() {
  const stamp = now();
  run("DELETE FROM wallet_nonces WHERE expires_at < ?", stamp);
  run("DELETE FROM rate_limits WHERE expires_at < ?", stamp);
  run("DELETE FROM email_codes WHERE expires_at < ?", stamp);
  run("DELETE FROM wallet_remember WHERE expires_at < ?", stamp);
}

module.exports = {
  loginWait, loginFail, loginClear, registerWait, registerBump,
  codeWait, codeBump, nonceWait, nonceBump,
  formToken, formTokenWait, honeypot, domainBlocked, tooMany, sweep, captcha
};
