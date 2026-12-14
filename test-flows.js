const { chromium } = require("playwright");

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (r) => { if (r.status() >= 400) errors.push("HTTP " + r.status() + " " + r.url()); });

  async function login(email, password) {
    await page.goto("http://127.0.0.1:3000/auth.html");
    await page.fill("[data-auth-form='login'] [name='email']", email);
    await page.fill("[data-auth-form='login'] [name='password']", password);
    await page.click("[data-auth-form='login'] [data-submit]");
    await page.waitForURL("**/crypto-platform.html");
    await page.waitForTimeout(700);
  }

  // --- user: apply, approval dialog, skip
  await login("alex@example.test", "demo1234");
  await page.evaluate(() => { location.hash = "loan-plans"; });
  await page.waitForTimeout(500);
  await page.locator("[data-action='wallet-for-loan']").first().click();
  await page.waitForTimeout(400);
  const eligibility = await page.locator("#orbit-dialog h2").textContent();
  console.log("eligibility dialog:", eligibility);
  await page.fill("[data-form='apply'] [name='amount']", "700");
  await page.check("[data-form='apply'] [name='consent']");
  await page.click("[data-form='apply'] button[type='submit']");
  await page.waitForTimeout(25000);
  const approvalTitle = await page.locator("#orbit-dialog h2").textContent();
  console.log("approval dialog:", approvalTitle);
  const signButton = await page.locator("[data-action='sign-approval']").count();
  console.log("sign button present:", signButton);
  if (signButton) {
    await page.click("[data-action='skip-approval']");
    await page.waitForTimeout(800);
  }
  console.log("hash after skip:", await page.evaluate(() => location.hash));

  // --- admin flows
  await page.evaluate(() => fetch("/api/auth/logout", { method: "POST", headers: { "X-CSRF-Token": document.cookie.match(/orbit_csrf=([^;]+)/)[1] } }));
  await page.context().clearCookies();
  await login("admin@example.com", "admin12345");

  await page.evaluate(() => { location.hash = "members"; });
  await page.waitForTimeout(500);
  await page.locator("tr", { hasText: "Alex Morgan" }).locator("[data-action='member-profile']").first().click();
  await page.waitForTimeout(500);
  console.log("profile dialog:", await page.locator("#orbit-dialog h2").textContent());

  await page.locator("[data-action='record-trade']").first().click();
  await page.waitForTimeout(400);
  console.log("trade dialog:", await page.locator("#orbit-dialog h2").textContent());
  await page.fill("[data-form='record-trade'] [name='pnl']", "12.50");
  await page.click("[data-form='record-trade'] button[type='submit']");
  await page.waitForTimeout(1200);
  console.log("trade toast:", await page.locator("#orbit-toast").textContent());
  console.log("trade row visible:", await page.locator("#orbit-dialog", { hasText: "12.50" }).count());

  await page.locator("[data-action='generate-history']").first().click();
  await page.waitForTimeout(400);
  console.log("history dialog:", await page.locator("#orbit-dialog h2").textContent());
  await page.fill("[data-form='generate-history'] [name='days']", "3");
  await page.click("[data-form='generate-history'] button[type='submit']");
  await page.waitForTimeout(1200);
  console.log("history toast:", await page.locator("#orbit-toast").textContent());

  await page.locator("[data-action='adjust-balance'][data-id$=':credit']").first().click();
  await page.waitForTimeout(300);
  await page.fill("[data-form='adjust-balance'] [name='amount']", "25");
  await page.fill("[data-form='adjust-balance'] [name='reason']", "goodwill");
  await page.click("[data-form='adjust-balance'] button[type='submit']");
  await page.waitForTimeout(900);
  console.log("toast:", await page.locator("#orbit-toast").textContent());

  await page.evaluate(() => { location.hash = "plans"; });
  await page.waitForTimeout(500);
  await page.locator("[data-action='edit-plan']").first().click();
  await page.waitForTimeout(400);
  console.log("plan dialog:", await page.locator("#orbit-dialog h2").textContent());
  await page.fill("[data-form='plan'] [name='name']", "Starter Plus");
  await page.click("[data-form='plan'] button[type='submit']");
  await page.waitForTimeout(800);

  await page.evaluate(() => { location.hash = "email"; });
  await page.waitForTimeout(500);
  await page.locator("[data-action='edit-template']").first().click();
  await page.waitForTimeout(500);
  console.log("template dialog:", await page.locator("#orbit-dialog h2").textContent());
  await page.click("[data-action='close']");

  await page.evaluate(() => { location.hash = "settlement"; });
  await page.waitForTimeout(500);
  console.log("settlement keys prefill:", await page.locator("[name='evmAddress']").inputValue());

  await browser.close();
  console.log("ERRORS:", errors.length);
  errors.slice(0, 20).forEach((error) => console.log(error));
})();
