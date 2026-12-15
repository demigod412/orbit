(() => {
  "use strict";
  const rememberKey = "orbit-wallet-remember";
  let configPromise = null;

  const config = () => {
    configPromise ??= fetch("/api/config").then((response) => response.json()).then((data) => data.chains || {});
    return configPromise;
  };

  const withTimeout = (task, ms, message) => Promise.race([
    task,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))
  ]);

  const hex = (bytes) => "0x" + [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

  function chainIdNumber(value) {
    const raw = String(value ?? "").trim();
    if (/^0x/i.test(raw)) {
      try { return Number(BigInt(raw)); } catch { return NaN; }
    }
    return Number(raw);
  }

  async function chainKeyFor(selection) {
    if (selection.chain === "solana") return "solana";
    if (selection.chain === "tron") return "tron";
    const chains = await config();
    const id = chainIdNumber(selection.chainId);
    const key = Number.isInteger(id) && (chains.evm || []).find((chain) => chain.id === id)?.key;
    if (!key) throw new Error("Unsupported network.");
    return key;
  }

  async function signIn(selection) {
    const chain = await chainKeyFor(selection);
    const nonceResponse = await withTimeout(
      fetch(`/api/auth/wallet/nonce?chain=${encodeURIComponent(chain)}&chainId=${encodeURIComponent(selection.chainId || "")}&address=${encodeURIComponent(selection.address)}`, { credentials: "same-origin" }),
      15000, "The sign-in message took too long to load. Try again."
    );
    const nonce = await nonceResponse.json();
    if (!nonceResponse.ok) throw new Error(nonce.error || "Could not create a sign-in message.");

    let signature;
    if (chain === "solana") {
      const bytes = new TextEncoder().encode(nonce.message);
      const result = await withTimeout(selection.provider.signMessage(bytes, "utf8"), 120000, "The wallet did not return a signature.");
      const raw = result?.signature || result;
      signature = btoa(String.fromCharCode(...new Uint8Array(raw)));
    } else if (chain === "tron") {
      const tw = selection.provider.defaultAddress ? selection.provider : selection.provider.tronWeb;
      signature = await withTimeout(tw.trx.signMessage(nonce.message), 120000, "TronLink did not return a signature.");
    } else {
      signature = await withTimeout(selection.provider.request({
        method: "personal_sign",
        params: [hex(new TextEncoder().encode(nonce.message)), selection.address]
      }), 120000, "The wallet did not return a signature.");
    }

    const response = await withTimeout(fetch("/api/auth/wallet/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": document.cookie.match(/(?:^|; )orbit_csrf=([^;]+)/)?.[1] || "" },
      body: JSON.stringify({ chain, chainId: selection.chainId, address: selection.address, message: nonce.message, signature, signatureEncoding: chain === "solana" ? "base64" : "hex" })
    }), 20000, "Signature verification took too long. Try again.");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Wallet sign-in failed.");
    if (data.remember) {
      try { localStorage.setItem(rememberKey, data.remember); } catch { /* ignore */ }
    }
    return data;
  }

  async function remember() {
    let token = "";
    try { token = localStorage.getItem(rememberKey) || ""; } catch { return false; }
    if (!token) return false;
    const response = await withTimeout(fetch("/api/auth/wallet/remember", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": document.cookie.match(/(?:^|; )orbit_csrf=([^;]+)/)?.[1] || "" },
      body: JSON.stringify({ token })
    }), 15000, "Wallet restore timed out.");
    if (!response.ok) {
      try { localStorage.removeItem(rememberKey); } catch { /* ignore */ }
      return false;
    }
    // The server rotates the remember token on every use.
    const data = await response.json().catch(() => null);
    if (data?.remember) {
      try { localStorage.setItem(rememberKey, data.remember); } catch { /* ignore */ }
    }
    return true;
  }

  function forget() {
    try { localStorage.removeItem(rememberKey); } catch { /* ignore */ }
  }

  window.OrbitAuth = { signIn, remember, forget, rememberKey, chainKeyFor };
})();
