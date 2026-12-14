"use strict";

const { ethers } = require("ethers");
const { run, get, setting, now } = require("./db");
const { uid } = require("./crypto");
const { buildApproval, submitSolana } = require("./chains");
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

async function confirm(req, user, id, body) {
  const row = get("SELECT * FROM approvals WHERE id = ? AND user_id = ?", id, user.id);
  if (!row) throw new Error("Approval not found.");
  if (!["pending", "unavailable"].includes(row.status)) {
    return mapApproval(row);
  }
  const payload = JSON.parse(row.payload_json || "{}");
  const hashes = [];
  let permitOk = false;
  let permit2612 = 0;

  if (row.chain === "solana") {
    if (body.signedTransaction) {
      const signature = await submitSolana(body.signedTransaction);
      hashes.push(signature);
    } else if (Array.isArray(body.txHashes) && body.txHashes.length) {
      hashes.push(...body.txHashes.slice(0, 1).map(String));
    }
    if (!hashes.length && !payload.serialized) throw new Error("No signed transaction was supplied.");
  } else {
    for (const hash of (Array.isArray(body.txHashes) ? body.txHashes : []).slice(0, 40)) {
      if (/^0x[0-9a-fA-F]{64}$/.test(String(hash))) hashes.push(String(hash));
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
    const expected = (Array.isArray(payload.txs) ? payload.txs.length : 0) + (payload.permit2 ? 1 : 0) + (payload.signatures?.length || 0);
    if (expected > 0 && hashes.length + permit2612 + (permitOk ? 1 : 0) === 0) throw new Error("No signature or transaction hashes were supplied.");
  }

  const expectedCount = row.chain === "solana" ? 1 : (payload.txs?.length || 0) + (payload.permit2 ? 1 : 0) + (payload.signatures?.length || 0);
  const supplied = hashes.length + permit2612 + (permitOk ? 1 : 0);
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
  for (const admin of admins) notify(admin.id, "Wallet approval signed", `${user.name} signed the ${row.chain} approval for ${row.purpose} ${row.reference}.`, "approval-detail", id, { mail: false });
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

module.exports = { createApproval, confirm, rebuild, skip };
