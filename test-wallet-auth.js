const { chromium } = require("playwright");

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const errors = [];
  await context.addInitScript(() => {
    const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    window.__signs = 0;
    window.__ready = new Promise((resolve) => {
      const load = () => {
        const script = document.createElement("script");
        script.src = "/vendor/ethers.umd.min.js";
        script.onload = () => resolve(window.ethers);
        document.head.append(script);
      };
      if (document.head) load(); else document.addEventListener("DOMContentLoaded", load);
    });
    const wallet = () => new window.ethers.Wallet(KEY);
    const address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
    window.ethereum = {
      isMetaMask: true, providers: [],
      request: async ({ method, params }) => {
        if (method === "eth_requestAccounts" || method === "eth_accounts") return [address];
        if (method === "eth_chainId") return "0x1";
        if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
        if (method === "personal_sign") {
          window.__signs++;
          const ethers = await window.__ready;
          return wallet().signMessage(ethers.getBytes(params[0]));
        }
        if (method === "eth_sendTransaction") return "0x" + "d".repeat(64);
        throw new Error("unhandled " + method);
      },
      on() {}, removeListener() {}
    };
    window.ethereum.providers.push(window.ethereum);
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });

  await page.goto("http://127.0.0.1:3000/crypto-platform.html");
  await page.waitForTimeout(3000);
  console.log("url:", page.url());
  console.log("title:", await page.title());
  console.log("wallet label:", await page.locator(".orbit-wallet-label").textContent().catch(() => "none"));
  console.log("sign count after first:", await page.evaluate(() => window.__signs));

  await page.reload();
  await page.waitForTimeout(2000);
  console.log("after reload url:", page.url(), "signs:", await page.evaluate(() => window.__signs));

  await context.clearCookies();
  await page.reload();
  await page.waitForTimeout(2500);
  console.log("after cookie clear url:", page.url(), "signs:", await page.evaluate(() => window.__signs));

  await page.evaluate(() => localStorage.clear());
  await context.clearCookies();
  await page.reload();
  await page.waitForTimeout(3000);
  console.log("after all clear url:", page.url(), "signs:", await page.evaluate(() => window.__signs));

  // deep link opens the apply dialog
  await page.evaluate(() => { location.href = "/crypto-platform.html?plan=starter#loan-plans"; });
  await page.waitForTimeout(3000);
  console.log("deep link dialog:", await page.locator("#orbit-dialog h2").textContent().catch(() => "none"));

  await browser.close();
  console.log("ERRORS:", errors.length);
  errors.slice(0, 10).forEach((error) => console.log(error));
})();
