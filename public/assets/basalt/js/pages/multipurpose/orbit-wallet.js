(() => {
  "use strict";

  const choices = [
    { id: "metamask", name: "MetaMask", chain: "evm", domains: ["io.metamask"], flags: ["isMetaMask"], windows: [] },
    { id: "trust", name: "Trust Wallet", chain: "evm", domains: ["com.trustwallet.app", "com.trustwallet"], flags: ["isTrust", "isTrustWallet"], windows: ["trustwallet", "trustWallet"] },
    { id: "coinbase", name: "Coinbase Wallet", chain: "evm", domains: ["com.coinbase.wallet", "com.coinbase"], flags: ["isCoinbaseWallet"], windows: ["coinbaseWalletExtension"] },
    { id: "binance", name: "Binance Wallet", chain: "evm", domains: ["com.binance", "com.binance.wallet"], flags: ["isBinance", "isBinanceWallet"], windows: ["binanceWallet", "BinanceChain"] },
    { id: "okx", name: "OKX Wallet", chain: "evm", domains: ["com.okex.wallet", "com.okx.wallet"], flags: ["isOkxWallet", "isOKExWallet"], windows: ["okxwallet"] },
    { id: "rabby", name: "Rabby", chain: "evm", domains: ["io.rabby"], flags: ["isRabby"], windows: ["rabby"] },
    { id: "brave", name: "Brave Wallet", chain: "evm", domains: ["com.brave.wallet"], flags: ["isBraveWallet"], windows: ["braveWallet"] },
    { id: "tronlink", name: "TronLink", chain: "tron" },
    { id: "phantom", name: "Phantom", chain: "solana" },
    { id: "solflare", name: "Solflare", chain: "solana" },
    { id: "backpack", name: "Backpack", chain: "solana" }
  ];
  const labels = { evm: "EVM", solana: "Solana" };
  const symbols = ["BTC", "ETH", "SOL", "BNB", "LTC", "POL", "JUP", "BONK", "WIF", "PYTH", "JTO", "RAY", "RENDER", "USDC", "USDT"];
  const markets = symbols.filter((symbol) => !["USDC", "USDT"].includes(symbol)).map((symbol) => `${symbol}/USDC`).concat("USDT/USDC");
  const sessionKey = "orbit-wallet-selection";
  const announced = new Map();

  const mobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    || navigator.userAgentData?.mobile === true
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  // Wallet prompts can hang when the wallet is backgrounded, so every request
  // gets a bounded wait instead of leaving the picker stuck forever.
  const chainIdNumber = (value) => {
    const raw = String(value ?? "").trim();
    try { return /^0x/i.test(raw) || /^\d+$/.test(raw) ? Number(BigInt(raw)) : NaN; } catch { return NaN; }
  };

  const withTimeout = (task, ms, message) => Promise.race([
    task,
    new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(message), { code: "timeout" })), ms))
  ]);

  // Every deep link carries the wallet id back so the page can resume the flow
  // automatically once it reopens inside the wallet's in-app browser.
  const withReturn = (id) => {
    const url = new URL(location.href);
    url.searchParams.set("wallet", id);
    url.searchParams.set("connect", "1");
    return url.toString();
  };

  const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isAndroid = () => /Android/i.test(navigator.userAgent);

  const TRUST_COIN_ID = { evm: 60, tron: 195, solana: 501 };

  // Native app schemes. Opening the scheme directly launches an installed app;
  // the https links below are only the fallback when the app is missing.
  const appSchemes = {
    metamask: (target) => { const url = new URL(target); return `metamask://dapp/${url.host}${url.pathname}${url.search}${url.hash}`; },
    trust: (target, chain) => `trust://open_url?coin_id=${TRUST_COIN_ID[chain] || 60}&url=${encodeURIComponent(target)}`,
    coinbase: (target) => `cbwallet://dapp?url=${encodeURIComponent(target)}`,
    binance: (target) => `bnc://app.binance.com/deeplink?url=${encodeURIComponent(target)}`,
    okx: (target) => `okx://wallet/dapp/url?dappUrl=${encodeURIComponent(target)}`,
    phantom: (target) => `phantom://ul/v1/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(location.origin)}`,
    solflare: (target) => `solflare://ul/v1/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(location.origin)}`,
    backpack: (target) => `backpack://ul/v1/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(location.origin)}`,
    tronlink: (target) => `tronlinkoutside://pullupapp?url=${encodeURIComponent(target)}`
  };
  const appPackages = {
    metamask: "io.metamask",
    trust: "com.wallet.crypto.trustapp",
    coinbase: "org.toshi",
    binance: "com.binance.dev",
    okx: "com.okex.wallet",
    phantom: "app.phantom",
    solflare: "com.solflare.mobile",
    backpack: "app.backpack.mobile",
    tronlink: "com.tronlinkpro.wallet"
  };
  const appLinks = {
    metamask: (target) => {
      const url = new URL(target);
      return `https://metamask.app.link/dapp/${url.host}${url.pathname}${url.search}${url.hash}`;
    },
    trust: (target, chain) => `https://link.trustwallet.com/open_url?coin_id=${TRUST_COIN_ID[chain] || 60}&url=${encodeURIComponent(target)}`,
    coinbase: (target) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(target)}`,
    binance: (target) => `https://app.binance.com/deeplink?url=${encodeURIComponent(target)}`,
    okx: (target) => `https://www.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${encodeURIComponent(target)}`)}`,
    phantom: (target) => `https://phantom.app/ul/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(location.origin)}`,
    solflare: (target) => `https://solflare.com/ul/v1/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(location.origin)}`,
    backpack: (target) => `https://backpack.app/ul/v1/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(location.origin)}`,
    tronlink: () => "https://www.tronlink.org"
  };

  // Android opens the app through an intent and falls back to the https link
  // only if the package is not installed. iOS launches the scheme and falls
  // back after a moment if the browser never left the page.
  function walletLaunchUrl(id, target, chain = "") {
    const universal = appLinks[id](target, chain);
    if (isAndroid() && appPackages[id]) {
      const scheme = appSchemes[id](target, chain);
      const schemeName = scheme.slice(0, scheme.indexOf("://"));
      const data = scheme.slice(scheme.indexOf("://") + 3).replace(/#/g, "%23");
      return `intent://${data}#Intent;scheme=${schemeName};package=${appPackages[id]};S.browser_fallback_url=${encodeURIComponent(universal)};end`;
    }
    return appSchemes[id] ? appSchemes[id](target, chain) : universal;
  }

  function openWalletApp(id, preset) {
    const choice = choices.find((entry) => entry.id === id);
    const target = withReturn(id);
    const url = preset || walletLaunchUrl(id, target, choice?.chain);
    const fallback = appLinks[id](target, choice?.chain);
    if (isIOS() && appSchemes[id]) {
      let launched = false;
      const mark = () => { launched = true; };
      document.addEventListener("visibilitychange", mark, { once: true });
      window.addEventListener("pagehide", mark, { once: true });
      window.addEventListener("blur", mark, { once: true });
      location.replace(url);
      setTimeout(() => {
        document.removeEventListener("visibilitychange", mark);
        window.removeEventListener("pagehide", mark);
        if (!launched && document.visibilityState === "visible") location.replace(fallback);
      }, 1200);
      return;
    }
    location.replace(url);
  }

  window.addEventListener("eip6963:announceProvider", ({ detail }) => {
    if (typeof detail?.info?.rdns === "string" && typeof detail.provider?.request === "function") {
      announced.set(detail.info.rdns.toLowerCase(), detail.provider);
      refreshButtons();
    }
  });

  function windowFor(path) {
    try { return path.split(".").reduce((object, key) => object?.[key], window); } catch { return null; }
  }

  function supports(provider, choice) {
    if (!provider) return false;
    if (typeof provider.request !== "function" && typeof provider.enable !== "function") return false;
    return (choice.flags || []).some((flag) => provider[flag] === true);
  }

  function findProvider(choice) {
    if (choice.chain === "tron") {
      const link = window.tronLink || window.tronlink;
      if (link?.tronWeb?.defaultAddress?.base58) return link.tronWeb;
      if (link?.request) return link;
      return window.tronWeb?.defaultAddress ? window.tronWeb : null;
    }
    if (choice.chain === "solana") {
      if (choice.id === "phantom") return window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
      if (choice.id === "solflare") return window.solflare;
      return window.backpack?.solana || (window.backpack?.isBackpack ? window.backpack : null);
    }
    if (choice.unsupported) return null;
    // Dedicated wallet windows win over the shared injected list.
    for (const path of choice.windows || []) {
      const found = windowFor(path);
      if (found && (typeof found.request === "function" || typeof found.enable === "function")) return found;
    }
    const discovered = choice.domains.map((domain) => announced.get(domain)).find(Boolean);
    if (discovered) return discovered;
    const injected = (window.ethereum?.providers || [window.ethereum]).filter(Boolean);
    const foreign = choices.filter((other) => other.chain === "evm" && other.id !== choice.id);
    const matches = injected.filter((provider) => supports(provider, choice));
    if (!matches.length) return null;
    // MetaMask and Trust can flag the same provider; prefer an unclaimed one.
    return matches.find((provider) => !foreign.some((other) => supports(provider, other))) || matches[0];
  }

  function selection(choice, provider, address, chainId) {
    if (choice.chain === "evm" && !/^0x[a-fA-F0-9]{40}$/.test(address || "")) return null;
    if (choice.chain === "solana" && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address || "")) return null;
    if (choice.chain === "tron" && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address || "")) return null;
    return { id: choice.id, name: choice.name, chain: choice.chain, address, chainId, provider };
  }

  function remember(choice) {
    try {
      if (choice) sessionStorage.setItem(sessionKey, choice.id);
      else sessionStorage.removeItem(sessionKey);
    } catch { /* Connection still works for the current page. */ }
  }

  async function connect(choice) {
    const provider = findProvider(choice);
    if (!provider) throw new Error(`Open this page in a browser with ${choice.name} installed, then try again.`);
    let connected;
    if (choice.chain === "evm") {
      await configReady.catch(() => {});
      // Legacy providers without request() only expose enable().
      const accounts = typeof provider.request === "function"
        ? await withTimeout(provider.request({ method: "eth_requestAccounts" }), 90000, "The wallet did not respond. Open it and try again.")
        : await withTimeout(provider.enable(), 90000, "The wallet did not respond. Open it and try again.");
      const address = Array.isArray(accounts) ? accounts[0] : accounts;
      let chainId = typeof provider.request === "function"
        ? await provider.request({ method: "eth_chainId" }).catch(() => null)
        : null;
      // Move an unsupported network onto the first enabled chain before signing.
      if (typeof provider.request === "function" && chainsConfig.evm.length
        && !chainsConfig.evm.some((entry) => entry.id === chainIdNumber(chainId))) {
        const target = chainsConfig.evm[0];
        try {
          await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${target.id.toString(16)}` }] });
          chainId = `0x${target.id.toString(16)}`;
        } catch { /* the picker shows a wrong-network warning */ }
      }
      connected = selection(choice, provider, address, chainId);
    } else if (choice.chain === "tron") {
      if (typeof provider.request === "function") {
        await withTimeout(provider.request({ method: "tron_requestAccounts" }), 90000, "The wallet did not respond. Open TronLink and try again.");
      }
      const tw = provider.defaultAddress ? provider : provider.tronWeb;
      connected = selection(choice, tw, tw?.defaultAddress?.base58, "mainnet");
    } else {
      const result = await withTimeout(provider.connect(), 90000, "The wallet did not respond. Open it and try again.");
      connected = selection(choice, provider, (result?.publicKey || provider.publicKey)?.toString(), "mainnet");
    }
    if (!connected) throw new Error("The wallet did not return a valid account.");
    return connected;
  }

  async function restore() {
    try {
      await configReady.catch(() => {});
      const stored = sessionStorage.getItem(sessionKey);
      if (stored === "walletconnect" && wcProject) {
        await loadWalletConnect();
        const result = await window.OrbitWC.restore({ projectId: wcProject, name: "Orbit Finance", url: location.origin });
        return result ? { id: "walletconnect", name: "WalletConnect", ...result } : null;
      }
      const choice = choices.find(({ id }) => id === stored);
      const provider = choice && findProvider(choice);
      if (!provider) return null;
      if (choice.chain === "evm") {
        if (typeof provider.request !== "function") return null;
        const [address] = await provider.request({ method: "eth_accounts" });
        return selection(choice, provider, address, await provider.request({ method: "eth_chainId" }).catch(() => null));
      }
      if (choice.chain === "tron") {
        const tw = provider.defaultAddress ? provider : provider.tronWeb;
        return selection(choice, tw, tw?.defaultAddress?.base58, "mainnet");
      }
      const key = provider.publicKey;
      return key ? selection(choice, provider, key.toString(), "mainnet") : null;
    } catch { return null; }
  }

  function watch(connection, onChange) {
    const { provider, chain, address, chainId } = connection;
    if (typeof provider.on !== "function") return () => {};
    const accountChanged = (value) => {
      const account = chain === "evm" ? value?.[0] : value?.toString();
      if (!account || (chain === "evm" ? account.toLowerCase() !== address.toLowerCase() : account !== address)) onChange();
    };
    const chainChanged = (nextChain) => { if (nextChain !== chainId) onChange(); };
    const handlers = [["disconnect", onChange], [chain === "evm" ? "accountsChanged" : "accountChanged", accountChanged]];
    if (chain === "evm") handlers.push(["chainChanged", chainChanged]);
    for (const [name, callback] of handlers) provider.on(name, callback);
    return () => {
      const remove = provider.removeListener || provider.off;
      if (!remove) return;
      for (const [name, callback] of handlers) remove.call(provider, name, callback);
    };
  }

  async function solanaRead(method, params) {
    const response = await fetch(chainsConfig.solana?.rpc || "https://api.mainnet-beta.solana.com", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(8000), credentials: "omit", referrerPolicy: "no-referrer"
    });
    const data = await response.json();
    if (!response.ok || data.error || !Object.hasOwn(data, "result")) throw new Error("Solana network data is temporarily unavailable. Try again shortly.");
    return data.result;
  }

  async function snapshot(connection) {
    const { provider, address, chain, chainId } = connection;
    const checkedAt = new Date().toISOString();
    if (chain === "solana") {
      const [balance, signatures] = await Promise.all([
        solanaRead("getBalance", [address, { commitment: "confirmed" }]),
        solanaRead("getSignaturesForAddress", [address, { limit: 8, commitment: "confirmed" }])
      ]);
      return { units: balance.value / 1e9, asset: "SOL", network: "Solana mainnet", checkedAt,
        history: signatures.map(({ signature, blockTime, err }) => ({
          reference: signature, date: blockTime ? new Date(blockTime * 1000).toISOString() : null, status: err ? "Failed" : "Confirmed"
        })) };
    }
    if (chain === "tron") {
      const tw = provider.defaultAddress ? provider : provider.tronWeb;
      const sun = await tw.trx.getBalance(address);
      return { units: sun / 1e6, asset: "TRX", network: "TRON mainnet", checkedAt, history: [] };
    }
    const id = Number(BigInt(chainId || "0x1"));
    const meta = chainsConfig.evm.find((entry) => entry.id === id);
    const balance = await provider.request({ method: "eth_getBalance", params: [address, "latest"] });
    const signer = Number.isInteger(id) && id === 1
      ? await provider.request({ method: "eth_getTransactionCount", params: [address, "latest"] }).catch(() => null)
      : null;
    return {
      units: Number(BigInt(balance)) / 1e18, asset: meta?.symbol || "ETH",
      network: meta ? `${meta.name} mainnet` : "Unknown network", checkedAt,
      ...(signer !== null ? { outgoing: Number(BigInt(signer)) } : {})
    };
  }

  const walletBackdrop = document.createElement("div");
  walletBackdrop.className = "wallet-backdrop";
  walletBackdrop.hidden = true;
  const walletDialog = document.createElement("div");
  walletDialog.className = "wallet-picker";
  walletDialog.hidden = true;
  walletDialog.setAttribute("role", "dialog");
  walletDialog.setAttribute("aria-modal", "true");
  walletDialog.setAttribute("aria-labelledby", "wallet-picker-title");
  walletDialog.innerHTML = `<div class="wallet-picker-top"><div><h2 id="wallet-picker-title">Connect wallet</h2><p id="wallet-picker-note"></p></div>
    <button type="button" data-wallet-close aria-label="Close wallet picker"><i class="bi bi-x-lg" aria-hidden="true"></i></button></div>
    <div class="wallet-picker-options">${choices.map(({ id, name, chain, unsupported }) => `<a class="wallet-option" href="#" data-wallet-choice="${id}"${unsupported ? ' aria-disabled="true"' : ""}>
      <img src="wallets/${id}.png" width="36" height="36" alt=""><span><strong>${name}</strong><small>${labels[chain]}</small></span>
      <span class="wallet-option-status"></span><i class="bi bi-chevron-right" aria-hidden="true"></i></a>`).join("")}</div>
    <div data-wc-slot></div>
    <div data-connected-slot></div>
    <p class="wallet-picker-feedback" role="status" aria-live="polite" hidden></p>`;
  document.body.append(walletBackdrop, walletDialog);

  const isOpen = () => !walletDialog.hidden;
  let lastFocus = null;
  function closePicker() {
    if (!isOpen()) return;
    walletDialog.hidden = true;
    walletDialog.removeAttribute("open");
    walletBackdrop.hidden = true;
    document.body.classList.remove("wallet-picker-lock");
    attempt++;
    try { lastFocus?.focus?.(); } catch { /* optional */ }
  }
  function showPicker() {
    lastFocus = document.activeElement;
    walletDialog.hidden = false;
    walletDialog.setAttribute("open", "");
    walletBackdrop.hidden = false;
    document.body.classList.add("wallet-picker-lock");
    walletDialog.querySelector("[data-wallet-close]")?.focus();
  }
  walletBackdrop.addEventListener("click", closePicker);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isOpen()) { event.preventDefault(); closePicker(); }
  });
  const hasDialog = typeof window.HTMLDialogElement?.prototype?.showModal === "function";
  console.info(`[orbit-wallet] overlay picker active, dialog support=${hasDialog}, mobile=${mobile()}`);

  let wcProject = "";
  let wcLoader = null;
  let chainsConfig = { evm: [], solana: false, tron: false };
  const configReady = fetch("/api/config").then((response) => response.json()).then((data) => {
    wcProject = data.walletConnect || "";
    chainsConfig = data.chains || chainsConfig;
    renderExtras();
  }).catch(() => {});
  try { void configReady; } catch { /* ignore */ }

  // The launch URL is prepared here so the click handler can navigate with the
  // original user gesture intact (iOS drops schemes fired after an await).
  function hydrateLaunchButtons() {
    for (const node of walletDialog.querySelectorAll("[data-wallet-choice]")) {
      const choice = choices.find(({ id }) => id === node.dataset.walletChoice);
      if (!choice || !mobile() || !appLinks[choice.id]) continue;
      node.dataset.launch = walletLaunchUrl(choice.id, withReturn(choice.id), choice.chain);
    }
  }

  function renderExtras() {
    const slot = walletDialog.querySelector("[data-wc-slot]");
    if (!slot) return;
    const links = mobile() ? choices.filter(({ id }) => appLinks[id]) : [];
    slot.innerHTML = (wcProject ? `<button type="button" class="wallet-wc" data-wallet-choice="walletconnect"><i class="bi bi-qr-code" aria-hidden="true"></i><span><strong>WalletConnect</strong><small>${mobile() ? "Open an installed mobile wallet" : "Scan with a mobile wallet"}</small></span></button>` : "")
      + (links.length ? `<div class="wallet-deeplinks"><span>Open in</span>${links.map(({ id, name, chain }) => {
        const url = withReturn(id);
        return `<a href="${appLinks[id](url, chain)}" data-wallet-app="${id}" data-launch="${walletLaunchUrl(id, url, chain)}" rel="noopener">${name}</a>`;
      }).join("")}</div><p class="wallet-app-hint">If nothing opens, tap the browser menu and choose “Open in browser”.</p>` : "")
      + (!mobile() && !wcProject ? `<button type="button" class="wallet-wc" data-copy-link><i class="bi bi-link-45deg" aria-hidden="true"></i><span><strong>Copy sign-in link</strong><small>Open it on your phone</small></span></button>` : "");
    hydrateLaunchButtons();
    console.info(`[orbit-wallet] picker ready, walletConnect=${Boolean(wcProject)}`);
  }

  function loadWalletConnect() {
    if (window.OrbitWC) return Promise.resolve();
    wcLoader ??= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "vendor/walletconnect.iife.js";
      script.onload = () => window.OrbitWC ? resolve() : reject(new Error("WalletConnect failed to load."));
      script.onerror = () => reject(new Error("WalletConnect failed to load."));
      document.head.append(script);
    });
    return wcLoader;
  }
  let handler;
  let attempt = 0;
  let panelMode = false;
  let onDisconnect = null;
  let connected = null;

  function refreshButtons() {
    if (!isOpen()) return;
    for (const entry of walletDialog.querySelectorAll("[data-wallet-choice]")) {
      const choice = choices.find(({ id }) => id === entry.dataset.walletChoice);
      if (!choice) continue;
      const status = entry.querySelector(".wallet-option-status");
      if (connected) continue;
      status.textContent = findProvider(choice) ? "Detected" : mobile() && appLinks[choice.id] ? "Open app" : "Not detected";
    }
    const copy = walletDialog.querySelector("[data-copy-link]");
    if (copy) copy.hidden = mobile() || Boolean(wcProject) || choices.some((choice) => choice.chain === "evm" && findProvider(choice));
  }

  function shortAddress(value) {
    return value.length > 12 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
  }

  function explorerLink() {
    if (!connected) return "";
    if (connected.chain === "solana") return `https://solscan.io/account/${connected.address}`;
    const id = Number(BigInt(connected.chainId || "0x0"));
    const chain = chainsConfig.evm.find((entry) => entry.id === id);
    return chain?.explorer ? `${chain.explorer}/address/${connected.address}` : "";
  }

  function chainFor() {
    if (!connected || connected.chain === "solana") return null;
    const id = Number(BigInt(connected.chainId || "0x0"));
    return chainsConfig.evm.find((entry) => entry.id === id) || null;
  }

  function hideConnected() {
    connected = null;
    walletDialog.querySelector("[data-connected-slot]").innerHTML = "";
    walletDialog.querySelector(".wallet-picker-options").hidden = false;
    walletDialog.removeAttribute("data-wrong-network");
    refreshButtons();
  }

  async function balanceFor(connection) {
    try {
      if (connection.chain === "solana") {
        const balance = await solanaRead("getBalance", [connection.address, { commitment: "confirmed" }]);
        return `${(balance.value / 1e9).toLocaleString("en-US", { maximumSignificantDigits: 7 })} SOL`;
      }
      const value = await connection.provider.request({ method: "eth_getBalance", params: [connection.address, "latest"] });
      return `${(Number(BigInt(value)) / 1e18).toLocaleString("en-US", { maximumSignificantDigits: 7 })} ${chainFor()?.symbol || "ETH"}`;
    } catch { return "Unavailable"; }
  }

  async function renderConnected(connection) {
    connected = connection;
    const slot = walletDialog.querySelector("[data-connected-slot]");
    walletDialog.querySelector(".wallet-picker-options").hidden = true;
    const chain = chainFor();
    const wrong = connection.chain === "evm" && !chain;
    walletDialog.toggleAttribute("data-wrong-network", wrong);
    const explorer = explorerLink();
    slot.innerHTML = `<div class="wallet-connected">
      <p class="wallet-connected-label">Connected${chain ? ` · ${chain.name}` : connection.chain === "solana" ? " · Solana" : ""}</p>
      <div class="wallet-connected-address"><span title="${connection.address}">${shortAddress(connection.address)}</span>
        <button type="button" data-wallet-copy>Copy</button>
        ${explorer ? `<a href="${explorer}" target="_blank" rel="noopener">Explorer</a>` : ""}
      </div>
      <p class="wallet-connected-balance" data-wallet-balance>Balance: reading…</p>
      ${wrong ? `<p class="wallet-connected-warn">This network is not enabled. Switch to continue.</p>` : ""}
      ${connection.chain === "evm" ? `<div class="wallet-connected-switch">
        <label>Network <select data-wallet-network>${chainsConfig.evm.map((entry) =>
          `<option value="${entry.id}"${entry.id === chain?.id ? " selected" : ""}>${entry.name}</option>`).join("")}</select></label>
        <button type="button" data-wallet-switch${wrong ? " class=\"is-primary\"" : ""}>Switch network</button>
      </div>` : ""}
      <div class="wallet-connected-actions">
        <button type="button" data-wallet-done class="is-primary">Continue</button>
      </div>
    </div>`;
    slot.querySelector("[data-wallet-balance]").textContent = `Balance: ${await balanceFor(connection)}`;
  }

  async function switchNetwork(id) {
    const target = chainsConfig.evm.find((entry) => entry.id === Number(id));
    if (!target || !connected) return;
    const feedback = walletDialog.querySelector(".wallet-picker-feedback");
    try {
      const params = [{ chainId: `0x${target.id.toString(16)}` }];
      try {
        await connected.provider.request({ method: "wallet_switchEthereumChain", params });
      } catch (error) {
        if (error?.code !== 4902) throw error;
        await connected.provider.request({
          method: "wallet_addEthereumChain",
          params: [{ chainId: `0x${target.id.toString(16)}`, chainName: target.name, nativeCurrency: { name: target.symbol, symbol: target.symbol, decimals: 18 }, rpcUrls: [target.rpc || ""], blockExplorerUrls: [target.explorer] }]
        });
      }
      connected.chainId = `0x${target.id.toString(16)}`;
      await handler(connected);
      await renderConnected(connected);
      feedback.textContent = `${target.name} selected.`;
    } catch (error) {
      feedback.hidden = false;
      feedback.textContent = error?.code === 4001 ? "Network switch was declined." : error.message || "Could not switch network.";
    }
  }

  function open(onConnect, note = mobile() ? "Choose your wallet app to share your public address." : "Choose your browser wallet to share your public address.", options = {}) {
    handler = onConnect;
    panelMode = Boolean(options.panel);
    onDisconnect = options.onDisconnect || null;
    attempt++;
    walletDialog.querySelector("#wallet-picker-note").textContent = note;
    walletDialog.querySelector(".wallet-picker-feedback").hidden = true;
    walletDialog.removeAttribute("aria-busy");
    hideConnected();
    if (!isOpen()) showPicker();
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    hydrateLaunchButtons();
    refreshButtons();
  }

  walletDialog.querySelector("[data-wallet-close]").addEventListener("click", closePicker);

  walletDialog.addEventListener("click", async (event) => {
    const app = event.target.closest("[data-wallet-app]");
    if (app) { event.preventDefault(); openWalletApp(app.dataset.walletApp, app.dataset.launch); return; }
    if (event.target.closest("[data-copy-link]")) {
      event.preventDefault();
      const feedback = walletDialog.querySelector(".wallet-picker-feedback");
      const url = new URL(location.href);
      url.searchParams.set("connect", "1");
      url.searchParams.delete("wallet");
      try { await navigator.clipboard.writeText(url.toString()); feedback.hidden = false; feedback.textContent = "Link copied. Open it on your phone."; }
      catch { feedback.hidden = false; feedback.textContent = url.toString(); }
      return;
    }
    if (event.target.closest("[data-wallet-copy]") && connected) {
      const feedback = walletDialog.querySelector(".wallet-picker-feedback");
      try { await navigator.clipboard.writeText(connected.address); feedback.hidden = false; feedback.textContent = "Address copied."; }
      catch { feedback.hidden = false; feedback.textContent = `Copy failed. The address is ${connected.address}.`; }
      return;
    }
    if (event.target.closest("[data-wallet-done]")) { closePicker(); return; }
    if (event.target.closest("[data-wallet-switch]")) {
      await switchNetwork(walletDialog.querySelector("[data-wallet-network]").value);
      return;
    }
    if (event.target.closest("[data-wallet-disconnect]") && connected) {
      if (connected.id === "walletconnect") {
        try { await window.OrbitWC?.disconnect(); } catch { /* optional */ }
      } else {
        try { await connected.provider.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }); } catch { /* optional */ }
      }
      remember(null);
      hideConnected();
      if (onDisconnect) onDisconnect();
      return;
    }
  });
  walletDialog.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-wallet-choice]");
    if (!button || walletDialog.hasAttribute("aria-busy")) return;
    event.preventDefault();
    if (button.getAttribute("aria-disabled") === "true") return;
    if (button.dataset.walletChoice === "walletconnect") {
      if (!wcProject) return;
      const request = ++attempt;
      const feedback = walletDialog.querySelector(".wallet-picker-feedback");
      feedback.hidden = false;
      feedback.textContent = "Opening WalletConnect…";
      walletDialog.setAttribute("aria-busy", "true");
      try {
        await loadWalletConnect();
        const result = await window.OrbitWC.connect({
          projectId: wcProject, name: document.querySelector("[data-site-name]")?.textContent || "Orbit Finance", url: location.origin
        });
        if (request !== attempt || !isOpen()) return;
        remember({ id: "walletconnect" });
        closePicker();
        handler({ id: "walletconnect", name: "WalletConnect", chain: result.chain, address: result.address, chainId: result.chainId, provider: result.provider });
      } catch (error) {
        if (request !== attempt || !isOpen()) return;
        feedback.textContent = error.message || "WalletConnect could not be completed.";
      } finally {
        if (request === attempt) walletDialog.removeAttribute("aria-busy");
      }
      return;
    }
    const choice = choices.find(({ id }) => id === button.dataset.walletChoice);
    const status = button.querySelector(".wallet-option-status");
    const request = ++attempt;
    const feedback = walletDialog.querySelector(".wallet-picker-feedback");
    feedback.hidden = false;
    status.textContent = "Connecting…";
    feedback.textContent = `Opening ${choice.name}…`;
    walletDialog.setAttribute("aria-busy", "true");
    const pending = setTimeout(() => { if (request === attempt) status.textContent = "Awaiting approval…"; }, 900);
    try {
      const provider = findProvider(choice);
      if (!provider && mobile() && appLinks[choice.id]) {
        remember(choice);
        status.textContent = "Opening…";
        feedback.textContent = `Opening ${choice.name}…`;
        openWalletApp(choice.id, button.dataset.launch);
        return;
      }
      if (!provider) throw Object.assign(new Error(mobile()
        ? `${choice.name} runs as a desktop browser extension. Use WalletConnect or open this page inside the ${choice.name} app.`
        : `${choice.name} was not detected in this browser. Install the ${choice.name} extension, then reload and try again.`), { code: "missing" });
      const connection = await connect(choice);
      clearTimeout(pending);
      if (request !== attempt || !isOpen()) return;
      status.textContent = "Detected";
      remember(choice);
      if (panelMode) {
        await handler(connection);
        await renderConnected(connection);
        feedback.hidden = true;
      } else {
        closePicker();
        handler(connection);
      }
    } catch (error) {
      clearTimeout(pending);
      if (request !== attempt || !isOpen()) return;
      if (error.code === 4001) {
        status.textContent = "Rejected";
        feedback.textContent = "Connection rejected in your wallet.";
      } else if (error.code === -32002) {
        status.textContent = "Awaiting approval…";
        feedback.textContent = "Open your wallet to respond to the pending request.";
      } else if (error.code === "missing") {
        status.textContent = "Not detected";
        feedback.textContent = error.message;
      } else if (error.code === "timeout") {
        status.textContent = "No response";
        feedback.textContent = error.message;
      } else {
        status.textContent = "Failed";
        feedback.textContent = error.message || "Connection failed. Unlock your wallet and try again.";
      }
    } finally {
      if (request === attempt) walletDialog.removeAttribute("aria-busy");
    }
  });

  function pairMarkup(pair) {
    const [base, quote] = pair.split("/");
    if (!symbols.includes(base) || !symbols.includes(quote)) return "";
    return `<span class="orbit-pair"><span class="orbit-pair-icons" aria-hidden="true">
      <img src="tokens/${base}.png" alt="" width="26" height="26" decoding="async"><img src="tokens/${quote}.png" alt="" width="26" height="26" decoding="async"></span>
      <strong>${base}<span>/${quote}</span></strong></span>`;
  }

  async function auto(request = false) {
    const wanted = new URLSearchParams(location.search).get("wallet");
    // Deep-link relaunch before any await so the gesture survives on iOS.
    const wantedChoice = wanted && choices.find(({ id }) => id === wanted);
    if (request && wantedChoice && mobile() && appLinks[wanted] && !findProvider(wantedChoice)) {
      openWalletApp(wanted);
      return null;
    }
    if (request) await configReady.catch(() => {});
    const queue = wanted ? [...choices.filter(({ id }) => id === wanted), ...choices.filter(({ id }) => id !== wanted)] : choices;
    const settle = (value) => {
      if (value && wanted) {
        const url = new URL(location.href);
        url.searchParams.delete("wallet");
        url.searchParams.delete("connect");
        history.replaceState(null, "", url.toString());
      }
      return value;
    };
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    let sawProvider = false;
    for (const choice of queue) {
      if (choice.unsupported) continue;
      const provider = findProvider(choice);
      if (!provider) continue;
      sawProvider = true;
      try {
        if (choice.chain === "evm") {
          let [address] = typeof provider.request === "function"
            ? await provider.request({ method: "eth_accounts" })
            : [await provider.enable().then((list) => list?.[0]).catch(() => "")];
          if (!address && request) {
            if (typeof provider.request === "function") [address] = await withTimeout(provider.request({ method: "eth_requestAccounts" }), 90000, "Wallet did not respond.");
            else address = await withTimeout(provider.enable(), 90000, "Wallet did not respond.").then((list) => list?.[0]);
          }
          const chainId = await provider.request({ method: "eth_chainId" }).catch(() => null);
          const value = selection(choice, provider, address, chainId);
          if (value) return settle(value);
        } else if (choice.chain === "tron") {
          const tw = provider.defaultAddress ? provider : provider.tronWeb;
          const address = tw?.defaultAddress?.base58;
          if (!address && request && typeof provider.request === "function") {
            await provider.request({ method: "tron_requestAccounts" }).catch(() => {});
          }
          const value = selection(choice, tw, address || tw?.defaultAddress?.base58, "mainnet");
          if (value) return settle(value);
        } else {
          let key = provider.publicKey;
          if (!key) {
            try { const result = await provider.connect({ onlyIfTrusted: true }); key = result?.publicKey; }
            catch { if (request) { const result = await provider.connect(); key = result?.publicKey; } }
          }
          const value = selection(choice, provider, key?.toString(), "mainnet");
          if (value) return settle(value);
        }
      } catch { /* try the next wallet */ }
    }
    // WalletConnect is the fallback for mobile browsers and for desktops with
    // no extension at all; a desktop rejection should surface instead of
    // popping the QR modal over the user's wallet prompt.
    if (request && wcProject && (mobile() || !sawProvider)) {
      try {
        await loadWalletConnect();
        const result = await window.OrbitWC.connect({ projectId: wcProject, name: "Orbit Finance", url: location.origin });
        remember({ id: "walletconnect" });
        return settle({ id: "walletconnect", name: "WalletConnect", chain: result.chain, address: result.address, chainId: result.chainId, provider: result.provider });
      } catch { /* fall through */ }
    }
    return null;
  }

  async function simulateSolana(serialized) {
    const data = await solanaRead("simulateTransaction", [serialized, { encoding: "base64", commitment: "confirmed" }]);
    return data?.value?.err ? String(data.value.err) : "";
  }

  window.OrbitWallet = { open, restore, watch, snapshot, auto, openWalletApp, walletLaunchUrl, simulateSolana, clear: () => remember(null) };
  window.OrbitMarkets = { markets, pairMarkup };
  window.dispatchEvent(new Event("eip6963:requestProvider"));
})();

