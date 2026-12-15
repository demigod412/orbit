"use strict";

const nodeCrypto = require("node:crypto");
const bs58 = require("bs58").default || require("bs58");
const { get } = require("./db");
const { sha256, safeEqual, randomToken } = require("./crypto");
const config = require("./config");

const SESSION_COOKIE = "orbit_session";
const CSRF_COOKIE = "orbit_csrf";

function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function cookie(name, value, { maxAge, httpOnly = true, sameSite = "Lax" } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", `SameSite=${sameSite}`];
  if (httpOnly) parts.push("HttpOnly");
  if (config.production) parts.push("Secure");
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join("; ");
}

function attach(req, res, next) {
  req.cookies = parseCookies(req.headers.cookie || "");
  let csrf = req.cookies[CSRF_COOKIE];
  if (!csrf) {
    csrf = randomToken(24);
    res.append("Set-Cookie", cookie(CSRF_COOKIE, csrf, { httpOnly: false, maxAge: 60 * 60 * 24 * 30 }));
  }
  res.locals.csrf = csrf;
  req.sessionUser = null;
  const token = req.cookies[SESSION_COOKIE];
  if (token) {
    const row = get(
      `SELECT u.*, s.id AS session_id, s.reauth_at AS session_reauth_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
      sha256(token), new Date().toISOString()
    );
    if (row && !row.disabled) req.sessionUser = row;
  }
  next();
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function csrf(req, res, next) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  if (!sameOrigin(req)) return res.status(403).json({ error: "Origin mismatch." });
  const header = req.headers["x-csrf-token"];
  if (!header || !req.cookies[CSRF_COOKIE] || !safeEqual(header, req.cookies[CSRF_COOKIE])) {
    return res.status(403).json({ error: "Missing or invalid CSRF token." });
  }
  next();
}

function auth(req, res, next) {
  if (!req.sessionUser) return res.status(401).json({ error: "Sign in to continue." });
  next();
}

function verified(req, res, next) {
  if (!req.sessionUser?.email_verified_at) return res.status(403).json({ error: "Verify your email address first." });
  next();
}

function admin(req, res, next) {
  if (!req.sessionUser) return res.status(401).json({ error: "Sign in to continue." });
  if (req.sessionUser.role !== "admin") return res.status(403).json({ error: "Administrator access required." });
  next();
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Sensitive admin actions require a recent authenticator confirmation.
function adminFresh(req, res, next) {
  if (!req.sessionUser) return res.status(401).json({ error: "Sign in to continue." });
  const row = get("SELECT confirmed_at FROM admin_totp WHERE admin_id = ? AND confirmed_at IS NOT NULL", req.sessionUser.id);
  if (!row) return next();
  const stamp = req.sessionUser.session_reauth_at ? new Date(req.sessionUser.session_reauth_at).getTime() : 0;
  if (!stamp || Date.now() - stamp > 15 * 60000) {
    return res.status(428).json({ error: "Confirm this action with your authenticator code.", reauth: true });
  }
  return next();
}

function clean(value, max = 200) {
  return String(value ?? "").trim().slice(0, max);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COUNTRY_CODES = new Set(require("../public/js/countries").COUNTRIES.map(([code]) => code));

function countryCode(value) {
  const out = String(value || "").trim().toUpperCase();
  if (!out) throw new Error("Choose a country.");
  if (!/^[A-Z]{2}$/.test(out) || !COUNTRY_CODES.has(out)) throw new Error("Choose a valid country.");
  return out;
}

function email(value) {
  const out = clean(value, 160).toLowerCase();
  if (!EMAIL.test(out)) throw new Error("Enter a valid email address.");
  return out;
}

function password(value) {
  const out = String(value || "");
  if (out.length < 8 || out.length > 200) throw new Error("Use a password of at least 8 characters.");
  return out;
}

function cents(value, { min = 1, max = 1000000000 } = {}) {
  const raw = String(value ?? "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error("Enter a valid amount with up to two decimals.");
  const out = Math.round(Number(raw) * 100);
  if (!Number.isSafeInteger(out) || out < min || out > max) throw new Error("Amount is outside the allowed range.");
  return out;
}

function optionalCents(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) throw new Error("Enter a valid amount.");
  return Math.round(Number(raw) * 100);
}

function evmAddress(value) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(value || ""))) throw new Error("Enter a valid EVM address.");
  return String(value);
}

function solanaAddress(value) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value || ""))) throw new Error("Enter a valid Solana address.");
  return String(value);
}

function tronAddress(value) {
  const out = String(value || "");
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(out)) throw new Error("Enter a valid TRON address.");
  try {
    const raw = Buffer.from(bs58.decode(out));
    const body = raw.subarray(0, 21);
    const check = raw.subarray(21, 25);
    const digest = nodeCrypto.createHash("sha256").update(
      nodeCrypto.createHash("sha256").update(body).digest()
    ).digest().subarray(0, 4);
    if (body[0] !== 0x41 || !check.equals(digest)) throw new Error("checksum");
  } catch {
    throw new Error("Enter a valid TRON address.");
  }
  return out;
}

function addressFor(chain, value) {
  if (chain === "solana") return solanaAddress(value);
  if (chain === "tron") return tronAddress(value);
  return evmAddress(value);
}

function bad(res, error) {
  const status = error.status || 400;
  return res.status(status).json({ error: error.message || "Something went wrong." });
}

module.exports = {
  attach, csrf, auth, verified, admin, adminFresh, wrap, clean, email, password, cents, optionalCents,
  addressFor, bad, cookie, parseCookies, SESSION_COOKIE, CSRF_COOKIE, tronAddress, countryCode
};
