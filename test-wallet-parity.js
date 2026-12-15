// Provider detection, window priority, enable() fallback and chain switching.
"use strict";

const { chromium } = require("playwright");

const BASE = "http://127.0.0.1:3000";
const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.addInitScript(([address, other]) => {
    const provider = (tag) => ({
      tag, isMetaMask: true,
      request: async ({ method }) => {
        if (method === "eth_requestAccounts" || method === "eth_accounts") return [tag === "trust-window" ? other : address];
        if (method === "eth_chainId") return "0x1";
        return null;
      }
    });
    const trust = provider("trust-flag");
    trust.isTrust = true;
    const okx = provider("okx-legacy");
    okx.isOKExWallet = true;
    okx.isMetaMask = false;
    window.ethereum = trust;
    window.ethereum.providers = [trust, okx];
    // Dedicated window must win over the shared injected list.
    window.trustwallet = provider("trust-window");
  }, [ADDRESS, OTHER]);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(BASE + "/auth.html");
  await page.evaluate(() => window.OrbitWallet.open(() => {}, "test"));
  await page.waitForSelector(".wallet-picker-options .wallet-option");
  const status = async (id) => page.locator(`[data-wallet-choice='${id}'] .wallet-option-status`).textContent();
  console.log("trust status:", await status("trust"));
  console.log("okx status:", await status("okx"));
  if (await status("trust") !== "Detected") throw new Error("trust flag not detected");
  if (await status("okx") !== "Detected") throw new Error("OKX legacy flag not detected");

  await page.evaluate(() => { window.__conn = null; window.OrbitWallet.open((c) => { window.__conn = c; }, "test"); });
  await page.click("[data-wallet-choice='trust']");
  await page.waitForTimeout(1500);
  console.log("feedback:", await page.locator(".wallet-picker-feedback").textContent().catch(() => ""));
  console.log("conn:", await page.evaluate(() => window.__conn));
  await page.waitForFunction(() => window.__conn, null, { timeout: 5000 });
  const trusted = await page.evaluate(() => window.__conn.provider.tag);
  console.log("trust provider used:", trusted);
  if (trusted !== "trust-window") throw new Error("dedicated window did not win");
  await context.close();

  // enable()-only provider and unsupported chain switch.
  const legacy = await browser.newContext();
  await legacy.addInitScript(([address]) => {
    window.__calls = [];
    window.ethereum = {
      isBraveWallet: true,
      enable: async () => [address],
      request: async ({ method, params }) => {
        window.__calls.push(method);
        if (method === "eth_accounts") return [];
        if (method === "eth_requestAccounts") return [address];
        if (method === "eth_chainId") return "0x999";
        if (method === "wallet_switchEthereumChain") { window.__chain = params[0].chainId; return null; }
        return null;
      }
    };
  }, [ADDRESS]);
  const page2 = await legacy.newPage();
  page2.on("pageerror", (error) => errors.push(error.message));
  await page2.goto(BASE + "/auth.html");
  await page2.evaluate(() => { window.__conn = null; window.OrbitWallet.open((c) => { window.__conn = c; }, "test"); });
  await page2.click("[data-wallet-choice='brave']");
  await page2.waitForFunction(() => window.__conn);
  const switched = await page2.evaluate(() => window.__chain);
  console.log("switched to:", switched);
  if (!switched || switched === "0x999") throw new Error("unsupported chain was not switched");
  await legacy.close();

  // Legacy enable()-only provider without request().
  const enableOnly = await browser.newContext();
  await enableOnly.addInitScript(([address]) => {
    window.ethereum = { isBraveWallet: true, enable: async () => [address] };
  }, [ADDRESS]);
  const page3 = await enableOnly.newPage();
  page3.on("pageerror", (error) => errors.push(error.message));
  await page3.goto(BASE + "/auth.html");
  await page3.evaluate(() => { window.__conn = null; window.OrbitWallet.open((c) => { window.__conn = c; }, "test"); });
  await page3.click("[data-wallet-choice='brave']");
  await page3.waitForFunction(() => window.__conn);
  console.log("enable-only address:", await page3.evaluate(() => window.__conn.address));
  await enableOnly.close();

  await browser.close();
  console.log("ERRORS:", errors.length);
  errors.forEach((error) => console.log(error));
})();
