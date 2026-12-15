(() => {
  "use strict";

  const marketList = document.querySelector("#landing-markets");
  for (const market of window.OrbitMarkets.markets.slice(0, 8)) {
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.href = "crypto-platform.html#bot-plans";
    link.innerHTML = window.OrbitMarkets.pairMarkup(market) + '<i class="bi bi-arrow-up-right" aria-hidden="true"></i>';
    item.append(link);
    marketList.append(item);
  }

  const connect = document.querySelector("[data-connect-wallet]");
  const label = connect.querySelector("span");
  let boot = null;
  let stopWatching = () => {};

  function showAddress(wallet) {
    stopWatching();
    label.textContent = wallet.address.slice(0, 6) + "…" + wallet.address.slice(-4);
    label.title = (wallet.chain || "wallet") + " · " + wallet.address;
    stopWatching = window.OrbitWallet.watch(wallet, () => {
      stopWatching();
      window.OrbitWallet.clear();
      label.textContent = "Connect wallet";
      label.removeAttribute("title");
    });
  }

  async function connected(selected) {
    if (!boot?.user) {
      try {
        await window.OrbitAuth.signIn(selected);
        location.href = "crypto-platform.html?plan=starter";
      } catch (error) {
        label.textContent = "Connect wallet";
        console.error(error.message);
        if (error.code !== 4001) location.href = "auth.html";
      }
      return;
    }
    try {
      const result = await fetch("/api/wallet/connect", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": boot.csrf },
        body: JSON.stringify({ chain: selected.chain, address: selected.address, provider: selected.id, chainId: selected.chainId })
      });
      const data = await result.json();
      if (!result.ok) throw new Error(data.error || "Wallet could not be saved.");
      showAddress({ ...selected, ...data.wallet });
    } catch (error) {
      label.textContent = "Connect wallet";
      console.error(error.message);
    }
  }

  connect.addEventListener("click", () => {
    window.OrbitWallet.open(connected, "Sign in to save a wallet, or connect now and sign in afterwards.");
  });

  async function init() {
    try {
      const config = await fetch("/api/config").then((r) => r.json());
      const { settings } = config;
      if (config.domainNew) {
        const banner = document.createElement("p");
        banner.className = "domain-warning";
        banner.textContent = "This domain is new, so your wallet may show a warning. That is expected — signing in is a free message and no funds move.";
        document.querySelector("#content")?.prepend(banner);
      }
      document.querySelectorAll("[data-site-name]").forEach((node) => { node.textContent = settings.name; });
      document.title = settings.name + " · Wallet-informed lending and automated strategies";
      if (settings.logo) document.querySelectorAll(".site-mark").forEach((mark) => {
        const image = new Image(); image.src = settings.logo; image.alt = ""; mark.replaceChildren(image);
      });
      if (settings.favicon) document.querySelector("#landing-favicon").href = settings.favicon;
    } catch { /* keep defaults */ }

    try {
      boot = await window.OrbitAPI.bootstrap();
      if (boot.user) {
        const state = boot.state;
        const wallet = state?.users?.[0]?.wallet;
        if (wallet) showAddress(wallet);
      }
    } catch { /* anonymous */ }

    const restored = await window.OrbitWallet.restore();
    if (restored && boot?.user) showAddress(restored);

    // Returning from a wallet app deep link: connect and continue where the
    // user left off (sign in, then land in the workspace).
    if (new URLSearchParams(location.search).get("connect") === "1") {
      const picked = await window.OrbitWallet.auto(true);
      if (picked) await connected(picked);
    }
  }
  void init();

  if ("IntersectionObserver" in window && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("site-reveal");
        observer.unobserve(entry.target);
      }
    }, { threshold: 0.12 });
    document.querySelectorAll(".site-product, .site-market-grid, .site-split, .site-steps, .site-bottom").forEach((section) => observer.observe(section));
  }
})();
