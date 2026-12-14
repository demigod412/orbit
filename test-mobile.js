const { chromium, devices } = require("playwright");

const android = devices["Pixel 7"];
const base = "http://127.0.0.1:3000";

(async () => {
  const browser = await chromium.launch();
  const errors = [];

  // 1. Mobile browser without a wallet: the picker must offer app deep links.
  const plain = await browser.newContext({ ...android });
  const bare = await plain.newPage();
  bare.on("pageerror", (error) => errors.push("[plain] " + error.message));
  await bare.goto(base + "/auth.html");
  await bare.click("[data-wallet-login]");
  await bare.waitForSelector(".wallet-picker[open]");
  const statuses = await bare.locator("[data-wallet-choice] .wallet-option-status").allTextContents();
  console.log("option statuses:", statuses.join(", "));
  const links = await bare.locator(".wallet-deeplinks a").evaluateAll((nodes) => nodes.map((n) => n.href));
  console.log("deeplink count:", links.length);
  console.log("metamask link:", links[0]);

  await bare.route("**/metamask.app.link/**", (route) => route.fulfill({ body: "<h1>MetaMask</h1>", contentType: "text/html" }));
  await bare.click("[data-wallet-choice='metamask']");
  await bare.waitForURL(/metamask\.app\.link/);
  console.log("navigated to:", bare.url().slice(0, 120));
  await plain.close();

  // 2. Mobile browser inside a wallet app: the connect intent resumes and the
  //    return params are stripped after a successful connection.
  const wallet = await browser.newContext({ ...android });
  await wallet.addInitScript(() => {
    const publicKey = { toString: () => "8dHEsV8P8p2r1Qe4hKfT4uEPvR9Yv1iV6jBcSxq3XyZk" };
    window.phantom = {
      solana: {
        isPhantom: true,
        publicKey,
        connect: async () => ({ publicKey }),
        signMessage: async () => ({ signature: new Uint8Array(64) })
      }
    };
  });
  const page = await wallet.newPage();
  page.on("pageerror", (error) => errors.push("[wallet] " + error.message));
  await page.route("**/api/auth/wallet/nonce*", (route) => route.fulfill({ json: { message: "Orbit sign-in test" } }));
  await page.route("**/api/auth/wallet/verify", (route) => route.fulfill({ json: { ok: true } }));
  const nonce = page.waitForRequest((request) => request.url().includes("/api/auth/wallet/nonce"), { timeout: 8000 });
  await page.goto(base + "/auth.html?wallet=phantom&connect=1");
  await nonce;
  console.log("resumed sign-in from wallet app deep link");
  await wallet.close();

  await browser.close();
  console.log("ERRORS:", errors.length);
  errors.forEach((error) => console.log(error));
})();
