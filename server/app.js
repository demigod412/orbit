"use strict";

const path = require("node:path");
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const config = require("./config");
const m = require("./middleware");
const state = require("./state");
const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/user");
const adminRoutes = require("./routes/admin");

const app = express();
app.disable("x-powered-by");
if (config.trustProxy) app.set("trust proxy", 1);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:", "blob:", "https:"],
      "font-src": ["'self'", "data:"],
      "connect-src": ["'self'", "https:", "http:", "wss:"],
      "frame-ancestors": ["'self'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: "2mb" }));
app.use(m.attach);
app.use(m.csrf);

const apiLimiter = rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: true, legacyHeaders: false });
const authLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 40, standardHeaders: true, legacyHeaders: false,
  skipSuccessfulRequests: false
});
app.use("/api", apiLimiter);
app.use("/api/auth/login", authLimiter);
app.use("/api/auth/register", authLimiter);
app.use("/api/auth/forgot", authLimiter);
app.use("/api/auth/wallet/nonce", authLimiter);
app.use("/api/auth/wallet/verify", authLimiter);
app.use("/api/auth/wallet/remember", authLimiter);

app.get("/api/health", (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

app.get("/api/config", (req, res) => {
  const s = require("./state").publicSettings();
  const chains = require("./chains").enabledChains();
  res.json({
    settings: { name: s.name, logo: s.logo, favicon: s.favicon, tagline: s.tagline, invites: s.invites, open: s.registrationOpen },
    chains: {
      evm: chains.map(({ id, key, name, symbol }) => ({ id, key, name, symbol })),
      solana: true,
      tron: { key: "tron", name: "TRON", symbol: "TRX" }
    },
    walletConnect: require("./db").setting("wc_project_id", "")
  });
});

app.get("/api/bootstrap", (req, res) => {
  if (!req.sessionUser) return res.json({ user: null, csrf: res.locals.csrf, state: null });
  const user = {
    id: req.sessionUser.id, name: req.sessionUser.name, email: req.sessionUser.email,
    role: req.sessionUser.role, kyc: req.sessionUser.kyc_status
  };
  res.json({ user, csrf: res.locals.csrf, state: state.build(req) });
});

app.get("/api/state", m.auth, (req, res) => {
  res.json({ state: state.build(req), csrf: res.locals.csrf });
});

app.use("/api/auth", authRoutes);
app.use("/api", m.auth, m.verified, userRoutes);
app.use("/api/admin", m.admin, adminRoutes);

app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));

// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  if (error?.type === "entity.too.large") return res.status(413).json({ error: "Upload is too large." });
  const status = error.status || 400;
  if (status >= 500) console.error(error);
  res.status(status).json({ error: error.message || "Something went wrong.", ...(error.payload || {}) });
});

app.use(express.static(config.publicDir, {
  extensions: ["html"],
  setHeaders(res, file) {
    if (file.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    else if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader("Cache-Control", "public, max-age=86400");
  }
}));
app.get("*", (req, res) => res.sendFile(path.join(config.publicDir, "index.html")));

module.exports = app;
