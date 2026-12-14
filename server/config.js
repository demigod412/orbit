"use strict";

const path = require("node:path");
require("dotenv").config();

const root = path.resolve(__dirname, "..");

function bool(value, fallback = false) {
  if (value === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

const config = {
  root,
  publicDir: path.join(root, "public"),
  templateDir: path.join(root, "templates"),
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "127.0.0.1",
  origin: (process.env.APP_ORIGIN || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, ""),
  dbPath: path.resolve(root, process.env.DB_PATH || "./data/orbit.db"),
  secret: process.env.APP_SECRET || "dev-secret-change-me",
  production: process.env.NODE_ENV === "production",
  admin: {
    email: (process.env.ADMIN_EMAIL || "admin@example.com").toLowerCase(),
    password: process.env.ADMIN_PASSWORD || "",
    name: process.env.ADMIN_NAME || "Administrator"
  },
  solanaRpc: process.env.SOLANA_RPC || "",
  sessionDays: 14,
  emailCodeMinutes: 20,
  trustProxy: bool(process.env.TRUST_PROXY, false)
};

module.exports = config;
