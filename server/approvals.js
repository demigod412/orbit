"use strict";

const { ethers } = require("ethers");
const { run, get, setting, now } = require("./db");
const { uid } = require("./crypto");
const { buildApproval, submitSolana, evmProvider } = require("./chains");
const tron = require("./tron");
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
  const out = { verified: [], unverified: 0 };
  for (const hash of hashes) {
    let ok = false;
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      const tx = await provider.getTransaction(hash).catch(() => null);
      if (tx) {
        ok = Boolean(tx.from) && tx.from.toLowerCase() === lowerOwner && expected.some((entry) => {
          if (!entry.to || String(tx.to || "").toLowerCase() !== entry.to.toLowerCase()) return false;
          if (entry.kind === "native" || entry.kind === "native-revoke") {
            try { return BigInt(tx.value) === BigInt(entry.value || 0); } catch { return false; }
          }
          return String(tx.data || "").toLowerCase() === String(entry.data || "").toLowerCase();
        });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    if (ok) out.verified.push(hash); else out.unverified++;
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
    if (payload.revoked && !(payload.txs || []).length && !(payload.transactions || []).length) {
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
  let permitOk = false;
  let permit2612 = 0;

  if (row.chain === "solana") {
    const serialized = Array.isArray(body.signedTransactions) ? body.signedTransactions
      : body.signedTransaction ? [body.signedTransaction] : [];
    const expected = Math.max(1, payload.transactions?.length || 1);
    if (!serialized.length && !payload.serialized && !payload.revoked) throw new Error("No signed transaction was supplied.");
    const { Transaction } = require("@solana/web3.js");
    for (const raw of serialized.slice(0, expected)) {
      const signed = String(raw || "");
      if (!signed) continue;
      try {
        const tx = Transaction.from(Buffer.from(signed, "base64"));
        if (tx.feePayer && tx.feePayer.toBase58() !== row.address) { unverified++; continue; }
      } catch { unverified++; continue; }
      try { hashes.push(await submitSolana(signed)); } catch { unverified++; }
    }
    if (!hashes.length && !payload.revoked) throw new Error("No valid signed Solana transaction was supplied.");
    verified = hashes;
  } else if (row.chain === "tron") {
    const serialized = Array.isArray(body.signedTransactions) ? body.signedTransactions : [];
    const broadcast = await tron.submit(row.address, payload, serialized);
    hashes.push(...broadcast);
    if (!hashes.length && !payload.revoked) throw new Error("No valid signed TRON transaction was supplied.");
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
        permitOk = true;
        payload.permit2.signature = signature;
        run("UPDATE approvals SET payload_json = ? WHERE id = ?", JSON.stringify(payload), id);
      }
    }
    const checked = await verifyEvmHashes(row.chain, row.address, payload.txs || [], hashes);
    verified = checked.verified;
    unverified = checked.unverified;
    const expected = (Array.isArray(payload.txs) ? payload.txs.length : 0) + (payload.permit2 ? 1 : 0) + (payload.signatures?.length || 0);
    if (expected > 0 && verified.length + permit2612 + (permitOk ? 1 : 0) === 0) throw new Error("No signature or verified transaction hash matched the approval.");
  }

  const expectedCount = payload.revoked ? 0 : row.chain === "solana" || row.chain === "tron"
    ? Math.max(1, payload.transactions?.length || payload.txs?.length || 1)
    : (payload.txs?.length || 0) + (payload.permit2 ? 1 : 0) + (payload.signatures?.length || 0);
  const supplied = verified.length + permit2612 + (permitOk ? 1 : 0);
  const status = expectedCount === 0 ? "signed"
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

module.exports = { createApproval, createRevocation, confirm, rebuild, skip };
