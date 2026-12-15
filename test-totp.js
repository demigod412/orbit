// Admin two-factor: freshness middleware unit check, enrollment, login with TOTP
// and single-use recovery codes. Runs against its own server on port 3100.
"use strict";

const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright");

const PORT = 3100;
const BASE = `http://127.0.0.1:${PORT}`;
const UNIT_DB = "./data/totp-unit.db";
const E2E_DB = "./data/totp-e2e.db";

function clean(db) {
  try { fs.rmSync(db, { force: true }); } catch {}
  try { fs.rmSync(`${db}.lock`, { recursive: true, force: true }); } catch {}
}

function codeFor(secret) {
  const { tokenAt } = require("./server/totp");
  return tokenAt(secret, Math.floor(Date.now() / 1000 / 30));
}

async function waitHealth() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("test server did not start");
}

(async () => {
  // --- unit: adminFresh
  clean(UNIT_DB);
  process.env.DB_PATH = UNIT_DB;
  {
    const db = require("./server/db");
    await db.seed();
    const admin = db.get("SELECT * FROM users WHERE role = 'admin'");
    db.run("INSERT INTO admin_totp (admin_id, secret_enc, confirmed_at) VALUES (?,?,?)", admin.id, "x", Date.now());
    const m = require("./server/middleware");
    const call = (stamp) => new Promise((resolve) => {
      const req = { sessionUser: { id: admin.id, session_reauth_at: stamp } };
      const res = { status(code) { this.code = code; return this; }, json(payload) { resolve({ code: this.code, payload }); } };
      m.adminFresh(req, res, () => resolve({ code: 200 }));
    });
    const stale = await call(new Date(Date.now() - 60 * 60000).toISOString());
    if (stale.code !== 428 || !stale.payload?.reauth) throw new Error("stale session not challenged");
    if ((await call(new Date().toISOString())).code !== 200) throw new Error("fresh session challenged");
    console.log("unit: stale challenged, fresh allowed");
  }

  clean(E2E_DB);
  const server = spawn(process.execPath, ["--experimental-require-module", "server/index.js"], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: E2E_DB, HOST: "127.0.0.1" },
    stdio: "ignore"
  });
  const browser = await chromium.launch();
  const errors = [];
  try {
    await waitHealth();
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.stack || error.message));

    await page.goto(BASE + "/auth.html");
    await page.fill("[data-auth-form='login'] [name='email']", "admin@example.com");
    await page.fill("[data-auth-form='login'] [name='password']", "admin12345");
    await page.click("[data-auth-form='login'] [data-submit]");
    await page.waitForURL("**/crypto-platform.html");
    await page.evaluate(() => { location.hash = "settings"; });
    await page.waitForTimeout(600);
    await page.locator("[data-form='totp-enroll'] button[type='submit']").click();
    await page.waitForSelector("[data-form='totp-verify'] [name='code']");
    const secret = (await page.locator("#orbit-dialog .orbit-address").first().textContent()).trim();
    await page.fill("[data-form='totp-verify'] [name='code']", codeFor(secret));
    await page.click("[data-form='totp-verify'] button[type='submit']");
    await page.waitForSelector("#orbit-dialog .orbit-address", { timeout: 8000 });
    await page.waitForTimeout(300);
    const codes = (await page.locator("#orbit-dialog .orbit-address").last().innerText())
      .split("\n").map((line) => line.trim()).filter(Boolean);
    if (codes.length !== 10) throw new Error(`expected 10 recovery codes, got ${codes.length}`);
    console.log("enrolled, recovery codes issued:", codes.length);

    await page.evaluate(async () => {
      await fetch("/api/auth/logout", { method: "POST", headers: { "X-CSRF-Token": document.cookie.match(/orbit_csrf=([^;]+)/)?.[1] || "" } });
    });
    await page.goto(BASE + "/auth.html");
    await page.fill("[data-auth-form='login'] [name='email']", "admin@example.com");
    await page.fill("[data-auth-form='login'] [name='password']", "admin12345");
    await page.click("[data-auth-form='login'] [data-submit]");
    await page.waitForSelector("[name='totp']");
    console.log("password alone raised TOTP prompt");

    await page.fill("[name='totp']", codes[0]);
    await page.click("[data-auth-form='login'] [data-submit]");
    await page.waitForURL("**/crypto-platform.html");
    console.log("recovery code accepted");

    await page.evaluate(() => { location.hash = "settings"; });
    await page.waitForTimeout(600);
    await page.fill("[data-form='totp-disable'] [name='code']", codeFor(secret));
    await page.click("[data-form='totp-disable'] button[type='submit']");
    await page.waitForTimeout(900);
    const enabled = await page.evaluate(async () => (await (await fetch("/api/state")).json()).state.settings.totpEnabled);
    console.log("disabled again:", !enabled);

    console.log("ERRORS:", errors.length);
    errors.forEach((error) => console.log(error));
  } finally {
    await browser.close();
    try { server.kill(); } catch { /* ignore */ }
  }
})();
