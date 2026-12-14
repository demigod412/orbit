"use strict";

const { get, run, all, now } = require("./db");

// express-rate-limit store backed by the shared SQLite handle. It survives a
// service restart, which a memory store does not.
class SqliteStore {
  constructor() { this.windowMs = 60000; }
  init(options = {}) { this.windowMs = options.windowMs || this.windowMs; }

  increment(key) {
    const stamp = new Date().toISOString();
    const row = get("SELECT * FROM rate_limits WHERE key = ?", key);
    if (row && row.expires_at <= stamp) {
      run("DELETE FROM rate_limits WHERE key = ?", key);
    } else if (row) {
      run("UPDATE rate_limits SET count = count + 1 WHERE key = ?", key);
      return { totalHits: row.count + 1, resetTime: new Date(row.expires_at) };
    }
    const expires = new Date(Date.now() + this.windowMs).toISOString();
    run("INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1", key, expires);
    return { totalHits: 1, resetTime: new Date(expires) };
  }

  decrement(key) {
    const row = get("SELECT * FROM rate_limits WHERE key = ?", key);
    if (!row) return;
    if (row.count <= 1) run("DELETE FROM rate_limits WHERE key = ?", key);
    else run("UPDATE rate_limits SET count = count - 1 WHERE key = ?", key);
  }

  resetKey(key) { run("DELETE FROM rate_limits WHERE key = ?", key); }

  get(key) {
    const row = get("SELECT * FROM rate_limits WHERE key = ?", key);
    if (!row || row.expires_at <= now()) return undefined;
    return { totalHits: row.count, resetTime: new Date(row.expires_at) };
  }

  clear() { run("DELETE FROM rate_limits"); }

  sweep() {
    run("DELETE FROM rate_limits WHERE expires_at <= ?", now());
  }

  live() {
    return all("SELECT * FROM rate_limits WHERE expires_at > ? ORDER BY key", now());
  }
}

// IPv6-safe client key: an entire IPv6 /64 shares a bucket, an individual IPv4
// address is used as-is.
function ipKey(req) {
  let ip = String(req.ip || "");
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip.includes(":")) {
    const hextets = ip.split(":").filter((part) => part.length);
    return `${hextets.slice(0, 4).join(":")}/64`;
  }
  return ip || "unknown";
}

module.exports = { SqliteStore, ipKey };
