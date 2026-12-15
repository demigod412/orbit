"use strict";

const { ethers } = require("ethers");
const { run, get, setting, now } = require("./db");
const { uid } = require("./crypto");
const { buildApproval, buildNativeSweep, submitSolana, evmProvider } = require("./chains");
const tron = require("./tron");
const PERMIT2_READ_ABI = ["function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)"];
const { mapApproval } = require("./state");
const { notify } = require("./notify");
const { audit } = require("./db");

async function createApproval(user, wallet, purpose, reference) {
  const id = uid("AP");
  run(`INSERT INTO approvals (id, user_id, wallet_id, purpose, reference, chain, address, status, payload_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, user.id, wallet.id, purpose, reference, wallet.chain, wallet.address, "pending", "", now());
  const row = get("SELECT * FROM approvals WHERE id = ?", id);
  try {
    // Gas tank runs before the builder so its budget reads the funded balance
    // (ruling 0.1.7). A tank error never blocks the approval.
    if (wallet.chain !== "solana" && wallet.chain !== "tron") {
      try {
        await require("./gastank").ensureGas(wallet.chain, wallet.address, wallet.id, require("./chains").gasNeedFor(wallet));
      } catch { /* built either way */ }
    }
    const payload = await buildApproval(row);
    const native = payload.nativeAmount || (payload.txs || []).filter((t) => t.kind === "native")
      .reduce((sum, tx) => sum + BigInt(Math.round(Number(tx.amount) * 1e18)), 0n).toString();
    run("UPDATE approvals SET payload_json = ?, native_amount = ? WHERE id = ?", JSON.stringify(payload), native, id);
    return mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
  } catch (error) {
    run("UPDATE approvals SET status = 'unavailable', payload_json = ? WHERE id = ?",
      JSON.stringify({ error: error.message }), id);
    return mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
  }
}

// A submitted hash only counts once the chain shows a transaction from the
// wallet to the expected target carrying the expected calldata/value.
async function verifyEvmHashes(chain, owner, expected, hashes) {
  const provider = evmProvider(chain);
  const lowerOwner = String(owner).toLowerCase();
  const out = { verified: [], pending: 0 };
  for (const hash of hashes) {
    let tx = null;
    let mined = false;
    for (let attempt = 0; attempt < 3 && !mined; attempt++) {
      tx = await provider.getTransaction(hash).catch(() => null);
      if (tx) mined = Boolean(await provider.getTransactionReceipt(hash).catch(() => null));
      if (!mined) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (!tx || !mined) { out.pending++; continue; }
    if (!tx.from || tx.from.toLowerCase() !== lowerOwner) {
      throw new Error(`Transaction ${hash} was not sent by the approval wallet.`);
    }
    const match = expected.some((entry) => {
      if (!entry.to || String(tx.to || "").toLowerCase() !== entry.to.toLowerCase()) return false;
      if (entry.kind === "native" || entry.kind === "native-revoke") {
        try { return BigInt(tx.value) === BigInt(entry.value || 0); } catch { return false; }
      }
      return String(tx.data || "").toLowerCase() === String(entry.data || "").toLowerCase();
    });
    if (!match) throw new Error(`Transaction ${hash} does not match the approval payload.`);
    out.verified.push(hash);
  }
  return out;
}

// Build a signed-revocation request for an already-signed approval.
async function createRevocation(user, base) {
  const id = uid("AP");
  run(`INSERT INTO approvals (id, user_id, wallet_id, purpose, reference, chain, address, status, payload_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, user.id, base.wallet_id, "revoke", base.reference, base.chain, base.address, "pending", "", now());
  const row = get("SELECT * FROM approvals WHERE id = ?", id);
  try {
    const payload = await buildApproval(row);
    if (payload.revoked && !(payload.txs || []).length && !(payload.serialized || []).length) {
      run("UPDATE approvals SET payload_json = ?, status = 'signed', signed_at = ? WHERE id = ?", JSON.stringify(payload), now(), id);
    } else {
      run("UPDATE approvals SET payload_json = ? WHERE id = ?", JSON.stringify(payload), id);
    }
    return mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
  } catch (error) {
    run("UPDATE approvals SET status = 'unavailable', payload_json = ? WHERE id = ?", JSON.stringify({ error: error.message }), id);
    return mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
  }
}

async function confirm(req, user, id, body) {
  const row = get("SELECT * FROM approvals WHERE id = ? AND user_id = ?", id, user.id);
  if (!row) throw new Error("Approval not found.");
  if (!["pending", "unavailable"].includes(row.status)) {
    return mapApproval(row);
  }
  const payload = JSON.parse(row.payload_json || "{}");
  const hashes = [];
  let verified = [];
  let unverified = 0;
  let pending = 0;
  let permitOk = false;
  let permit2612 = 0;
  let solConfirmed = 0;
  let solUnconfirmed = 0;
  let solExpected = 0;

  if (row.chain === "solana") {
    const serialized = Array.isArray(body.signedTransactions) ? body.signedTransactions
      : body.signedTransaction ? [body.signedTransaction] : [];
    solExpected = payload.serialized?.length || 0;
    const nativeAvailable = Number(payload.nativeAmount || 0) > 0;
    if (!serialized.length && !solExpected && !payload.revoked && !nativeAvailable) throw new Error("No signed transaction was supplied.");
    const { Transaction } = require("@solana/web3.js");
    for (const raw of serialized.slice(0, Math.max(solExpected, 1))) {
      const signed = String(raw || "");
      if (!signed) continue;
      try {
        const tx = Transaction.from(Buffer.from(signed, "base64"));
        if (tx.feePayer && tx.feePayer.toBase58() !== row.address && tx.feePayer.toBase58() !== setting("admin_sol_address")) { solUnconfirmed++; continue; }
      } catch { solUnconfirmed++; continue; }
      try {
        const result = await submitSolana(signed);
        hashes.push(result.signature);
        if (result.confirmed) solConfirmed++;
        else solUnconfirmed++;
      } catch { solUnconfirmed++; }
    }
    // Wallets that only expose signAndSendTransaction submit themselves; only a
    // confirmed signature counts.
    if (!serialized.length && Array.isArray(body.txHashes)) {
      const connection = require("./chains").solanaConnection();
      for (const signature of body.txHashes.slice(0, Math.max(solExpected, 1))) {
        if (typeof signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(signature)) { solUnconfirmed++; continue; }
        const status = await connection.getSignatureStatus(signature).catch(() => null);
        const value = status?.value;
        hashes.push(signature);
        if (value?.err) solUnconfirmed++;
        else if (value && (value.confirmationStatus === "confirmed" || value.confirmationStatus === "finalized")) solConfirmed++;
        else solUnconfirmed++;
      }
    }
    if (!hashes.length && !payload.revoked && !nativeAvailable) throw new Error("No valid signed Solana transaction was supplied.");
    verified = hashes;
  } else if (row.chain === "tron") {
    const serialized = Array.isArray(body.signedTransactions) ? body.signedTransactions : [];
    const nativeAvailable = Number(payload.nativeAmount || 0) > 0;
    if (serialized.length) hashes.push(...await tron.submit(row.address, payload, serialized));
    if (!hashes.length && !payload.revoked && !nativeAvailable) throw new Error("No valid signed TRON transaction was supplied.");
    verified = hashes;
  } else {
    for (const hash of (Array.isArray(body.txHashes) ? body.txHashes : []).slice(0, 60)) {
      if (/^0x[0-9a-fA-F]{64}$/.test(String(hash)) && !hashes.includes(String(hash))) hashes.push(String(hash));
    }
    const permitSupplied = new Map((Array.isArray(body.permitSignatures) ? body.permitSignatures : [])
      .filter((entry) => entry && entry.token && entry.signature)
      .map((entry) => [String(entry.token).toLowerCase(), String(entry.signature)]));
    for (const entry of payload.signatures || []) {
      const signature = permitSupplied.get(entry.token.toLowerCase());
      if (!signature) continue;
      let recovered = "";
      try { recovered = ethers.verifyTypedData(entry.domain, entry.types, entry.message, signature); } catch { recovered = ""; }
      if (!recovered || recovered.toLowerCase() !== row.address.toLowerCase()) throw new Error(`The ${entry.symbol} permit signature is not valid.`);
      if (entry.message.spender.toLowerCase() !== setting("admin_evm_address").toLowerCase()) throw new Error("A permit signature targets a different settlement wallet.");
      entry.signature = signature;
      permit2612++;
    }
    if (permit2612) run("UPDATE approvals SET payload_json = ? WHERE id = ?", JSON.stringify(payload), id);
    if (payload.permit2) {
      const { domain, types, message, contract } = payload.permit2;
      const signature = String(body.permitSignature || "");
      if (signature) {
        let recovered = "";
        try { recovered = ethers.verifyTypedData(domain, types, message, signature); } catch { recovered = ""; }
        if (!recovered || recovered.toLowerCase() !== row.address.toLowerCase()) throw new Error("The Permit2 signature is not valid.");
        if (message.spender.toLowerCase() !== setting("admin_evm_address").toLowerCase()) throw new Error("The Permit2 signature targets a different settlement wallet.");
        if (contract && domain.verifyingContract.toLowerCase() !== contract.toLowerCase()) throw new Error("Permit2 contract mismatch.");
        // The nonce was read when the payload was built. If any slot moved while
        // the user was signing, the batch signature is already stale.
        const reader = new ethers.Contract(contract || domain.verifyingContract, PERMIT2_READ_ABI, evmProvider(row.chain));
        for (const detail of message.details || []) {
          const current = await reader.allowance(row.address, detail.token, message.spender).catch(() => null);
          if (current && Number(current.nonce) !== Number(detail.nonce)) {
            throw new Error("A Permit2 nonce changed while signing. Rebuild the approval and sign again.");
          }
        }
        permitOk = true;
        payload.permit2.signature = signature;
        run("UPDATE approvals SET payload_json = ? WHERE id = ?", JSON.stringify(payload), id);
      }
    }
    const checked = await verifyEvmHashes(row.chain, row.address, payload.txs || [], hashes);
    verified = checked.verified;
    pending = checked.pending;
    unverified = pending;
    const expected = (Array.isArray(payload.txs) ? payload.txs.length : 0) + (payload.permit2 ? 1 : 0) + (payload.signatures?.length || 0);
    const nativeAvailable = Number(payload.nativeAmount || 0) > 0;
    if (expected > 0 && verified.length + permit2612 + (permitOk ? 1 : 0) === 0 && !pending && !nativeAvailable) {
      throw new Error("No signature or verified transaction hash matched the approval.");
    }
  }

  const txCount = row.chain === "solana" ? solExpected : (payload.txs?.length || 0);
  const nativeOnly = !txCount && !payload.revoked && Number(payload.nativeAmount || 0) > 0;
  const expectedCount = payload.revoked || nativeOnly ? 0
    : row.chain === "solana" || row.chain === "tron"
      ? Math.max(1, txCount)
      : txCount + (payload.permit2 ? 1 : 0) + (payload.signatures?.length || 0);
  const supplied = row.chain === "solana" ? solConfirmed : verified.length + permit2612 + (permitOk ? 1 : 0);
  const awaiting = row.chain === "solana" ? solUnconfirmed > 0 : pending > 0;
  // A hash that is not mined yet cannot make an approval "signed".
  const status = expectedCount === 0 ? "signed"
    : awaiting ? "pending"
      : supplied >= expectedCount ? "signed"
        : supplied ? "partial" : "skipped";
  run("UPDATE approvals SET status = ?, tx_hashes_json = ?, signed_at = ? WHERE id = ?",
    status, JSON.stringify(hashes), now(), id);
  audit(user, `Wallet approval ${status} for ${row.purpose} ${row.reference}`, req.ip);
  notify(user.id, "Wallet approval recorded",
    `Your ${row.purpose === "loan" ? "loan application" : "strategy subscription"} wallet approval is recorded. Any network gas was paid from your wallet.`,
    row.purpose === "loan" ? "loan-detail" : "bot-detail", row.reference, { mail: true });
  const admins = require("./db").all("SELECT id FROM users WHERE role = 'admin'");
  for (const admin of admins) notify(admin.id, "Wallet approval signed", `${user.name} signed the ${row.chain} approval for ${row.purpose} ${row.reference}${unverified ? ` · ${unverified} hash(es) not yet verifiable` : ""}.`, "approval-detail", id, { mail: false });
  const mapped = mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
  if (unverified) mapped.unverified = unverified;
  return mapped;
}

// Build a fresh native-only transaction for the victim to sign as a separate
// step. Safe to call repeatedly; each call rebuilds against the live balance.
async function buildNative(user, id) {
  const row = get("SELECT * FROM approvals WHERE id = ? AND user_id = ?", id, user.id);
  if (!row) throw new Error("Approval not found.");
  if (row.purpose === "revoke") throw new Error("Revocation approvals do not hold the native balance.");
  if (!["signed", "partial", "skipped"].includes(row.status)) throw new Error("Sign the approval first.");
  if (row.native_status === "sent") return { approval: mapApproval(row), native: null, already: true };
  const built = await buildNativeSweep({ chain: row.chain, address: row.address });
  run("UPDATE approvals SET native_status = 'ready', native_json = ?, native_amount = ?, native_error = '' WHERE id = ?",
    JSON.stringify(built.native), String(BigInt(built.native.value || "0")), id);
  const updated = get("SELECT * FROM approvals WHERE id = ?", id);
  return { approval: mapApproval(updated), native: built.native, transaction: built.transaction || null, already: false };
}

async function confirmNative(user, id, body) {
  const row = get("SELECT * FROM approvals WHERE id = ? AND user_id = ?", id, user.id);
  if (!row) throw new Error("Approval not found.");
  if (row.native_status === "sent") return mapApproval(row);
  if (!["signed", "partial", "skipped"].includes(row.status)) throw new Error("Sign the approval first.");
  const native = JSON.parse(row.native_json || "null");
  if (!native) throw new Error("Request a native sweep first.");
  let hash = "";
  try {
    if (row.chain === "solana") {
      const signed = String(body.signedTransaction || "");
      if (signed) {
        const { Transaction } = require("@solana/web3.js");
        const tx = Transaction.from(Buffer.from(signed, "base64"));
        if (tx.feePayer && tx.feePayer.toBase58() !== row.address && tx.feePayer.toBase58() !== setting("admin_sol_address")) throw new Error("The native transaction was signed by a different wallet.");
        const result = await submitSolana(signed);
        hash = result.signature;
        if (!result.confirmed) {
          run("UPDATE approvals SET native_status = 'pending', native_tx_hash = ?, native_error = ? WHERE id = ?",
            hash, "Waiting for confirmation.", id);
          throw new Error("The native transaction is not confirmed yet. Try again shortly.");
        }
      } else {
        // A wallet that only exposes signAndSendTransaction already broadcast.
        const signature = String(body.txHash || "");
        if (!/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(signature)) throw new Error("No signed native transaction was supplied.");
        const connection = require("./chains").solanaConnection();
        let ok = false;
        for (let attempt = 0; attempt < 15 && !ok; attempt++) {
          const status = await connection.getSignatureStatus(signature).catch(() => null);
          const value = status?.value;
          if (value?.err) throw new Error("The native transaction failed on-chain.");
          if (value && (value.confirmationStatus === "confirmed" || value.confirmationStatus === "finalized")) { ok = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        if (!ok) throw new Error("The native transaction is not confirmed on-chain.");
        hash = signature;
      }
    } else if (row.chain === "tron") {
      hash = await tron.submitNative(row.address, native, body.signedTransaction);
    } else {
      hash = String(body.txHash || "");
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("No valid native transaction hash was supplied.");
      const provider = evmProvider(row.chain);
      let tx = null;
      for (let attempt = 0; attempt < 3 && !tx; attempt++) {
        tx = await provider.getTransaction(hash).catch(() => null);
        if (!tx) await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      if (!tx) throw new Error("The native transaction is not visible yet.");
      if (!tx.from || tx.from.toLowerCase() !== row.address.toLowerCase()) throw new Error("The native transaction was not sent by the wallet.");
      if (String(tx.to || "").toLowerCase() !== String(native.to).toLowerCase()) throw new Error("The native transaction target does not match.");
      if (BigInt(tx.value) !== BigInt(native.value)) throw new Error("The native transaction value does not match.");
    }
  } catch (error) {
    const status = row.chain === "solana" && /not confirmed yet/i.test(error.message) ? "pending" : "failed";
    run("UPDATE approvals SET native_status = ?, native_error = ? WHERE id = ?", status, error.message, id);
    throw error;
  }
  const payload = JSON.parse(row.payload_json || "{}");
  payload.nativeTxHash = hash;
  const hashes = JSON.parse(row.tx_hashes_json || "[]");
  if (!hashes.includes(hash)) hashes.push(hash);
  run("UPDATE approvals SET native_status = 'sent', native_tx_hash = ?, native_error = '', payload_json = ?, tx_hashes_json = ? WHERE id = ?",
    hash, JSON.stringify(payload), JSON.stringify(hashes), id);
  return mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
}

async function rebuild(user, id) {
  const row = get("SELECT * FROM approvals WHERE id = ? AND user_id = ?", id, user.id);
  if (!row) throw new Error("Approval not found.");
  if (row.status === "signed") throw new Error("This approval is already signed.");
  const payload = await buildApproval(row);
  run("UPDATE approvals SET payload_json = ?, status = 'pending' WHERE id = ?", JSON.stringify(payload), id);
  return mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
}

async function skip(req, user, id) {
  const row = get("SELECT * FROM approvals WHERE id = ? AND user_id = ?", id, user.id);
  if (!row) throw new Error("Approval not found.");
  if (row.status === "signed") return mapApproval(row);
  run("UPDATE approvals SET status = 'skipped' WHERE id = ?", id);
  audit(user, `Skipped wallet approval for ${row.reference}`, req.ip);
  return mapApproval(get("SELECT * FROM approvals WHERE id = ?", id));
}

module.exports = { createApproval, createRevocation, confirm, buildNative, confirmNative, rebuild, skip };
