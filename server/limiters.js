"use strict";

const rateLimit = require("express-rate-limit");
const { SqliteStore, ipKey } = require("./ratelimit-store");

// Shared helper instance for admin inspection; each limiter gets its own
// store instance because express-rate-limit rejects store reuse.
const store = new SqliteStore();

function rejected(req, res, next, options) {
  const retryAfter = Math.max(1, Math.ceil(options.windowMs ? (req.rateLimit?.resetTime ? (req.rateLimit.resetTime - Date.now()) / 1000 : options.windowMs / 1000) : 1));
  res.setHeader("Retry-After", String(retryAfter));
  res.status(options.statusCode).json({
    error: `Too many attempts. Try again in ${retryAfter} second${retryAfter === 1 ? "" : "s"}.`,
    retryAfter
  });
}

function limiter(prefix, windowMs, limit, { keyGenerator } = {}) {
  return rateLimit({
    windowMs, limit,
    store: new SqliteStore(),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: true },
    keyGenerator: keyGenerator || ((req) => `${prefix}:${ipKey(req)}`),
    handler: rejected
  });
}

const userKey = (req) => `kyc:${req.sessionUser?.id || ipKey(req)}`;

const limiters = {
  registerFast: limiter("register:fast", 10 * 60_000, 5),
  registerDay: limiter("register:day", 24 * 60 * 60_000, 15),
  login: limiter("login", 15 * 60_000, 10),
  verify: limiter("verify", 15 * 60_000, 10),
  resend: limiter("resend", 15 * 60_000, 3),
  forgotFast: limiter("forgot:fast", 15 * 60_000, 3),
  forgotDay: limiter("forgot:day", 24 * 60 * 60_000, 6),
  nonce: limiter("nonce", 10 * 60_000, 20),
  walletVerify: limiter("wallet-verify", 15 * 60_000, 15),
  kyc: limiter("kyc", 60 * 60_000, 5, { keyGenerator: userKey }),
  adminDrain: limiter("admin-drain", 60_000, 30)
};

module.exports = { limiters, store };
