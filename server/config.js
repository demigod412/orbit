"use strict";

const path = require("node:path");
require("dotenv").config();

const root = path.resolve(__dirname, "..");

function bool(value, fallback = false) {
  if (value === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

const DEFAULT_SECRETS = new Set([
  "",
  "dev-secret-change-me",
  "change-me-to-a-long-random-string",
  "changeme",
  "secret"
]);

const secret = String(process.env.APP_SECRET || "").trim();
const production = process.env.NODE_ENV === "production";

if (production) {
  if (DEFAULT_SECRETS.has(secret)) {
    throw new Error(
      "APP_SECRET is missing or still the default. Set a long random value (e.g. `openssl rand -hex 32`) before starting in production."
    );
  }
  if (secret.length < 32) {
    throw new Error("APP_SECRET must be at least 32 characters in production.");
  }
} else if (DEFAULT_SECRETS.has(secret)) {
  console.warn("[orbit] APP_SECRET is the default development value; encrypted keys are not portable.");
}

if (production && process.env.TRUST_PROXY === undefined) {
  console.warn(
    "\n[orbit] WARNING: NODE_ENV=production but TRUST_PROXY is unset.\n" +
    "        Every request will read as 127.0.0.1, so all clients share one\n" +
    "        rate-limit bucket. Set TRUST_PROXY=1 behind nginx.\n"
  );
}

const config = {
  root,
  publicDir: path.join(root, "public"),
  templateDir: path.join(root, "templates"),
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "127.0.0.1",
  origin: (process.env.APP_ORIGIN || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, ""),
  dbPath: path.resolve(root, process.env.DB_PATH || "./data/orbit.db"),
  uploadsDir: path.join(root, "data", "uploads"),
  secret: secret || "dev-secret-change-me",
  production,
  admin: {
    email: (process.env.ADMIN_EMAIL || "admin@example.com").toLowerCase(),
    password: process.env.ADMIN_PASSWORD || "",
    name: process.env.ADMIN_NAME || "Administrator"
  },
  solanaRpc: process.env.SOLANA_RPC || "",
  tronRpc: process.env.TRON_RPC || "",
  sessionDays: 14,
  emailCodeMinutes: 20,
  trustProxy: bool(process.env.TRUST_PROXY, false)
};

module.exports = config;
