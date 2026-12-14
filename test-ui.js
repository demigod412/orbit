const { chromium } = require("playwright");

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  async function contextFor(email, password) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();
    page.on("console", (msg) => { if (msg.type() === "error") errors.push(`[console:${email}] ${msg.text()}`); });
    page.on("pageerror", (error) => errors.push(`[pageerror:${email}] ${error.message}`));
    await page.goto("http://127.0.0.1:3000/auth.html");
    await page.fill("[data-auth-form='login'] [name='email']", email);
    await page.fill("[data-auth-form='login'] [name='password']", password);
    await page.click("[data-auth-form='login'] [data-submit]");
    await page.waitForURL("**/crypto-platform.html", { timeout: 10000 });
    await page.waitForTimeout(800);
    return { context, page };
  }

  const routes = {
    user: ["overview", "wallet", "activity", "loan-plans", "my-loans", "bot-plans", "my-bots", "notifications", "account"],
    admin: ["admin", "loan-review", "members", "approvals", "payouts", "readiness", "plans", "settlement", "email", "settings", "anti-bot", "audit"]
  };

  const admin = await contextFor("admin@example.com", "admin12345");
  console.log("admin booted, title:", await admin.page.title());
  for (const route of routes.admin) {
    await admin.page.evaluate((r) => { location.hash = r; }, route);
    await admin.page.waitForTimeout(450);
    const head = await admin.page.locator(".orbit-head h1").textContent().catch(() => "MISSING");
    console.log("admin", route, "->", head);
  }
  await admin.page.screenshot({ path: "shot-admin.png", fullPage: false });
  await admin.context.close();

  const user = await contextFor("alex@example.test", "demo1234");
  console.log("user booted, title:", await user.page.title());
  for (const route of routes.user) {
    await user.page.evaluate((r) => { location.hash = r; }, route);
    await user.page.waitForTimeout(450);
    const head = await user.page.locator(".orbit-head h1").textContent().catch(() => "MISSING");
    console.log("user", route, "->", head);
  }
  await user.page.evaluate(() => { location.hash = "wallet"; });
  await user.page.waitForTimeout(500);
  await user.page.screenshot({ path: "shot-user.png", fullPage: false });
  await user.context.close();

  await browser.close();
  console.log("ERRORS:", errors.length);
  for (const error of errors.slice(0, 30)) console.log(error);
})();
