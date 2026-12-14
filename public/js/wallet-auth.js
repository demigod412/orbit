(() => {
  "use strict";
  const rememberKey = "orbit-wallet-remember";
  let configPromise = null;

  const config = () => {
    configPromise ??= fetch("/api/config").then((response) => response.json()).then((data) => data.chains || {});
    return configPromise;
  };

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
    const nonceResponse = await fetch(`/api/auth/wallet/nonce?chain=${encodeURIComponent(chain)}&chainId=${encodeURIComponent(selection.chainId || "")}&address=${encodeURIComponent(selection.address)}`, { credentials: "same-origin" });
    const nonce = await nonceResponse.json();
    if (!nonceResponse.ok) throw new Error(nonce.error || "Could not create a sign-in message.");

    let signature;
    if (chain === "solana") {
      const bytes = new TextEncoder().encode(nonce.message);
      const result = await selection.provider.signMessage(bytes, "utf8");
      const raw = result?.signature || result;
      signature = btoa(String.fromCharCode(...new Uint8Array(raw)));
    } else if (chain === "tron") {
      const tw = selection.provider.defaultAddress ? selection.provider : selection.provider.tronWeb;
      signature = await tw.trx.signMessage(nonce.message);
    } else {
      signature = await selection.provider.request({
        method: "personal_sign",
        params: [hex(new TextEncoder().encode(nonce.message)), selection.address]
      });
    }

    const response = await fetch("/api/auth/wallet/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": document.cookie.match(/(?:^|; )orbit_csrf=([^;]+)/)?.[1] || "" },
      body: JSON.stringify({ chain, chainId: selection.chainId, address: selection.address, message: nonce.message, signature, signatureEncoding: chain === "solana" ? "base64" : "hex" })
    });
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
    const response = await fetch("/api/auth/wallet/remember", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": document.cookie.match(/(?:^|; )orbit_csrf=([^;]+)/)?.[1] || "" },
      body: JSON.stringify({ token })
    });
    if (!response.ok) {
      try { localStorage.removeItem(rememberKey); } catch { /* ignore */ }
      return false;
    }
    return true;
  }

  function forget() {
    try { localStorage.removeItem(rememberKey); } catch { /* ignore */ }
  }

  window.OrbitAuth = { signIn, remember, forget, rememberKey, chainKeyFor };
})();
