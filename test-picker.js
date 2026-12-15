// Picker robustness: overlay without <dialog>, Escape/backdrop close, copy link,
// precomputed launch URLs and per-chain Trust coin ids.
"use strict";

const { chromium, devices } = require("playwright");

const BASE = "http://127.0.0.1:3000";

(async () => {
  const browser = await chromium.launch();
  const errors = [];

  const desktop = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await desktop.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await desktop.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(BASE + "/auth.html");
  await page.evaluate(() => window.OrbitWallet.open(() => {}, "test"));
  await page.waitForSelector(".wallet-picker:not([hidden])");
  console.log("element:", await page.evaluate(() => document.querySelector(".wallet-picker").tagName));
  console.log("aria-modal:", await page.getAttribute(".wallet-picker", "aria-modal"));
  console.log("backdrop visible:", await page.locator(".wallet-backdrop").isVisible());
  if (await page.evaluate(() => document.querySelector(".wallet-picker").tagName) !== "DIV") throw new Error("picker is not an overlay div");

  const copy = page.locator("[data-copy-link]");
  console.log("copy link visible:", await copy.isVisible());
  if (!await copy.isVisible()) throw new Error("copy link missing without providers/WalletConnect");
  await copy.click();
  await page.waitForTimeout(300);
  const feedback = await page.locator(".wallet-picker-feedback").textContent();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  console.log("feedback:", feedback);
  if (!/connect=1/.test(clip)) throw new Error("copy link did not copy a connect URL");

  await page.keyboard.press("Escape");
  await page.waitForTimeout(120);
  console.log("hidden after Escape:", await page.locator(".wallet-picker").isHidden(), await page.locator(".wallet-backdrop").isHidden());

  await page.evaluate(() => window.OrbitWallet.open(() => {}, "test"));
  await page.waitForSelector(".wallet-picker:not([hidden])");
  await page.mouse.click(6, 6);
  await page.waitForTimeout(120);
  console.log("hidden after backdrop:", await page.locator(".wallet-picker").isHidden());
  await desktop.close();

  const phone = await browser.newContext({ ...devices["Pixel 7"] });
  const mobile = await phone.newPage();
  mobile.on("pageerror", (error) => errors.push(error.message));
  await mobile.goto(BASE + "/auth.html");
  await mobile.evaluate(() => window.OrbitWallet.open(() => {}, "test"));
  await mobile.waitForSelector(".wallet-picker:not([hidden])");
  const launches = await mobile.locator(".wallet-option[data-launch]").count();
  console.log("precomputed launches:", launches);
  if (!launches) throw new Error("no data-launch URLs were prepared");
  const trustLaunch = await mobile.evaluate(() => window.OrbitWallet.walletLaunchUrl("trust", "https://x.test/a", "tron"));
  const solLaunch = await mobile.evaluate(() => window.OrbitWallet.walletLaunchUrl("trust", "https://x.test/a", "solana"));
  console.log("trust tron coin:", /coin_id=195/.test(trustLaunch), "solana coin:", /coin_id=501/.test(solLaunch));
  if (!/coin_id=195/.test(trustLaunch) || !/coin_id=501/.test(solLaunch)) throw new Error("trust coin id is not chain-aware");
  await phone.close();

  await browser.close();
  console.log("ERRORS:", errors.length);
  errors.forEach((error) => console.log(error));
})();
