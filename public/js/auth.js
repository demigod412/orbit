(() => {
  "use strict";
  const $ = (sel) => document.querySelector(sel);
  const forms = document.querySelectorAll("[data-auth-form]");
  const alertBox = $("#auth-alert");
  const copy = {
    login: ["Workspace access", "Sign in", "Use the email and password on your account."],
    register: ["New account", "Create an account", "Registration is invite-based. Your email will be verified with a code."],
    verify: ["One more step", "Verify your email", "Enter the code we sent to finish creating the account."],
    forgot: ["Password reset", "Reset your password", "We will email a 6-digit reset code."],
    reset: ["Password reset", "Choose a new password", "Enter the reset code and your new password."],
    success: ["Workspace access", "Done", ""]
  };
  let config = { invites: true, open: true };
  let pendingEmail = "";

  function show(name) {
    for (const form of forms) form.hidden = form.dataset.authForm !== name;
    const [kicker, title, lead] = copy[name] || copy.login;
    $("[data-auth-kicker]").textContent = kicker;
    $("[data-auth-title]").textContent = title;
    $("[data-auth-lead]").textContent = lead;
    alertBox.hidden = true;
    history.replaceState(null, "", name === "login" ? location.pathname : `#${name}`);
    if (name === "success") { $("[data-auth-kicker]").textContent = copy.success[0]; $("[data-auth-title]").textContent = pendingEmail.title; }
  }

  function note(message, tone = "bad") {
    alertBox.textContent = message;
    alertBox.dataset.tone = tone;
    alertBox.hidden = false;
  }

  function codeNotice(data) {
    return data?.delivery === "outbox" && data.code ? ` SMTP is not configured, so your code is shown here: ${data.code}` : "";
  }

  function busy(form, on) {
    const button = form.querySelector("[data-submit]");
    if (button) { button.disabled = on; button.dataset.label ??= button.textContent; button.textContent = on ? "Working…" : button.dataset.label; }
  }

  async function submit(form, handler) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      alertBox.hidden = true;
      busy(form, true);
      try { await handler(Object.fromEntries(new FormData(form))); }
      catch (error) { note(error.message); }
      finally { busy(form, false); }
    });
  }

  submit($("[data-auth-form='login']"), async (data) => {
    try {
      await OrbitAPI.post("/api/auth/login", data);
      location.replace("crypto-platform.html");
    } catch (error) {
      if (error.data?.unverified) {
        $("[data-auth-form='verify'] [name='email']").value = data.email;
        show("verify");
        note(error.data.code ? `Verify your email. SMTP is not configured, so the code is: ${error.data.code}` : error.message);
        return;
      }
      throw error;
    }
  });

  submit($("[data-auth-form='register']"), async (data) => {
    if (!config.open && !data.invite) throw new Error("Registration is closed. An invite code is required.");
    const result = await OrbitAPI.post("/api/auth/register", data);
    pendingEmail = result.email;
    $("[data-auth-form='verify'] [name='email']").value = result.email;
    show("verify");
    if (result.code) {
      $("[data-verify-hint]").textContent = `SMTP is not configured. Your verification code is ${result.code}`;
      $("[data-auth-form='verify'] [name='code']").focus();
    } else {
      $("[data-verify-hint]").textContent = "Enter the 6-digit code from your inbox.";
    }
    note("Account created. Check your email for the code.", "ok");
  });

  submit($("[data-auth-form='verify']"), async (data) => {
    await OrbitAPI.post("/api/auth/verify", data);
    location.replace("crypto-platform.html");
  });

  submit($("[data-auth-form='forgot']"), async (data) => {
    const result = await OrbitAPI.post("/api/auth/forgot", data);
    $("[data-auth-form='reset'] [name='email']").value = data.email;
    show("reset");
    note(result.code ? `SMTP is not configured. Reset code: ${result.code}` : "Reset code sent. Check your inbox.", "ok");
  });

  submit($("[data-auth-form='reset']"), async (data) => {
    await OrbitAPI.post("/api/auth/reset", data);
    $("[data-auth-form='login'] [name='email']").value = data.email;
    show("login");
    note("Password changed. Sign in with your new password.", "ok");
  });

  $("[data-wallet-login]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    note("Open your wallet and approve the sign-in message…", "ok");
    try {
      const wallet = await window.OrbitWallet.auto(true);
      if (!wallet) throw new Error("No browser wallet was detected. Open this page inside your wallet app or install an extension.");
      await window.OrbitAuth.signIn(wallet);
      location.replace("crypto-platform.html");
    } catch (error) {
      note(error.code === 4001 ? "The signature was rejected in your wallet." : error.message);
      button.disabled = false;
    }
  });

  $("[data-auth-resend]").addEventListener("click", async () => {
    const email = $("[data-auth-form='verify'] [name='email']").value || pendingEmail;
    if (!email) return;
    try {
      const result = await OrbitAPI.post("/api/auth/resend", { email });
      note(result.code ? `New code: ${result.code}` : "A new code was sent.", "ok");
    } catch (error) { note(error.message); }
  });

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-auth-go]");
    if (target) show(target.dataset.authGo);
  });

  async function init() {
    try {
      const { settings } = await OrbitAPI.get("/api/config");
      config = { invites: settings.invites, open: settings.open };
      document.title = `Sign in · ${settings.name}`;
      document.querySelectorAll("[data-site-name]").forEach((node) => { node.textContent = settings.name; });
      if (settings.logo) document.querySelectorAll(".site-mark").forEach((mark) => {
        const image = new Image(); image.src = settings.logo; image.alt = ""; mark.replaceChildren(image);
      });
      if (settings.favicon) $("#auth-favicon").href = settings.favicon;
      localStorage.setItem("orbit-site-name", settings.name);
      if (settings.invites) { const field = $("[data-invite-field]"); field.hidden = false; }
      if (!settings.open && !settings.invites) { /* invites already required */ }
      if (!settings.open && settings.invites) {
        $("[data-auth-form='register'] .auth-hint").textContent = "Registration is closed unless you hold an invite code.";
      }
    } catch { /* defaults */ }

    const invite = new URLSearchParams(location.search).get("invite");
    if (invite) $("[data-auth-form='register'] [name='invite']").value = invite;

    try {
      const boot = await OrbitAPI.bootstrap();
      if (boot.user) {
        if (location.hash === "#stay") show("login");
        else location.replace("crypto-platform.html");
      }
    } catch { /* anonymous */ }

    show(location.hash === "#register" ? "register" : location.hash === "#forgot" ? "forgot" : "login");
  }
  void init();
})();
