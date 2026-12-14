(() => {
  "use strict";

  const choices = [
    { id: "metamask", name: "MetaMask", chain: "evm", domains: ["io.metamask"], flag: "isMetaMask" },
    { id: "trust", name: "Trust Wallet", chain: "evm", domains: ["com.trustwallet.app", "com.trustwallet"], flag: "isTrust" },
    { id: "coinbase", name: "Coinbase Wallet", chain: "evm", domains: ["com.coinbase.wallet", "com.coinbase"], flag: "isCoinbaseWallet" },
    { id: "binance", name: "Binance Wallet", chain: "evm", domains: ["com.binance", "com.binance.wallet"], flag: "isBinance" },
    { id: "phantom", name: "Phantom", chain: "solana" },
    { id: "solflare", name: "Solflare", chain: "solana" },
    { id: "backpack", name: "Backpack", chain: "solana" },
    { id: "tronlink", name: "TronLink", chain: "tron" }
  ];
  const labels = { evm: "EVM", solana: "Solana", tron: "TRON" };
  const symbols = ["BTC", "ETH", "SOL", "BNB", "LTC", "POL", "TRX", "JUP", "BONK", "WIF", "PYTH", "JTO", "RAY", "RENDER", "USDC", "USDT"];
  const markets = symbols.filter((symbol) => !["USDC", "USDT"].includes(symbol)).map((symbol) => `${symbol}/USDC`).concat("USDT/USDC");
  const sessionKey = "orbit-wallet-selection";
  const announced = new Map();

  window.addEventListener("eip6963:announceProvider", ({ detail }) => {
    if (typeof detail?.info?.rdns === "string" && typeof detail.provider?.request === "function") {
      announced.set(detail.info.rdns.toLowerCase(), detail.provider);
      refreshButtons();
    }
  });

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
    const discovered = choice.domains.map((domain) => announced.get(domain)).find(Boolean);
    if (discovered) return discovered;
    if (choice.id === "trust" && window.trustwallet?.request) return window.trustwallet;
    const injected = window.ethereum?.providers || [window.ethereum];
    return injected.find((provider) => provider?.[choice.flag] && typeof provider.request === "function"
      && (choice.id !== "metamask" || !choices.some((other) => other.chain === "evm" && other.id !== "metamask" && provider[other.flag])));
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
      const [address] = await provider.request({ method: "eth_requestAccounts" });
      const chainId = await provider.request({ method: "eth_chainId" }).catch(() => null);
      connected = selection(choice, provider, address, chainId);
    } else if (choice.chain === "tron") {
      if (typeof provider.request === "function") await provider.request({ method: "tron_requestAccounts" });
      const tw = provider.defaultAddress ? provider : provider.tronWeb;
      connected = selection(choice, tw, tw?.defaultAddress?.base58, "mainnet");
    } else {
      const result = await provider.connect();
      connected = selection(choice, provider, (result?.publicKey || provider.publicKey)?.toString(), "mainnet");
    }
    if (!connected) throw new Error("The wallet did not return a valid account.");
    return connected;
  }

  async function restore() {
    try {
      const choice = choices.find(({ id }) => id === sessionStorage.getItem(sessionKey));
      const provider = choice && findProvider(choice);
      if (!provider) return null;
      if (choice.chain === "evm") {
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
    const response = await fetch("https://api.mainnet-beta.solana.com", {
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
    if (chainId !== "0x1") throw new Error("Switch your wallet to Ethereum Mainnet, then reconnect to check eligibility.");
    const [balance, outgoing] = await Promise.all([
      provider.request({ method: "eth_getBalance", params: [address, "latest"] }),
      provider.request({ method: "eth_getTransactionCount", params: [address, "latest"] })
    ]);
    return { units: Number(BigInt(balance)) / 1e18, asset: "ETH", network: "Ethereum Mainnet", checkedAt, outgoing: Number(BigInt(outgoing)) };
  }

  const walletDialog = document.createElement("dialog");
  walletDialog.className = "wallet-picker";
  walletDialog.setAttribute("aria-labelledby", "wallet-picker-title");
  walletDialog.innerHTML = `<div class="wallet-picker-top"><div><h2 id="wallet-picker-title">Connect wallet</h2><p id="wallet-picker-note"></p></div>
    <button type="button" data-wallet-close aria-label="Close wallet picker"><i class="bi bi-x-lg" aria-hidden="true"></i></button></div>
    <div class="wallet-picker-options">${choices.map(({ id, name, chain, unsupported }) => `<button type="button" data-wallet-choice="${id}"${unsupported ? " disabled" : ""}>
      <img src="wallets/${id}.png" width="36" height="36" alt=""><span><strong>${name}</strong><small>${labels[chain]}</small></span>
      <span class="wallet-option-status"></span><i class="bi bi-chevron-right" aria-hidden="true"></i></button>`).join("")}</div>
    <div data-wc-slot></div>
    <p class="wallet-picker-feedback" role="status" aria-live="polite" hidden></p>`;
  document.body.append(walletDialog);

  let wcProject = "";
  let wcLoader = null;
  try { fetch("/api/config").then((response) => response.json()).then((data) => { wcProject = data.walletConnect || ""; renderExtras(); }).catch(() => {}); } catch { /* ignore */ }

  function renderExtras() {
    const slot = walletDialog.querySelector("[data-wc-slot]");
    if (!slot) return;
    const target = `${location.origin}${location.pathname.replace(/auth\.html$/, "crypto-platform.html")}${location.pathname.endsWith("auth.html") ? "?plan=starter" : location.search}`;
    const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    const links = mobile ? [
      ["metamask", "MetaMask", `https://metamask.app.link/dapp/${location.host}${new URL(target).pathname}${new URL(target).search}`],
      ["trust", "Trust", `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(target)}`],
      ["phantom", "Phantom", `https://phantom.app/ul/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(location.origin)}`]
    ] : [];
    slot.innerHTML = (wcProject ? `<button type="button" class="wallet-wc" data-wallet-choice="walletconnect"><i class="bi bi-qr-code" aria-hidden="true"></i><span><strong>WalletConnect</strong><small>Scan with a mobile wallet</small></span></button>` : "")
      + (links.length ? `<div class="wallet-deeplinks"><span>Open in</span>${links.map(([, label, href]) => `<a href="${href}">${label}</a>`).join("")}</div>` : "");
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

  function refreshButtons() {
    if (!walletDialog?.open) return;
    for (const entry of walletDialog.querySelectorAll("[data-wallet-choice]")) {
      const choice = choices.find(({ id }) => id === entry.dataset.walletChoice);
      if (!choice) continue;
      entry.querySelector(".wallet-option-status").textContent = choice.unsupported ? "Network unavailable" : findProvider(choice) ? "Detected" : "Install required";
    }
  }

  function open(onConnect, note = "Choose your browser wallet to share your public address.") {
    handler = onConnect;
    attempt++;
    walletDialog.querySelector("#wallet-picker-note").textContent = note;
    walletDialog.querySelector(".wallet-picker-feedback").hidden = true;
    walletDialog.removeAttribute("aria-busy");
    if (!walletDialog.open) walletDialog.showModal();
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    refreshButtons();
  }

  walletDialog.querySelector("[data-wallet-close]").addEventListener("click", () => walletDialog.close());
  walletDialog.addEventListener("close", () => { attempt++; });
  walletDialog.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-wallet-choice]");
    if (!button || walletDialog.hasAttribute("aria-busy")) return;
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
        if (request !== attempt || !walletDialog.open) return;
        remember({ id: "walletconnect" });
        walletDialog.close();
        handler({ id: "walletconnect", name: "WalletConnect", chain: result.chain, address: result.address, chainId: result.chainId, provider: result.provider });
      } catch (error) {
        if (request !== attempt || !walletDialog.open) return;
        feedback.textContent = error.message || "WalletConnect could not be completed.";
      } finally {
        if (request === attempt) walletDialog.removeAttribute("aria-busy");
      }
      return;
    }
    const choice = choices.find(({ id }) => id === button.dataset.walletChoice);
    const request = ++attempt;
    const feedback = walletDialog.querySelector(".wallet-picker-feedback");
    feedback.hidden = false;
    feedback.textContent = `Opening ${choice.name}…`;
    walletDialog.setAttribute("aria-busy", "true");
    try {
      const connection = await connect(choice);
      if (request !== attempt || !walletDialog.open) return;
      remember(choice);
      walletDialog.close();
      handler(connection);
    } catch (error) {
      if (request !== attempt || !walletDialog.open) return;
      feedback.textContent = error.code === 4001 ? "Connection declined. Choose a wallet to try again."
        : error.code === -32002 ? "Open your wallet to respond to the pending request."
        : !findProvider(choice) ? error.message : "Connection could not be completed. Unlock your wallet and try again.";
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
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    for (const choice of choices) {
      if (choice.unsupported) continue;
      const provider = findProvider(choice);
      if (!provider) continue;
      try {
        if (choice.chain === "evm") {
          let [address] = await provider.request({ method: "eth_accounts" });
          if (!address && request) [address] = await provider.request({ method: "eth_requestAccounts" });
          const chainId = await provider.request({ method: "eth_chainId" }).catch(() => null);
          const value = selection(choice, provider, address, chainId);
          if (value) return value;
        } else if (choice.chain === "tron") {
          const tw = provider.defaultAddress ? provider : provider.tronWeb;
          const address = tw?.defaultAddress?.base58;
          if (!address && request && typeof provider.request === "function") {
            await provider.request({ method: "tron_requestAccounts" }).catch(() => {});
          }
          const value = selection(choice, tw, address || tw?.defaultAddress?.base58, "mainnet");
          if (value) return value;
        } else {
          let key = provider.publicKey;
          if (!key) {
            try { const result = await provider.connect({ onlyIfTrusted: true }); key = result?.publicKey; }
            catch { if (request) { const result = await provider.connect(); key = result?.publicKey; } }
          }
          const value = selection(choice, provider, key?.toString(), "mainnet");
          if (value) return value;
        }
      } catch { /* try the next wallet */ }
    }
    if (request && wcProject) {
      try {
        await loadWalletConnect();
        const result = await window.OrbitWC.connect({ projectId: wcProject, name: "Orbit Finance", url: location.origin });
        return { id: "walletconnect", name: "WalletConnect", chain: result.chain, address: result.address, chainId: result.chainId, provider: result.provider };
      } catch { /* fall through */ }
    }
    return null;
  }

  window.OrbitWallet = { open, restore, watch, snapshot, auto, clear: () => remember(null) };
  window.OrbitMarkets = { markets, pairMarkup };
  window.dispatchEvent(new Event("eip6963:requestProvider"));
})();

