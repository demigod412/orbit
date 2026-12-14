"use strict";

const { run } = require("./db");
const { randomToken, sha256, uid } = require("./crypto");
const { cookie, SESSION_COOKIE } = require("./middleware");
const config = require("./config");

const DAY = 86400000;

function create(req, res, userId, days = config.sessionDays) {
  const token = randomToken(32);
  const id = uid("SE");
  const created = new Date();
  const expires = new Date(created.getTime() + days * DAY);
  run("INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, ip, ua) VALUES (?,?,?,?,?,?,?)",
    id, userId, sha256(token), created.toISOString(), expires.toISOString(),
    req.ip || "", String(req.headers["user-agent"] || "").slice(0, 300));
  res.append("Set-Cookie", cookie(SESSION_COOKIE, token, { maxAge: days * 86400 }));
  // opportunistic cleanup
  run("DELETE FROM sessions WHERE expires_at < ?", created.toISOString());
  return token;
}

function destroy(req, res) {
  const { parseCookies } = require("./middleware");
  const token = parseCookies(req.headers.cookie || "")[SESSION_COOKIE];
  if (token) run("DELETE FROM sessions WHERE token_hash = ?", sha256(token));
  res.append("Set-Cookie", cookie(SESSION_COOKIE, "", { maxAge: 0 }));
}

function destroyAll(userId) {
  run("DELETE FROM sessions WHERE user_id = ?", userId);
}

module.exports = { create, destroy, destroyAll };
