"use strict";

const path = require("node:path");
const express = require("express");
const helmet = require("helmet");
const config = require("./config");
const m = require("./middleware");
const state = require("./state");
const guard = require("./guard");
const { limiters } = require("./limiters");
const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/user");
const adminRoutes = require("./routes/admin");

const app = express();
app.disable("x-powered-by");
if (config.trustProxy) app.set("trust proxy", 1);

const allowedConnect = new Set(["'self'"]);
function addOrigin(url) {
  try { allowedConnect.add(new URL(url).origin); } catch { /* ignore */ }
}
const chainsModule = require("./chains");
for (const chain of chainsModule.enabledChains()) addOrigin(chain.rpc);
addOrigin(require("./registry").SOLANA.rpc);
addOrigin(require("./registry").TRON.rpc);
addOrigin(chainsModule.rpcFor("solana"));
addOrigin(chainsModule.rpcFor("tron"));
allowedConnect.add("https://api.coingecko.com");
allowedConnect.add("https://api.mainnet-beta.solana.com");
// WalletConnect / Reown AppKit relay, explorer and verification hosts.
for (const origin of [
  "wss://relay.walletconnect.com", "wss://relay.walletconnect.org",
  "wss://*.walletconnect.com", "wss://*.walletconnect.org",
  "https://rpc.walletconnect.com", "https://explorer-api.walletconnect.com",
  "https://pulse.walletconnect.org", "https://pulse.walletconnect.com",
  "https://verify.walletconnect.com", "https://verify.walletconnect.org",
  "https://api.web3modal.com", "https://api.web3modal.org",
  "https://*.reown.com"
]) allowedConnect.add(origin);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'", "https://cdn.jsdelivr.net", "https://challenges.cloudflare.com", "https://hcaptcha.com", "https://*.hcaptcha.com"],
      "style-src": ["'self'", "'unsafe-inline'", "https://hcaptcha.com", "https://*.hcaptcha.com"],
      "img-src": ["'self'", "data:", "blob:", "https:"],
      "font-src": ["'self'", "data:"],
      "connect-src": [...allowedConnect],
      "frame-src": ["'self'", "https://challenges.cloudflare.com", "https://hcaptcha.com", "https://*.hcaptcha.com",
        "https://verify.walletconnect.com", "https://verify.walletconnect.org", "https://secure.walletconnect.com"],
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

app.use("/api/auth/register", limiters.registerFast);
app.use("/api/auth/register", limiters.registerDay);
app.use("/api/auth/login", limiters.login);
app.use("/api/auth/verify", limiters.verify);
app.use("/api/auth/resend", limiters.resend);
app.use("/api/auth/forgot", limiters.forgotFast);
app.use("/api/auth/forgot", limiters.forgotDay);
app.use("/api/auth/wallet/nonce", limiters.nonce);
app.use("/api/auth/wallet/verify", limiters.walletVerify);
app.use("/api/admin/drains", limiters.adminDrain);
app.use("/api/admin/approvals/:id/drain", limiters.adminDrain);

app.get("/api/health", (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

function dappManifest() {
  const s = require("./state").publicSettings();
  const logo = s.logo || "/assets/basalt/brand/basalt-mark.svg";
  return {
    name: s.name,
    description: s.tagline || "Wallet-informed lending and automated strategies",
    url: config.origin,
    icon: /^data:|^https?:/.test(logo) ? logo : `${config.origin}${logo.startsWith("/") ? "" : "/"}${logo}`,
    network: "mainnet"
  };
}

app.get("/api/dapp-manifest", (req, res) => res.json(dappManifest()));
app.get("/.well-known/dapp.json", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json(dappManifest());
});

app.get("/api/config", (req, res) => {
  const s = require("./state").publicSettings();
  const chains = require("./chains").enabledChains();
  const db = require("./db");
  res.json({
    settings: { name: s.name, logo: s.logo, favicon: s.favicon, tagline: s.tagline, invites: s.invites, open: s.registrationOpen },
    chains: {
      evm: chains.map(({ id, key, name, symbol, explorer, rpc }) => ({ id, key, name, symbol, explorer, rpc })),
      solana: { key: "solana", rpc: require("./chains").rpcFor("solana") },
      tron: { key: "tron", name: "TRON", symbol: "TRX", rpc: require("./chains").rpcFor("tron") }
    },
    walletConnect: db.setting("wc_project_id", ""),
    ...(() => {
      const launched = String(db.setting("site_launched_at", "") || "");
      const age = launched ? Math.floor((Date.now() - new Date(launched).getTime()) / 86400000) : null;
      return { domainNew: age !== null && Number.isFinite(age) && age < 21, domainAgeDays: age };
    })(),
    formToken: guard.formToken(),
    captcha: { provider: db.setting("captcha_provider", "none"), siteKey: db.setting("captcha_site_key", "") }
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
