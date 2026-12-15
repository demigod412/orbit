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
  let formToken = "";
  let captcha = { provider: "none", siteKey: "" };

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

  function countdown(form, seconds) {
    const button = form.querySelector("[data-submit]");
    if (!button) return;
    let left = Math.max(1, Number(seconds) || 1);
    clearInterval(form._timer);
    button.dataset.label ??= button.textContent;
    const tick = () => {
      button.disabled = true;
      button.textContent = `Try again in ${left}s`;
      if (left-- <= 0) { clearInterval(form._timer); form._timer = null; button.disabled = false; button.textContent = button.dataset.label; }
    };
    tick();
    form._timer = setInterval(tick, 1000);
  }

  async function submit(form, handler) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      alertBox.hidden = true;
      busy(form, true);
      try { await handler(Object.fromEntries(new FormData(form))); }
      catch (error) {
        note(error.message);
        if (error.status === 429) countdown(form, error.data?.retryAfter);
      }
      finally { if (!form._timer) busy(form, false); }
    });
  }

  function loadCaptcha() {
    if (captcha.provider === "none" || !captcha.siteKey) return;
    const turnstile = captcha.provider === "turnstile";
    const script = document.createElement("script");
    script.src = turnstile ? "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
      : "https://js.hcaptcha.com/1/api.js?render=explicit";
    script.async = true;
    script.onload = () => {
      for (const box of document.querySelectorAll("[data-captcha]")) {
        const form = box.closest("form");
        const field = form?.querySelector("input[name='captchaToken']");
        if (!form || !field) continue;
        const options = {
          sitekey: captcha.siteKey,
          callback: (token) => { field.value = token; },
          "expired-callback": () => { field.value = ""; },
          "error-callback": () => { field.value = ""; }
        };
        try {
          if (turnstile) window.turnstile.render(box, options);
          else window.hcaptcha.render(box, options);
        } catch { /* retry after load */ }
      }
    };
    document.head.append(script);
  }

  submit($("[data-auth-form='login']"), async (data) => {
    try {
      const result = await OrbitAPI.post("/api/auth/login", data);
      if (result?.totp) {
        const form = $("[data-auth-form='login']");
        let field = form.querySelector("[name='totp']");
        if (!field) {
          const label = document.createElement("label");
          label.textContent = "Authenticator code";
          field = document.createElement("input");
          field.className = "form-control";
          field.name = "totp";
          field.autocomplete = "one-time-code";
          field.inputMode = "text";
          field.maxLength = 11;
          field.required = true;
          label.append(field);
          form.querySelector("[data-captcha]")?.before(label);
        }
        field.focus();
        note("Enter the 6-digit authenticator code, or a recovery code.", "ok");
        return;
      }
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

  async function walletSignIn(wallet, button) {
    try {
      note("Approve the sign-in message in your wallet…", "ok");
      await window.OrbitAuth.signIn(wallet);
      location.replace("crypto-platform.html");
    } catch (error) {
      note(error.code === 4001 ? "The signature was rejected in your wallet." : error.message);
      if (button) button.disabled = false;
    }
  }

  $("[data-wallet-login]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    note("Looking for a wallet…", "ok");
    try {
      const wallet = await window.OrbitWallet.auto(true);
      if (wallet) return walletSignIn(wallet, button);
      button.disabled = false;
      window.OrbitWallet.open((selected) => walletSignIn(selected, null), "Choose your wallet to sign in.");
    } catch (error) {
      note(error.code === 4001 ? "The signature was rejected in your wallet." : error.message);
      button.disabled = false;
    }
  });

  $("[data-auth-resend]").addEventListener("click", async function resend() {
    const button = this;
    const email = $("[data-auth-form='verify'] [name='email']").value || pendingEmail;
    if (!email) return;
    button.disabled = true;
    try {
      const result = await OrbitAPI.post("/api/auth/resend", { email });
      note(result.code ? `New code: ${result.code}` : "A new code was sent.", "ok");
      button.disabled = false;
    } catch (error) {
      note(error.message);
      const wait = Number(error.data?.retryAfter) || 0;
      if (!wait) { button.disabled = false; return; }
      let left = wait;
      button.textContent = `Resend in ${left}s`;
      const timer = setInterval(() => {
        left -= 1;
        button.textContent = `Resend in ${left}s`;
        if (left <= 0) { clearInterval(timer); button.disabled = false; button.textContent = "Resend code"; }
      }, 1000);
    }
  });

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-auth-go]");
    if (target) show(target.dataset.authGo);
  });

  async function init() {
    try {
      const data = await OrbitAPI.get("/api/config");
      const { settings } = data;
      if (data.domainNew) {
        const banner = document.createElement("p");
        banner.className = "domain-warning";
        banner.textContent = "This domain is new, so your wallet may show a warning. That is expected — signing in is a free message and no funds move.";
        $(".auth-card")?.prepend(banner);
      }
      config = { invites: settings.invites, open: settings.open };
      formToken = data.formToken || "";
      captcha = data.captcha || captcha;
      const tokenField = $("[data-auth-form='register'] [name='formToken']");
      if (tokenField) tokenField.value = formToken;
      loadCaptcha();
      document.title = `Sign in · ${settings.name}`;
      document.querySelectorAll("[data-site-name]").forEach((node) => { node.textContent = settings.name; });
      if (settings.logo) document.querySelectorAll(".site-mark").forEach((mark) => {
        const image = new Image(); image.src = settings.logo; image.alt = ""; mark.replaceChildren(image);
      });
      if (settings.favicon) $("#auth-favicon").href = settings.favicon;
      localStorage.setItem("orbit-site-name", settings.name);
      const inviteField = $("[data-invite-field]");
      inviteField.hidden = false;
      const inviteInput = inviteField.querySelector("input");
      if (!settings.invites) { inviteField.hidden = true; inviteInput.required = false; }
      else { inviteInput.required = true; }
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

    // Returning from a wallet app deep link: the page now runs inside the
    // wallet's in-app browser, so connect and continue the sign-in. Do this
    // before show() rewrites the URL without the query string.
    if (new URLSearchParams(location.search).get("connect") === "1") {
      const wallet = await window.OrbitWallet.auto(true);
      if (wallet) { await walletSignIn(wallet, null); return; }
    }

    show(location.hash === "#register" ? "register" : location.hash === "#forgot" ? "forgot" : "login");
  }
  void init();
})();
