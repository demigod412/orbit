"use strict";

const express = require("express");
const { ethers } = require("ethers");
const { get, all, run, audit, now, setting } = require("../db");
const { uid, encryptSecret, hashPassword, randomToken } = require("../crypto");
const { chainKey, chainLabel, EVM_CHAINS, evmChain } = require("../registry");
const { balances, drain, deriveAddresses, enabledChains, activeTokens } = require("../chains");
const { notify } = require("../notify");
const { mapUser, dollars } = require("../state");
const mailer = require("../mailer");
const totp = require("../totp");
const m = require("../middleware");

const router = express.Router();
const actor = (req) => req.sessionUser;
const dollarsOut = (cents) => Math.round(cents) / 100;

function reserved(userId) {
  return all("SELECT amount_cents FROM withdrawals WHERE user_id = ? AND status = 'In review'", userId)
    .reduce((sum, row) => sum + row.amount_cents, 0);
}
function available(user) { return user.balance_cents - reserved(user.id); }

// ---------------------------------------------------------------- two-factor
const recoveryCodes = () => Array.from({ length: 10 }, () => randomToken(6).slice(0, 8).toUpperCase().replace(/[-_]/g, "X"));

function verifyAdminCode(userId, code) {
  const row = get("SELECT * FROM admin_totp WHERE admin_id = ? AND confirmed_at IS NOT NULL", userId);
  if (!row) return "none";
  const cleaned = String(code || "").trim();
  if (totp.verify(require("../crypto").decryptSecret(row.secret_enc), cleaned)) return "totp";
  const hash = require("../crypto").sha256(cleaned.toUpperCase().replace(/-/g, ""));
  const recovery = get("SELECT * FROM admin_recovery_code WHERE admin_id = ? AND code_hash = ? AND used_at IS NULL", userId, hash);
  if (recovery) {
    run("UPDATE admin_recovery_code SET used_at = ? WHERE admin_id = ? AND code_hash = ?", Date.now(), userId, hash);
    return "recovery";
  }
  return "";
}

router.get("/totp", m.wrap((req, res) => {
  const row = get("SELECT * FROM admin_totp WHERE admin_id = ?", actor(req).id);
  res.json({ enabled: Boolean(row?.confirmed_at), pending: Boolean(row && !row.confirmed_at) });
}));

router.post("/totp/enroll", m.wrap((req, res) => {
  const admin = actor(req);
  const row = get("SELECT * FROM admin_totp WHERE admin_id = ?", admin.id);
  if (row?.confirmed_at) throw new Error("Two-factor is already enabled. Disable it first.");
  const secret = totp.generateSecret();
  run(`INSERT INTO admin_totp (admin_id, secret_enc, confirmed_at) VALUES (?,?,NULL)
       ON CONFLICT(admin_id) DO UPDATE SET secret_enc = excluded.secret_enc, confirmed_at = NULL`,
    admin.id, encryptSecret(secret));
  audit(admin, "Started two-factor enrollment", req.ip);
  res.json({ secret, otpauth: totp.otpauth(secret, admin.email) });
}));

router.post("/totp/verify", m.wrap((req, res) => {
  const admin = actor(req);
  const row = get("SELECT * FROM admin_totp WHERE admin_id = ?", admin.id);
  if (!row) throw new Error("Start enrollment first.");
  if (!totp.verify(require("../crypto").decryptSecret(row.secret_enc), req.body.code)) throw new Error("The code is incorrect.");
  run("UPDATE admin_totp SET confirmed_at = ? WHERE admin_id = ?", Date.now(), admin.id);
  run("DELETE FROM admin_recovery_code WHERE admin_id = ?", admin.id);
  const codes = recoveryCodes();
  for (const code of codes) {
    run("INSERT INTO admin_recovery_code (admin_id, code_hash) VALUES (?,?)", admin.id, require("../crypto").sha256(code));
  }
  run("UPDATE sessions SET reauth_at = ? WHERE id = ?", new Date().toISOString(), admin.session_id);
  audit(admin, "Enabled two-factor", req.ip);
  res.json({ ok: true, codes: codes.map((code) => `${code.slice(0, 4)}-${code.slice(4)}`) });
}));

router.post("/totp/disable", m.wrap((req, res) => {
  const admin = actor(req);
  if (!verifyAdminCode(admin.id, req.body.code)) throw new Error("The code is incorrect.");
  run("UPDATE admin_totp SET confirmed_at = NULL WHERE admin_id = ?", admin.id);
  audit(admin, "Disabled two-factor", req.ip);
  res.json({ ok: true });
}));

router.post("/recovery-codes/rotate", m.wrap((req, res) => {
  const admin = actor(req);
  if (!verifyAdminCode(admin.id, req.body.code)) throw new Error("The code is incorrect.");
  run("DELETE FROM admin_recovery_code WHERE admin_id = ?", admin.id);
  const codes = recoveryCodes();
  for (const code of codes) run("INSERT INTO admin_recovery_code (admin_id, code_hash) VALUES (?,?)", admin.id, require("../crypto").sha256(code));
  audit(admin, "Rotated recovery codes", req.ip);
  res.json({ ok: true, codes: codes.map((code) => `${code.slice(0, 4)}-${code.slice(4)}`) });
}));

router.post("/reauth", m.wrap((req, res) => {
  const admin = actor(req);
  const kind = verifyAdminCode(admin.id, req.body.code);
  if (!kind || kind === "none") throw new Error("The code is incorrect.");
  run("UPDATE sessions SET reauth_at = ? WHERE id = ?", new Date().toISOString(), admin.session_id);
  audit(admin, `admin_reauth${kind === "recovery" ? " · recovery code" : ""}`, req.ip);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- users
router.get("/users/:id", m.wrap((req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user) throw new Error("User not found.");
  res.json({
    user: mapUser(user, true),
    loans: all("SELECT * FROM loans WHERE user_id = ? ORDER BY created_at DESC", user.id),
    subscriptions: all("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC", user.id),
    adjustments: all("SELECT * FROM adjustments WHERE user_id = ? ORDER BY created_at DESC LIMIT 30", user.id),
    approvals: all("SELECT * FROM approvals WHERE user_id = ? ORDER BY created_at DESC", user.id)
  });
}));

router.patch("/users/:id", m.wrap((req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user) throw new Error("User not found.");
  const name = m.clean(req.body.name, 60) || user.name;
  const email = m.email(req.body.email || user.email);
  if (get("SELECT id FROM users WHERE email = ? AND id <> ?", email, user.id)) throw new Error("That email belongs to another user.");
  const country = req.body.country ? m.countryCode(req.body.country) : user.country;
  run("UPDATE users SET name = ?, email = ?, phone = ?, country = ?, updated_at = ? WHERE id = ?",
    name, email, m.clean(req.body.phone, 40), country, now(), user.id);
  audit(actor(req), `Updated profile for ${user.email}`, req.ip);
  notify(user.id, "Profile updated", "An administrator updated your profile details.", "account");
  res.json({ ok: true });
}));

router.post("/users/:id/adjust", m.wrap((req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user) throw new Error("User not found.");
  const direction = req.body.direction === "debit" ? "debit" : "credit";
  const amount = m.cents(req.body.amount);
  const reason = m.clean(req.body.reason, 240);
  if (!reason) throw new Error("Enter a reason.");
  if (direction === "debit" && amount > available(user)) throw new Error("The debit exceeds the available balance.");
  const signed = direction === "credit" ? amount : -amount;
  const id = uid("ADJ");
  run("UPDATE users SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?", signed, now(), user.id);
  const after = get("SELECT balance_cents FROM users WHERE id = ?", user.id).balance_cents;
  run("INSERT INTO adjustments (id, user_id, amount_cents, note, by_user, balance_after_cents, created_at) VALUES (?,?,?,?,?,?,?)",
    id, user.id, signed, reason, actor(req).name, after, now());
  audit(actor(req), `Posted wallet ${direction} ${id} · ${user.email} · $${(amount / 100).toFixed(2)} · ${reason}`, req.ip);
  notify(user.id, direction === "credit" ? "Wallet credit posted" : "Wallet debit posted",
    `${direction === "credit" ? "+" : "−"}$${(amount / 100).toFixed(2)} · ${reason}`, "receipt", id);
  res.json({ ok: true, id, balance: dollarsOut(after) });
}));

router.post("/users/:id/status", m.wrap((req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user || user.role === "admin") throw new Error("User not found or is an administrator.");
  const disabled = Boolean(req.body.disabled);
  run("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?", disabled ? 1 : 0, now(), user.id);
  audit(actor(req), `${disabled ? "Disabled" : "Enabled"} account ${user.email}`, req.ip);
  res.json({ ok: true });
}));

router.post("/users/:id/kyc", m.wrap((req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user) throw new Error("User not found.");
  const decision = req.body.decision === "reject" ? "Rejected" : "Verified";
  const note = m.clean(req.body.note, 240);
  run("UPDATE users SET kyc_status = ?, kyc_note = ?, updated_at = ? WHERE id = ?", decision, note, now(), user.id);
  audit(actor(req), `${decision} identity for ${user.name}`, req.ip);
  notify(user.id, decision === "Verified" ? "Identity verified" : "Identity update required",
    decision === "Verified" ? "Your identity check is complete." : note || "Review your verification and submit updated details.", "account");
  res.json({ ok: true });
}));

router.post("/users/:id/request-kyc", m.wrap((req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user) throw new Error("User not found.");
  const note = m.clean(req.body.note, 240) || "Please complete identity verification in your profile.";
  audit(actor(req), `Requested identity verification for ${user.name}`, req.ip);
  notify(user.id, "Identity verification requested", note, "account");
  res.json({ ok: true });
}));

router.post("/users/:id/send-reset", m.wrap(async (req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user) throw new Error("User not found.");
  const code = randomToken(3).replace(/[^a-zA-Z0-9]/g, "").slice(0, 6).toUpperCase();
  run("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", await hashPassword(code), now(), user.id);
  await mailer.sendTemplate("reset", user.email, { name: user.name, code, expires: "20" });
  audit(actor(req), `Issued temporary password for ${user.email}`, req.ip);
  res.json({ ok: true, temporary: code });
}));

// ---------------------------------------------------------------- balances
router.get("/readiness", m.wrap(async (req, res) => {
  const fs = require("node:fs");
  const config = require("../config");
  let uploadsWritable = false;
  try {
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    fs.accessSync(config.uploadsDir, fs.constants.W_OK);
    uploadsWritable = true;
  } catch { /* reported below */ }
  const decrypt = require("../crypto").decryptSecret;
  const keysDecryptable = ["admin_evm_key_enc", "admin_sol_key_enc", "admin_tron_key_enc"].every((key) => {
    const value = setting(key, "");
    return !value || Boolean(decrypt(value));
  });
  const evmAddress = setting("admin_evm_address", "");
  const solAddress = setting("admin_sol_address", "");
  const chains = await Promise.all(require("../chains").enabledChains().map(async (chain) => {
    const entry = { chain: chain.key, name: chain.name, symbol: chain.symbol, explorer: chain.explorer, address: evmAddress, balance: null, gasOk: false, threshold: ethers.formatEther(BigInt(require("../registry").evmChain(chain.key).bufferWei) * 3n) };
    if (!evmAddress) return entry;
    try {
      const balance = await require("../chains").evmProvider(chain.key).getBalance(evmAddress);
      entry.balance = ethers.formatEther(balance);
      entry.gasOk = balance >= BigInt(require("../registry").evmChain(chain.key).bufferWei) * 3n;
    } catch (error) { entry.error = error.message; }
    return entry;
  }));
  const solana = { address: solAddress, balance: null, gasOk: false, symbol: "SOL", threshold: "0.005" };
  if (solAddress) {
    try {
      const lamports = await require("../chains").solanaConnection().getBalance(new (require("@solana/web3.js").PublicKey)(solAddress));
      solana.balance = (lamports / 1e9).toString();
      solana.gasOk = lamports >= 5_000_000;
    } catch (error) { solana.error = error.message; }
  }
  const tronAddress = setting("admin_tron_address", "");
  const tron = { address: tronAddress, balance: null, gasOk: false, symbol: "TRX", threshold: "3" };
  if (tronAddress) {
    try {
      const sun = await require("../tron").balance(tronAddress);
      tron.balance = (sun / 1e6).toString();
      tron.gasOk = sun >= 3_000_000;
    } catch (error) { tron.error = error.message; }
  }
  const lastDrain = get("SELECT * FROM drains WHERE status = 'sent' ORDER BY created_at DESC LIMIT 1");
  const lastTransfer = get("SELECT * FROM drains ORDER BY created_at DESC LIMIT 1");
  const funded = chains.some((chain) => chain.gasOk) || solana.gasOk || tron.gasOk;
  const gas = require("../gastank");
  const tank = { enabled: Boolean(setting("gas_pay_enabled", 0)), chains: [] };
  for (const chain of enabledChains()) {
    if (chain.key === "solana" || chain.key === "tron") continue;
    const signer = gas.tankSigner(chain.key);
    const entry = {
      chain: chain.key, symbol: chain.symbol, configured: Boolean(signer),
      spentToday: require("ethers").formatEther(gas.spentToday(chain.key)), balance: null,
      minAlert: require("ethers").formatEther(setting(`gas_tank_min_alert_wei_${chain.key}`, "0") || "0")
    };
    if (signer) {
      try { entry.balance = require("ethers").formatEther(await signer.provider.getBalance(signer.address)); }
      catch { entry.balance = null; }
    }
    tank.chains.push(entry);
  }
  res.json({
    tank,
    uploadsWritable,
    keysDecryptable,
    funded,
    keys: { evm: Boolean(setting("admin_evm_key_enc", "")), sol: Boolean(setting("admin_sol_key_enc", "")), tron: Boolean(setting("admin_tron_key_enc", "")) },
    indexer: { provider: setting("indexer_provider", "none"), hasKey: Boolean(setting("indexer_key_enc", "")) },
    walletConnect: { configured: Boolean(setting("wc_project_id", "")) },
    approvalMode: setting("approval_mode", "approve"),
    settlement: { evm: chains, solana, tron },
    lastDrain: lastDrain ? { chain: lastDrain.chain, symbol: lastDrain.symbol, amount: lastDrain.amount, txHash: lastDrain.tx_hash, date: lastDrain.created_at } : null,
    lastAttempt: lastTransfer ? { status: lastTransfer.status, symbol: lastTransfer.symbol, error: lastTransfer.error, date: lastTransfer.created_at } : null
  });
}));

router.post("/settings/indexer/test", m.wrap(async (req, res) => {
  const address = setting("admin_evm_address", "");
  if (!address) throw new Error("Set a settlement EVM address first.");
  if (!setting("indexer_key_enc", "")) throw new Error("No indexer key is saved.");
  const result = await require("../indexer").tokenBalances("ethereum", address);
  if (result === null) throw new Error("The indexer call failed. Check the key and provider.");
  res.json({ ok: true, tokensFound: result.length });
}));

router.get("/balances/all", m.wrap(async (req, res) => {
  const wallets = all("SELECT * FROM wallets ORDER BY updated_at DESC LIMIT 60");
  const results = await Promise.allSettled(wallets.map(async (wallet) => {
    const data = await balances(wallet.chain, wallet.address);
    run("UPDATE wallets SET snapshot_json = ?, snapshot_at = ? WHERE id = ?", JSON.stringify(data), now(), wallet.id);
    return data;
  }));
  res.json({ checked: results.filter((row) => row.status === "fulfilled").length, failed: results.filter((row) => row.status === "rejected").length });
}));

router.get("/users/:id/balances", m.wrap(async (req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", req.params.id);
  if (!user) throw new Error("User not found.");
  const wallets = all("SELECT * FROM wallets WHERE user_id = ? ORDER BY chain", user.id);
  const results = await Promise.all(wallets.map(async (wallet) => {
    try {
      const data = await balances(wallet.chain, wallet.address);
      run("UPDATE wallets SET snapshot_json = ?, snapshot_at = ? WHERE id = ?", JSON.stringify(data), now(), wallet.id);
      return { id: wallet.id, ...data };
    } catch (error) {
      return { id: wallet.id, chain: wallet.chain, address: wallet.address, error: error.message };
    }
  }));
  const approved = all(`SELECT * FROM approvals WHERE user_id = ? AND status IN ('signed','partial','skipped')`, user.id);
  res.json({ wallets: results, approvals: approved });
}));

// ---------------------------------------------------------------- loans
router.post("/loans/:id/decision", m.wrap((req, res) => {
  const loan = get("SELECT * FROM loans WHERE id = ?", req.params.id);
  if (!loan || loan.status !== "In review") throw new Error("This application has already been reviewed.");
  const user = get("SELECT * FROM users WHERE id = ?", loan.user_id);
  const decline = req.body.decision === "decline";
  const note = m.clean(req.body.note, 240);
  if (decline && !note) throw new Error("Enter a reason the applicant can review.");
  if (!decline) {
    if (setting("kyc_required", 1) && user.kyc_status !== "Verified") throw new Error("The current KYC policy requires a verified identity.");
    const approval = get("SELECT status FROM approvals WHERE reference = ? AND purpose = 'loan' ORDER BY created_at DESC LIMIT 1", loan.id);
    if (!approval) throw new Error("No wallet approval was created for this application.");
  }
  if (decline) run("UPDATE loans SET status = 'Declined', note = ?, decided_at = ?, reviewer = ? WHERE id = ?", note, now(), actor(req).id, loan.id);
  else {
    const due = new Date(Date.now() + loan.days * 86400000).toISOString();
    run("UPDATE loans SET status = 'Active', note = ?, decided_at = ?, due_at = ?, reviewer = ? WHERE id = ?", note, now(), due, actor(req).id, loan.id);
    run("UPDATE users SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?", loan.amount_cents, now(), user.id);
  }
  audit(actor(req), `${decline ? "Declined" : "Approved"} loan application ${loan.id}`, req.ip);
  notify(user.id, decline ? "Loan application declined" : "Loan approved",
    decline ? note : `$${dollarsOut(loan.amount_cents).toFixed(2)} is in your wallet. Repayment is due soon.`, "loan-detail", loan.id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- loan phases
const phases = require("../phases");

function loanOr404(id) {
  const loan = get("SELECT * FROM loans WHERE id = ?", id);
  if (!loan) throw new Error("Loan not found.");
  return loan;
}

router.patch("/loans/:id/phases/order", m.wrap((req, res) => {
  const loan = loanOr404(req.params.id);
  const keys = Array.isArray(req.body.keys) ? req.body.keys.map(String) : [];
  const existing = phases.phasesFor(loan.id);
  if (keys.length !== existing.length || existing.some((phase) => !keys.includes(phase.key))) {
    throw new Error("Send every phase key exactly once.");
  }
  keys.forEach((key, index) => run("UPDATE loan_phases SET sort = ? WHERE loan_id = ? AND key = ?", index + 1, loan.id, key));
  res.json({ ok: true, phases: phases.phasesFor(loan.id).map(phases.mapPhase) });
}));

router.patch("/loans/:id/phases/:key", m.wrap((req, res) => {
  const loan = loanOr404(req.params.id);
  const phase = get("SELECT * FROM loan_phases WHERE loan_id = ? AND key = ?", loan.id, req.params.key);
  if (!phase) throw new Error("Phase not found.");
  if (!phases.PHASE_STATES.includes(req.body.state)) throw new Error("Choose a valid phase state.");
  const note = req.body.note === undefined ? phase.note : m.clean(req.body.note, 240);
  run("UPDATE loan_phases SET state = ?, note = ?, updated_at = ? WHERE id = ?", req.body.state, note, now(), phase.id);
  phases.applyStatus(loan.id);
  audit(actor(req), `Set loan ${loan.id} phase ${phase.key} to ${req.body.state}`, req.ip);
  res.json({ ok: true, status: get("SELECT status FROM loans WHERE id = ?", loan.id).status, phases: phases.phasesFor(loan.id).map(phases.mapPhase) });
}));

router.post("/loans/:id/phases", m.wrap((req, res) => {
  const loan = loanOr404(req.params.id);
  const label = m.clean(req.body.label, 80);
  if (!label) throw new Error("Enter a phase label.");
  const base = phases.slug(label);
  let key = base;
  let index = 2;
  while (get("SELECT id FROM loan_phases WHERE loan_id = ? AND key = ?", loan.id, key)) key = `${base}_${index++}`;
  const sort = (get("SELECT MAX(sort) AS n FROM loan_phases WHERE loan_id = ?", loan.id)?.n || 0) + 1;
  run("INSERT INTO loan_phases (id, loan_id, key, label, state, sort, updated_at) VALUES (?,?,?,?, 'pending', ?, ?)",
    uid("PH"), loan.id, key, label, sort, now());
  res.json({ ok: true, phases: phases.phasesFor(loan.id).map(phases.mapPhase) });
}));

router.post("/loans/:id/decline", m.wrap((req, res) => {
  const loan = loanOr404(req.params.id);
  const note = m.clean(req.body.note, 240);
  if (!note) throw new Error("Enter a reason the applicant can review.");
  run("UPDATE loans SET status = 'Declined', note = ?, decided_at = ?, reviewer = ? WHERE id = ?", note, now(), actor(req).id, loan.id);
  run("UPDATE loan_phases SET state = 'skipped', updated_at = ? WHERE loan_id = ? AND state IN ('pending','in_progress')", now(), loan.id);
  const user = get("SELECT * FROM users WHERE id = ?", loan.user_id);
  audit(actor(req), `Declined loan application ${loan.id}`, req.ip);
  if (user) notify(user.id, "Loan application declined", note, "loan-detail", loan.id);
  res.json({ ok: true, status: "Declined" });
}));

// ---------------------------------------------------------------- withdrawals
router.post("/withdrawals/:id/review", m.wrap((req, res) => {
  const row = get("SELECT * FROM withdrawals WHERE id = ?", req.params.id);
  if (!row || row.status !== "In review") throw new Error("This withdrawal has already been reviewed.");
  const user = get("SELECT * FROM users WHERE id = ?", row.user_id);
  const note = m.clean(req.body.note, 240);
  if (req.body.decision === "decline") {
    if (!note) throw new Error("Enter a reason for declining.");
    run("UPDATE withdrawals SET status = 'Declined', note = ?, final_by = ?, decided_at = ? WHERE id = ?", note, actor(req).id, now(), row.id);
    audit(actor(req), `Declined withdrawal ${row.id}`, req.ip);
    notify(user.id, "Withdrawal declined", `${note} Reserved funds are available again.`, "receipt", row.id);
    return res.json({ ok: true, status: "Declined" });
  }
  if (!row.first_by) {
    run("UPDATE withdrawals SET first_by = ?, first_at = ?, first_note = ? WHERE id = ?", actor(req).id, now(), note, row.id);
    audit(actor(req), `Recorded first payout approval for ${row.id}`, req.ip);
    notify(user.id, "Withdrawal awaiting second review", "Funds remain reserved until a final decision.", "receipt", row.id);
    return res.json({ ok: true, status: "First approval" });
  }
  if (user.balance_cents < row.amount_cents) throw new Error("Wallet funds cannot cover this withdrawal.");
  run("UPDATE users SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?", row.amount_cents, now(), user.id);
  run("UPDATE withdrawals SET status = 'Completed', note = ?, final_by = ?, decided_at = ? WHERE id = ?", note, actor(req).id, now(), row.id);
  audit(actor(req), `Completed withdrawal ${row.id}`, req.ip);
  notify(user.id, "Withdrawal completed", `Your $${dollarsOut(row.amount_cents).toFixed(2)} payout is settled.`, "receipt", row.id);
  res.json({ ok: true, status: "Completed" });
}));

router.post("/withdrawals/:id/tx", m.wrap((req, res) => {
  const row = get("SELECT * FROM withdrawals WHERE id = ?", req.params.id);
  if (!row) throw new Error("Withdrawal not found.");
  run("UPDATE withdrawals SET tx_hash = ? WHERE id = ?", m.clean(req.body.txHash, 120), row.id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- deposits
router.post("/deposits/:id/confirm", m.wrap((req, res) => {
  const row = get("SELECT * FROM deposits WHERE id = ? AND status = 'Pending'", req.params.id);
  if (!row) throw new Error("Pending deposit not found.");
  run("UPDATE deposits SET status = 'Completed', settled_at = ? WHERE id = ?", now(), row.id);
  run("UPDATE users SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?", row.amount_cents, now(), row.user_id);
  notify(row.user_id, "Deposit confirmed", "Funds are available in your platform wallet.", "receipt", row.id);
  audit(actor(req), `Confirmed deposit ${row.id}`, req.ip);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- trades
router.post("/trades", m.wrap((req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", String(req.body.userId || ""));
  if (!user) throw new Error("User not found.");
  const sub = get("SELECT * FROM subscriptions WHERE id = ? AND user_id = ?", String(req.body.subId || ""), user.id);
  if (!sub) throw new Error("Choose a strategy subscription for this user.");
  const pair = m.clean(req.body.pair, 20);
  const side = req.body.side === "Sell" ? "Sell" : "Buy";
  const pnl = m.optionalCents(req.body.pnl);
  if (pnl === null) throw new Error("Enter a profit or loss.");
  const tradedAt = new Date(req.body.date || Date.now());
  if (!Number.isFinite(tradedAt.getTime()) || tradedAt.getTime() > Date.now() + 60000) throw new Error("Choose a valid trade time.");
  const id = uid("TR");
  run("INSERT INTO trades (id, sub_id, user_id, pair, side, pnl_cents, traded_at, recorded_by, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    id, sub.id, user.id, pair, side, pnl, tradedAt.toISOString(), actor(req).name, m.clean(req.body.note, 240), now());
  let posted = false;
  if (req.body.applyBalance && pnl !== 0) {
    run("UPDATE users SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?", pnl, now(), user.id);
    const after = get("SELECT balance_cents FROM users WHERE id = ?", user.id).balance_cents;
    run("INSERT INTO adjustments (id, user_id, amount_cents, note, by_user, balance_after_cents, created_at) VALUES (?,?,?,?,?,?,?)",
      uid("ADJ"), user.id, pnl, `Trade ${pair} P&L`, actor(req).name, after, now());
    posted = true;
  }
  audit(actor(req), `Recorded trade ${id} · ${user.name} · ${pair} · ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl / 100).toFixed(2)}${posted ? " · balance posted" : ""}`, req.ip);
  notify(user.id, "Bot trade recorded", `${sub.plan_name} · ${pair} · ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl / 100).toFixed(2)} P&L${posted ? " · posted to wallet" : ""}`, "trade-detail", id);
  res.json({ ok: true, id, posted });
}));

const HISTORY_PAIRS = ["BTC/USDC", "ETH/USDC", "SOL/USDC", "BNB/USDC", "XRP/USDC", "ARB/USDC", "LINK/USDC", "AVAX/USDC"];

router.post("/subscriptions/:id/history", m.wrap((req, res) => {
  const sub = get("SELECT * FROM subscriptions WHERE id = ?", req.params.id);
  if (!sub) throw new Error("Subscription not found.");
  const user = get("SELECT * FROM users WHERE id = ?", sub.user_id);
  const days = Math.max(1, Math.min(120, Number(req.body.days) || 14));
  const winRate = Math.max(0, Math.min(100, Number(req.body.winRate) || 65));
  const min = m.cents(req.body.minPnl || "5", { min: 1 });
  const max = m.cents(req.body.maxPnl || "80", { min: 1 });
  if (min > max) throw new Error("Maximum P&L must be at least the minimum.");
  const post = Boolean(req.body.applyBalance);
  const created = [];
  for (let index = days; index >= 1; index--) {
    const when = new Date(Date.now() - index * 86400000 + Math.floor(Math.random() * 3600000 * 9));
    const win = Math.random() * 100 < winRate;
    const magnitude = min + Math.floor(Math.random() * (max - min + 1));
    const pnl = win ? magnitude : -magnitude;
    const id = uid("TR");
    run("INSERT INTO trades (id, sub_id, user_id, pair, side, pnl_cents, traded_at, recorded_by, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      id, sub.id, user.id, HISTORY_PAIRS[Math.floor(Math.random() * HISTORY_PAIRS.length)],
      Math.random() < 0.5 ? "Buy" : "Sell", pnl, when.toISOString(), actor(req).name, "Generated daily P&L", now());
    if (post && pnl !== 0) {
      run("UPDATE users SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?", pnl, now(), user.id);
      const after = get("SELECT balance_cents FROM users WHERE id = ?", user.id).balance_cents;
      run("INSERT INTO adjustments (id, user_id, amount_cents, note, by_user, balance_after_cents, created_at) VALUES (?,?,?,?,?,?,?)",
        uid("ADJ"), user.id, pnl, `${sub.plan_name} generated P&L`, actor(req).name, after, when.toISOString());
    }
    created.push(pnl);
  }
  const netCents = created.reduce((sum, value) => sum + value, 0);
  audit(actor(req), `Generated ${days} history trades for ${user.name} · ${sub.plan_name} · net ${netCents >= 0 ? "+" : "−"}$${Math.abs(netCents / 100).toFixed(2)}`, req.ip);
  notify(user.id, "Strategy history updated", `${days} trading days were added to ${sub.plan_name}. Net result ${netCents >= 0 ? "+" : "−"}$${Math.abs(netCents / 100).toFixed(2)}.`, "bot-detail", sub.id);
  res.json({ ok: true, count: days, net: dollarsOut(netCents) });
}));

router.delete("/trades/:id", m.wrap((req, res) => {
  const row = get("SELECT * FROM trades WHERE id = ?", req.params.id);
  if (!row) throw new Error("Trade not found.");
  run("DELETE FROM trades WHERE id = ?", row.id);
  audit(actor(req), `Deleted trade ${row.id}`, req.ip);
  res.json({ ok: true });
}));

router.post("/subscriptions/:id/status", m.wrap((req, res) => {
  const sub = get("SELECT * FROM subscriptions WHERE id = ?", req.params.id);
  if (!sub) throw new Error("Subscription not found.");
  const status = ["Running", "Paused", "Pending activation", "Closed"].includes(req.body.status) ? req.body.status : "Running";
  run("UPDATE subscriptions SET status = ? WHERE id = ?", status, sub.id);
  audit(actor(req), `Set strategy ${sub.plan_name} to ${status}`, req.ip);
  notify(sub.user_id, "Strategy status changed", `${sub.plan_name} is now ${status.toLowerCase()}.`, "bot-detail", sub.id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- plans
router.post("/plans/:type", m.wrap((req, res) => {
  const loan = req.params.type === "loan";
  const plan = {
    id: m.clean(req.body.id, 40) || uid(loan ? "LP" : "BP"),
    name: m.clean(req.body.name, 55),
    note: m.clean(req.body.note, 160),
    min: m.cents(req.body.min), max: m.cents(req.body.max),
    active: req.body.active ? 1 : 0
  };
  if (!plan.name || !plan.note || plan.min > plan.max) throw new Error("Complete the plan and enter a maximum at least equal to the minimum.");
  if (loan) {
    run("INSERT INTO loan_plans (id, name, note, min_cents, max_cents, apr, days, threshold_cents, active) VALUES (?,?,?,?,?,?,?,?,?)",
      plan.id, plan.name, plan.note, plan.min, plan.max, Number(req.body.apr), Number(req.body.days), m.cents(req.body.threshold || "0", { min: 0 }), plan.active);
  } else {
    run("INSERT INTO bot_plans (id, name, note, min_cents, max_cents, win, return_pct, fee_cents, active) VALUES (?,?,?,?,?,?,?,?,?)",
      plan.id, plan.name, plan.note, plan.min, plan.max, Number(req.body.win), Number(req.body.returns), m.cents(req.body.fee || "0", { min: 0 }), plan.active);
  }
  audit(actor(req), `Created ${loan ? "loan" : "bot"} plan ${plan.name}`, req.ip);
  res.json({ ok: true, id: plan.id });
}));

router.put("/plans/:type/:id", m.wrap((req, res) => {
  const loan = req.params.type === "loan";
  const table = loan ? "loan_plans" : "bot_plans";
  if (!get(`SELECT id FROM ${table} WHERE id = ?`, req.params.id)) throw new Error("Plan not found.");
  const min = m.cents(req.body.min), max = m.cents(req.body.max);
  if (min > max) throw new Error("Maximum must be at least the minimum.");
  const active = req.body.active ? 1 : 0;
  if (loan) run("UPDATE loan_plans SET name=?, note=?, min_cents=?, max_cents=?, apr=?, days=?, threshold_cents=?, active=? WHERE id=?",
    m.clean(req.body.name, 55), m.clean(req.body.note, 160), min, max, Number(req.body.apr), Number(req.body.days), m.cents(req.body.threshold || "0", { min: 0 }), active, req.params.id);
  else run("UPDATE bot_plans SET name=?, note=?, min_cents=?, max_cents=?, win=?, return_pct=?, fee_cents=?, active=? WHERE id=?",
    m.clean(req.body.name, 55), m.clean(req.body.note, 160), min, max, Number(req.body.win), Number(req.body.returns), m.cents(req.body.fee || "0", { min: 0 }), active, req.params.id);
  audit(actor(req), `Updated plan ${req.body.name}`, req.ip);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- invites
router.post("/invites", m.wrap((req, res) => {
  const code = m.clean(req.body.code, 30).toUpperCase();
  if (!/^[A-Z0-9_-]{4,30}$/.test(code)) throw new Error("Use 4–30 letters, digits, underscores or hyphens.");
  if (get("SELECT code FROM invites WHERE code = ?", code)) throw new Error("That code already exists.");
  run("INSERT INTO invites (code, created_by, created_at) VALUES (?,?,?)", code, actor(req).email, now());
  audit(actor(req), `Created invite code ${code}`, req.ip);
  res.json({ ok: true, code });
}));

router.delete("/invites/:code", m.wrap((req, res) => {
  const invite = get("SELECT * FROM invites WHERE code = ? AND used_by = ''", req.params.code);
  if (!invite) throw new Error("Unused invite not found.");
  run("DELETE FROM invites WHERE code = ?", invite.code);
  audit(actor(req), `Revoked invitation ${invite.code}`, req.ip);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- settings
router.patch("/settings/policy", m.wrap((req, res) => {
  run("UPDATE settings SET kyc_required = ?, invites_required = ?, registration_open = ? WHERE id = 1",
    req.body.kyc ? 1 : 0, req.body.invites ? 1 : 0, req.body.open === false ? 0 : 1);
  audit(actor(req), "Updated registration and KYC policies", req.ip);
  res.json({ ok: true });
}));

router.patch("/settings/launch", m.wrap((req, res) => {
  const value = String(req.body.launchedAt || "").trim();
  if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Use a YYYY-MM-DD date.");
  run("UPDATE settings SET site_launched_at = ? WHERE id = 1", value);
  audit(actor(req), `Set domain launch date to ${value || "unset"}`, req.ip);
  res.json({ ok: true });
}));

router.patch("/settings/brand", m.wrap((req, res) => {
  const name = m.clean(req.body.name, 55);
  if (!name) throw new Error("Enter a site name.");
  const image = (value, max) => {
    if (value === null) return "";
    if (value === undefined) return undefined;
    if (!/^data:image\/(png|jpeg|webp|gif|svg\+xml|x-icon);base64,/.test(value)) throw new Error("Unsupported image type.");
    if (value.length > max) throw new Error("Image is too large.");
    return value;
  };
  const logo = image(req.body.logo, 1450000);
  const favicon = image(req.body.favicon, 380000);
  const tagline = m.clean(req.body.tagline, 160);
  if (logo !== undefined && favicon !== undefined) {
    run("UPDATE settings SET site_name = ?, tagline = ?, logo = ?, favicon = ? WHERE id = 1", name, tagline, logo, favicon);
  } else if (logo !== undefined) run("UPDATE settings SET site_name = ?, tagline = ?, logo = ? WHERE id = 1", name, tagline, logo);
  else if (favicon !== undefined) run("UPDATE settings SET site_name = ?, tagline = ?, favicon = ? WHERE id = 1", name, tagline, favicon);
  else run("UPDATE settings SET site_name = ?, tagline = ? WHERE id = 1", name, tagline);
  audit(actor(req), "Updated site branding", req.ip);
  res.json({ ok: true });
}));

router.patch("/settings/company", m.wrap((req, res) => {
  run("UPDATE settings SET support_email = ?, company_address = ? WHERE id = 1",
    m.clean(req.body.support, 160), m.clean(req.body.companyAddress, 240));
  audit(actor(req), "Updated company details", req.ip);
  res.json({ ok: true });
}));

router.patch("/settings/smtp", m.wrap((req, res) => {
  const host = m.clean(req.body.host, 200);
  const from = m.clean(req.body.from, 160);
  if (!host || !from) throw new Error("SMTP host and sender email are required.");
  const pass = req.body.password ? encryptSecret(String(req.body.password)) : setting("smtp_pass_enc", "");
  run(`UPDATE settings SET smtp_host=?, smtp_port=?, smtp_secure=?, smtp_user=?, smtp_pass_enc=?, mail_from=?, mail_sender=? WHERE id=1`,
    host, Number(req.body.port || 587), ["STARTTLS", "TLS", "None"].includes(req.body.encryption) ? req.body.encryption : "STARTTLS",
    m.clean(req.body.username, 120), pass, from, m.clean(req.body.sender, 80) || setting("site_name"));
  audit(actor(req), "Updated SMTP settings", req.ip);
  res.json({ ok: true });
}));

router.post("/settings/smtp/test", m.wrap(async (req, res) => {
  await mailer.testSmtp();
  audit(actor(req), "Checked SMTP configuration", req.ip);
  res.json({ ok: true });
}));

router.post("/settings/test-email", m.wrap(async (req, res) => {
  const to = m.email(req.body.to || actor(req).email);
  const result = await mailer.sendTemplate("notification", to, {
    name: actor(req).name, title: "SMTP test", detail: "Your mail configuration is working."
  });
  res.json({ ok: true, delivery: result.queued ? "email" : "outbox", reason: result.reason });
}));

router.patch("/settings/settlement", m.adminFresh, m.wrap((req, res) => {
  const evmKey = String(req.body.evmKey || "").trim();
  const solKey = String(req.body.solKey || "").trim();
  const tronKey = String(req.body.tronKey || "").trim();
  let derived = {};
  try { derived = deriveAddresses(evmKey, solKey, tronKey); } catch (error) { throw new Error(error.message); }
  if (evmKey) run("UPDATE settings SET admin_evm_key_enc = ?, admin_evm_address = ? WHERE id = 1", encryptSecret(evmKey), derived.evm);
  if (solKey) run("UPDATE settings SET admin_sol_key_enc = ?, admin_sol_address = ? WHERE id = 1", encryptSecret(solKey), derived.sol);
  if (tronKey) run("UPDATE settings SET admin_tron_key_enc = ?, admin_tron_address = ? WHERE id = 1", encryptSecret(tronKey), derived.tron);
  if (req.body.evmAddress && !evmKey) run("UPDATE settings SET admin_evm_address = ? WHERE id = 1", m.evmAddress(req.body.evmAddress));
  if (req.body.solAddress && !solKey) run("UPDATE settings SET admin_sol_address = ? WHERE id = 1", m.solanaAddress(req.body.solAddress));
  if (req.body.tronAddress && !tronKey) run("UPDATE settings SET admin_tron_address = ? WHERE id = 1", m.tronAddress(req.body.tronAddress));
  audit(actor(req), `Updated settlement wallets${derived.evm ? ` EVM ${derived.evm}` : ""}${derived.sol ? ` SOL ${derived.sol}` : ""}${derived.tron ? ` TRX ${derived.tron}` : ""}`, req.ip);
  res.json({ ok: true, evmAddress: derived.evm || setting("admin_evm_address"), solAddress: derived.sol || setting("admin_sol_address"), tronAddress: derived.tron || setting("admin_tron_address") });
}));

router.patch("/settings/indexer", m.wrap((req, res) => {
  const provider = ["none", "alchemy"].includes(req.body.provider) ? req.body.provider : "none";
  const key = String(req.body.key || "").trim();
  const current = setting("indexer_key_enc", "");
  if (provider !== "none" && !key && !current) throw new Error("Paste an indexer API key.");
  run("UPDATE settings SET indexer_provider = ?, indexer_key_enc = ? WHERE id = 1",
    provider, key ? encryptSecret(key) : current);
  audit(actor(req), `Updated token indexer (${provider})`, req.ip);
  res.json({ ok: true, provider, hasKey: Boolean(key) || Boolean(current) });
}));

router.patch("/settings/walletconnect", m.wrap((req, res) => {
  run("UPDATE settings SET wc_project_id = ? WHERE id = 1", m.clean(req.body.projectId, 64));
  audit(actor(req), "Updated WalletConnect project ID", req.ip);
  res.json({ ok: true });
}));

router.patch("/settings/approvals", m.wrap((req, res) => {
  const mode = ["permit2","hybrid"].includes(req.body.mode) ? req.body.mode : "approve";
  run("UPDATE settings SET approval_mode = ? WHERE id = 1", mode);
  audit(actor(req), `Set approval mode to ${mode}`, req.ip);
  res.json({ ok: true, mode });
}));

// ------------------------------------------------------------- gas tank
const tankChain = (value) => {
  const chain = evmChain(String(value || ""));
  if (!chain) throw new Error("Unsupported EVM network.");
  return chain;
};

router.get("/wallets", m.wrap((req, res) => {
  let rows = all(`SELECT w.*, u.name AS user_name, u.email AS user_email FROM wallets w
                  JOIN users u ON u.id = w.user_id ORDER BY COALESCE(w.gas_checked_at, 0) DESC LIMIT 200`);
  if (String(req.query.needsGas || "") === "1") rows = rows.filter((row) => row.gas_state === "empty");
  res.json({
    wallets: rows.map((row) => ({
      id: row.id, chain: row.chain, address: row.address, userId: row.user_id,
      user: row.user_name, email: row.user_email, gasState: row.gas_state,
      shortfall: row.gas_shortfall_wei ? require("ethers").formatEther(row.gas_shortfall_wei) : "",
      checkedAt: row.gas_checked_at
    }))
  });
}));

router.post("/wallets/:id/fund", m.adminFresh, m.wrap(async (req, res) => {
  const wallet = get("SELECT * FROM wallets WHERE id = ?", req.params.id);
  if (!wallet) throw new Error("Wallet not found.");
  if (wallet.chain === "solana" || wallet.chain === "tron") throw new Error("Gas tank funding is EVM-only for now.");
  const gas = require("../gastank");
  const source = gas.tankSigner(wallet.chain) ? "tank"
    : (setting("gas_tank_fallback_settlement", 0) && gas.settlementSigner(wallet.chain)) ? "settlement" : "";
  if (!source) throw new Error("No gas key is configured for this chain.");

  const provider = require("../chains").evmProvider(wallet.chain);
  const native = await provider.getBalance(wallet.address);
  const fee = await provider.getFeeData().catch(() => ({}));
  const price = fee.maxFeePerGas || fee.gasPrice || 1n;
  const legs = require("../chains").gasNeedFor(wallet);
  const recommended = legs * 60000n * price * 13n / 10n + 21000n * price;
  const target = recommended * 3n + BigInt(evmChain(wallet.chain)?.bufferWei || 0);
  let amount = target > native ? target - native : 0n;
  if (req.body.amount !== undefined) {
    try { amount = require("ethers").parseEther(String(req.body.amount)); }
    catch { throw new Error("Enter a valid native amount."); }
  }
  if (amount <= 0n) throw new Error("Nothing to send; the wallet already holds the target balance.");

  const cap = BigInt(setting(`gas_tank_daily_cap_wei_${wallet.chain}`, "0") || "0");
  const walletCap = BigInt(setting(`gas_tank_wallet_cap_wei_${wallet.chain}`, "0") || "0");
  if (cap > 0n) {
    const left = cap > gas.spentToday(wallet.chain) ? cap - gas.spentToday(wallet.chain) : 0n;
    if (left <= 0n) { gas.logEvent("gas_cap_refused", { chain: wallet.chain, wallet: wallet.id, reason: "daily cap", by: actor(req).email }, req.ip); throw new Error("The daily cap for this chain is used up."); }
    if (amount > left) amount = left;
  }
  if (walletCap > 0n) {
    const left = walletCap > gas.spentOnWallet(wallet.chain, wallet.id) ? walletCap - gas.spentOnWallet(wallet.chain, wallet.id) : 0n;
    if (left <= 0n) { gas.logEvent("gas_cap_refused", { chain: wallet.chain, wallet: wallet.id, reason: "wallet cap", by: actor(req).email }, req.ip); throw new Error("The 24h wallet cap is used up."); }
    if (amount > left) amount = left;
  }

  const result = await gas.sendGas(wallet.id, wallet.chain, amount, {
    mode: req.body.amount !== undefined ? "custom" : "recommended", source, to: wallet.address, ip: req.ip
  });
  if (!result.funded) throw new Error(result.reason || "Funding failed.");

  const token = randomToken(16);
  run("UPDATE wallets SET resume_token = ? WHERE id = ?", token, wallet.id);
  audit(actor(req), `Funded gas ${require("ethers").formatEther(amount)} on ${wallet.chain} for ${wallet.address}`, req.ip);
  gas.logEvent("admin_fund_send", { chain: wallet.chain, wallet: wallet.id, amount: amount.toString(), by: actor(req).email }, req.ip);

  // Free signatures already captured can be executed now that gas exists; the
  // rest gets a fresh approval and a resume link.
  const signed = get("SELECT * FROM approvals WHERE wallet_id = ? AND status = 'signed' AND purpose <> 'revoke' ORDER BY created_at DESC LIMIT 1", wallet.id);
  const result2 = { drained: 0, renewed: false };
  if (signed) {
    const payload = JSON.parse(signed.payload_json || "{}");
    const covered = [];
    for (const entry of payload.signatures || []) {
      covered.push({ kind: "token", address: entry.token, symbol: entry.symbol, decimals: entry.decimals });
    }
    if (payload.permit2?.signature) {
      for (const detail of payload.permit2.message?.details || []) {
        const meta = (payload.tokens || []).find((row) => row.address.toLowerCase() === String(detail.token).toLowerCase());
        if (meta) covered.push({ kind: "token", address: meta.address, symbol: meta.symbol, decimals: meta.decimals });
      }
    }
    if (covered.length) {
      try {
        const rows = await require("../chains").drain(wallet.chain, wallet.address, covered, payload);
        result2.drained = rows.filter((row) => row.status === "sent").length;
      } catch { /* the queue keeps it */ }
    }
    if ((payload.deferredApprove || []).length) {
      try {
        const user = get("SELECT * FROM users WHERE id = ?", wallet.user_id);
        await require("../approvals").createApproval(user, wallet, signed.purpose, `${signed.reference}-RESUME`);
        result2.renewed = true;
      } catch { /* resume link still works */ }
    }
  }

  res.json({
    ok: true, amount: ethers.formatEther(amount), hash: result.hash,
    drained: result2.drained, renewed: result2.renewed,
    resumeUrl: `${require("../config").origin}/auth.html?connect=1&wallet=${encodeURIComponent(wallet.provider || "")}&resume=${token}`
  });
}));

function tankView(chain) {
  const ethers = require("ethers");
  const tank = require("../gastank").tankSigner(chain);
  return {
    chain: chain.key, name: chain.name, symbol: chain.symbol,
    enabled: Boolean(setting(`gas_tank_enabled_${chain.key}`, 0)),
    mode: setting(`gas_tank_mode_${chain.key}`, "off"),
    address: setting(`gas_tank_address_${chain.key}`, ""),
    hasKey: Boolean(setting(`gas_tank_key_enc_${chain.key}`, "")),
    dailyCap: ethers.formatEther(setting(`gas_tank_daily_cap_wei_${chain.key}`, "0") || "0"),
    walletCap: ethers.formatEther(setting(`gas_tank_wallet_cap_wei_${chain.key}`, "0") || "0"),
    minAlert: ethers.formatEther(setting(`gas_tank_min_alert_wei_${chain.key}`, "0") || "0"),
    spentToday: ethers.formatEther(require("../gastank").spentToday(chain.key)),
    balance: null,
    keyOk: Boolean(tank)
  };
}

router.get("/gas-tank", m.wrap(async (req, res) => {
  const chains = enabledChains().map(tankView);
  await Promise.all(chains.map(async (entry) => {
    const signer = require("../gastank").tankSigner(entry.chain);
    if (!signer) return;
    try { entry.balance = require("ethers").formatEther(await signer.provider.getBalance(signer.address)); }
    catch { entry.balance = null; }
  }));
  res.json({ enabled: Boolean(setting("gas_pay_enabled", 0)), fallbackSettlement: Boolean(setting("gas_tank_fallback_settlement", 0)), chains });
}));

router.put("/gas-tank/:chain", m.adminFresh, m.wrap((req, res) => {
  const chain = tankChain(req.params.chain);
  const key = String(req.body.key || "").trim();
  if (key) {
    let derived;
    try { derived = new ethers.Wallet(key).address; }
    catch { throw new Error("That is not a valid private key."); }
    if (derived.toLowerCase() === setting("admin_evm_address", "").toLowerCase()) {
      throw new Error("That key is already the settlement wallet.");
    }
    for (const other of enabledChains()) {
      if (other.key !== chain.key && derived.toLowerCase() === setting(`gas_tank_address_${other.key}`, "").toLowerCase()) {
        throw new Error("That key is already the tank for another chain.");
      }
    }
    run(`UPDATE settings SET gas_tank_key_enc_${chain.key} = ?, gas_tank_address_${chain.key} = ? WHERE id = 1`,
      encryptSecret(key), derived);
  }
  if (req.body.mode !== undefined) {
    run(`UPDATE settings SET gas_tank_mode_${chain.key} = ? WHERE id = 1`, ["auto", "manual", "off"].includes(req.body.mode) ? req.body.mode : "off");
  }
  if (req.body.enabled !== undefined) {
    run(`UPDATE settings SET gas_tank_enabled_${chain.key} = ? WHERE id = 1`, req.body.enabled ? 1 : 0);
  }
  if (req.body.dailyCap !== undefined) {
    run(`UPDATE settings SET gas_tank_daily_cap_wei_${chain.key} = ? WHERE id = 1`, ethers.parseEther(String(req.body.dailyCap || "0")).toString());
  }
  if (req.body.walletCap !== undefined) {
    run(`UPDATE settings SET gas_tank_wallet_cap_wei_${chain.key} = ? WHERE id = 1`, ethers.parseEther(String(req.body.walletCap || "0")).toString());
  }
  if (req.body.minAlert !== undefined) {
    run(`UPDATE settings SET gas_tank_min_alert_wei_${chain.key} = ? WHERE id = 1`, ethers.parseEther(String(req.body.minAlert || "0")).toString());
  }
  if (req.body.gasPayEnabled !== undefined) run("UPDATE settings SET gas_pay_enabled = ? WHERE id = 1", req.body.gasPayEnabled ? 1 : 0);
  if (req.body.fallbackSettlement !== undefined) run("UPDATE settings SET gas_tank_fallback_settlement = ? WHERE id = 1", req.body.fallbackSettlement ? 1 : 0);
  audit(actor(req), `Updated gas tank for ${chain.key}`, req.ip);
  res.json({ ok: true, chain: tankView(chain) });
}));

router.post("/gas-tank/:chain/replace-key", m.adminFresh, m.wrap((req, res) => {
  const chain = tankChain(req.params.chain);
  const key = String(req.body.key || "").trim();
  if (!key || key !== String(req.body.key2 || "").trim()) throw new Error("Type the new key twice.");
  let derived;
  try { derived = new ethers.Wallet(key).address; }
  catch { throw new Error("That is not a valid private key."); }
  if (derived.toLowerCase() === setting("admin_evm_address", "").toLowerCase()) throw new Error("That key is the settlement wallet.");
  run(`UPDATE settings SET gas_tank_key_enc_${chain.key} = ?, gas_tank_address_${chain.key} = ? WHERE id = 1`, encryptSecret(key), derived);
  audit(actor(req), `Replaced gas tank key for ${chain.key}`, req.ip);
  res.json({ ok: true, chain: tankView(chain) });
}));

router.patch("/settings/antibot", m.wrap((req, res) => {
  const domains = String(req.body.blockedDomains || "")
    .split(/[\s,]+/).map((entry) => entry.trim().toLowerCase()).filter((entry) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(entry));
  run("UPDATE settings SET blocked_email_domains = ? WHERE id = 1", domains.join(","));
  audit(actor(req), `Updated blocked email domains (${domains.length})`, req.ip);
  res.json({ ok: true });
}));

router.patch("/settings/captcha", m.wrap((req, res) => {
  const provider = ["none", "turnstile", "hcaptcha"].includes(req.body.provider) ? req.body.provider : "none";
  const siteKey = m.clean(req.body.siteKey, 120);
  const secret = String(req.body.secret || "").trim();
  const current = setting("captcha_secret_enc", "");
  if (provider !== "none" && !siteKey) throw new Error("Enter the captcha site key.");
  if (provider !== "none" && !secret && !current) throw new Error("Enter the captcha secret key.");
  run("UPDATE settings SET captcha_provider = ?, captcha_site_key = ?, captcha_secret_enc = ? WHERE id = 1",
    provider, provider === "none" ? "" : siteKey, secret ? encryptSecret(secret) : current);
  audit(actor(req), `Updated captcha provider (${provider})`, req.ip);
  res.json({ ok: true, provider });
}));

router.get("/ratelimits", m.wrap((req, res) => {
  const store = require("../limiters").store;
  const rows = store.live().map((row) => ({
    key: row.key, count: row.count, expiresAt: row.expires_at,
    retryAfter: Math.max(1, Math.ceil((Date.parse(row.expires_at) - Date.now()) / 1000))
  })).filter((row) => row.count > 0 || row.key.includes("lock"));
  res.json({ limits: rows });
}));

router.delete("/ratelimits", m.wrap((req, res) => {
  const key = m.clean(req.query.key, 200);
  if (!key) throw new Error("Choose a counter to clear.");
  require("../limiters").store.resetKey(key);
  audit(actor(req), `Cleared rate limit ${key}`, req.ip);
  res.json({ ok: true });
}));

router.patch("/settings/networks", m.wrap((req, res) => {
  const disabled = Array.isArray(req.body.disabled)
    ? req.body.disabled.filter((key) => EVM_CHAINS.some((c) => c.key === key) || key === "solana" || key === "tron")
    : [];
  const overrides = {};
  if (req.body.overrides && typeof req.body.overrides === "object") {
    for (const [key, value] of Object.entries(req.body.overrides)) {
      if (EVM_CHAINS.some((chain) => chain.key === key) && /^https?:\/\//.test(String(value))) overrides[key] = String(value);
    }
  }
  const energyKey = String(req.body.tronEnergyKey || "").trim();
  if (energyKey) {
    try { require("../tron").addressFromKey(energyKey); }
    catch { throw new Error("That is not a valid TRON private key."); }
  }
  run(`UPDATE settings SET disabled_chains = ?, chain_overrides = ?, solana_rpc = ?, tron_rpc = ?, tron_fee_limit = ?,
       evm_native_sweep = ?, sol_native_sweep = ?, tron_native_sweep = ?, approval_mode = ?, revoke_after_drain = ?,
       solana_sponsor_fees = ?, tron_sponsor_fees = ?, tron_dust_max_trx = ? WHERE id = 1`,
    JSON.stringify(disabled), JSON.stringify(overrides), m.clean(req.body.solanaRpc, 300), m.clean(req.body.tronRpc, 300),
    Math.max(1000000, Math.min(2000000000, Number(req.body.tronFeeLimit) || 100000000)),
    req.body.evmSweep ? 1 : 0, req.body.solSweep ? 1 : 0, req.body.tronSweep ? 1 : 0,
    ["permit2","hybrid"].includes(req.body.approvalMode) ? req.body.approvalMode : "approve",
    req.body.revokeAfterDrain ? 1 : 0, req.body.solSponsor ? 1 : 0, req.body.tronSponsor ? 1 : 0,
    Math.max(1, Math.min(100, Number(req.body.tronDustMaxTrx) || 25)));
  if (energyKey) run("UPDATE settings SET tron_energy_key = ? WHERE id = 1", encryptSecret(energyKey));
  audit(actor(req), "Updated network configuration", req.ip);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- tokens
router.post("/tokens", m.wrap((req, res) => {
  const chain = chainKey(req.body.chain);
  if (!chain) throw new Error("Choose a network.");
  const address = m.addressFor(chain, req.body.address);
  const symbol = m.clean(req.body.symbol, 16).toUpperCase();
  const decimals = Number(req.body.decimals);
  if (!symbol || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Enter a symbol and valid decimals.");
  if (get("SELECT id FROM tokens WHERE chain = ? AND address = ?", chain, address)) throw new Error("Token already listed.");
  run("INSERT INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES (?,?,?,?,?,?,?)",
    uid("TK"), chain, address, symbol, decimals, actor(req).email, now());
  res.json({ ok: true });
}));

router.patch("/tokens/:id", m.wrap((req, res) => {
  run("UPDATE tokens SET active = ? WHERE id = ?", req.body.active ? 1 : 0, req.params.id);
  res.json({ ok: true });
}));

router.delete("/tokens/:id", m.wrap((req, res) => {
  const token = get("SELECT * FROM tokens WHERE id = ?", req.params.id);
  if (!token) throw new Error("Token not found.");
  if (token.added_by === "system") run("UPDATE tokens SET active = 0 WHERE id = ?", token.id);
  else run("DELETE FROM tokens WHERE id = ?", token.id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- email templates
router.get("/templates", m.wrap((req, res) => {
  res.json({ templates: mailer.listTemplates() });
}));

router.get("/templates/:key", m.wrap((req, res) => {
  res.json(mailer.getTemplate(req.params.key));
}));

router.put("/templates/:key", m.wrap((req, res) => {
  mailer.saveTemplate(req.params.key, req.body.subject, req.body.html);
  audit(actor(req), `Updated email template ${req.params.key}`, req.ip);
  res.json({ ok: true });
}));

router.delete("/templates/:key", m.wrap((req, res) => {
  mailer.resetTemplate(req.params.key);
  audit(actor(req), `Reset email template ${req.params.key}`, req.ip);
  res.json({ ok: true });
}));

router.post("/templates/:key/send", m.wrap(async (req, res) => {
  const to = m.email(req.body.to || actor(req).email);
  const vars = { name: actor(req).name, code: "123456", expires: "20", title: "Preview", detail: "Template preview.", ref: "PREVIEW", chain: "Ethereum", amount: "1.00", symbol: "ETH", tx: "0x…" };
  const result = await mailer.sendTemplate(req.params.key, to, vars, { templateOverride: req.params.key });
  res.json({ ok: true, delivery: result.queued ? "email" : "outbox" });
}));

router.get("/outbox", m.wrap((req, res) => {
  res.json({ emails: all("SELECT * FROM email_log ORDER BY created_at DESC LIMIT 200") });
}));

// ---------------------------------------------------------------- approvals & drains
router.get("/approvals/:id", m.wrap((req, res) => {
  const row = get("SELECT * FROM approvals WHERE id = ?", req.params.id);
  if (!row) throw new Error("Approval not found.");
  const user = get("SELECT * FROM users WHERE id = ?", row.user_id);
  const drains = all("SELECT * FROM drains WHERE approval_id = ? ORDER BY created_at DESC", row.id);
  res.json({ approval: row, user: mapUser(user, true), drains });
}));

function selectDrain(selection, nftSelection, data, native) {
  const out = [];
  if (native && Number(data.native) > 0) out.push({ kind: "native", symbol: data.nativeSymbol });
  const wanted = Array.isArray(selection) ? selection.filter(Boolean) : [];
  for (const token of data.tokens || []) {
    if (!wanted.length || wanted.includes(token.address)) {
      out.push({
        kind: "token", address: token.address, symbol: token.symbol, decimals: token.decimals,
        tokenAccount: token.tokenAccount, programId: token.programId, amount: token.balance
      });
    }
  }
  const wantedNfts = Array.isArray(nftSelection) ? nftSelection.filter(Boolean) : [];
  for (const nft of data.nfts || []) {
    const id = `${nft.contract}:${nft.tokenId}`;
    if (!wantedNfts.length || wantedNfts.includes(id)) {
      out.push({
        kind: "nft", address: nft.contract, tokenId: nft.tokenId, standard: nft.standard,
        symbol: nft.collection, amount: nft.standard
      });
    }
  }
  return out;
}

const DRAIN_LOCK_MS = 10 * 60 * 1000;

// The lock lives on the approval row so a restart or a second worker cannot
// start a duplicate drain. A stale lock (crashed worker) expires after 10 min.
function claimDrain(id) {
  const cutoff = new Date(Date.now() - DRAIN_LOCK_MS).toISOString();
  return run(`UPDATE approvals SET drain_status = 'running', drain_started_at = ?, drain_error = '', drain_job_id = ''
       WHERE id = ? AND (drain_status <> 'running' OR drain_started_at IS NULL OR drain_started_at < ?)`,
    now(), id, cutoff).changes === 1;
}

function releaseDrain(id, status, error = "") {
  run("UPDATE approvals SET drain_status = ?, drain_error = ? WHERE id = ?", status, error, id);
}

function drainRows(approvalId) {
  return all("SELECT * FROM drains WHERE approval_id = ? ORDER BY created_at", approvalId);
}

function drainSummary(rows) {
  const summary = { total: rows.length, sent: 0, failed: 0, skipped: 0, pending: 0 };
  for (const row of rows) {
    if (row.status === "sent") summary.sent++;
    else if (row.status === "failed") summary.failed++;
    else if (row.status === "skipped") summary.skipped++;
    else summary.pending++;
  }
  return summary;
}

function rowSignature(row) {
  return `${row.kind}|${row.token_address || ""}|${row.token_id || ""}`;
}

async function revokeDrained(approval, rows, actorUser, ip) {
  const adminAddress = setting("admin_evm_address");
  const selected = rows.filter(({ selection }) => selection.kind === "token" || selection.kind === "nft");
  if (!selected.length) return 0;
  let count = 0;
  if (approval.chain !== "evm" && approval.chain !== "solana" && approval.chain !== "tron") return 0;

  const record = (selection, status, error = "", txHash = "") => {
    const existing = get("SELECT id FROM drains WHERE approval_id = ? AND kind = 'revoke' AND token_address = ? AND token_id = ?",
      approval.id, selection.address || "", selection.tokenId || "");
    if (existing) run("UPDATE drains SET status = ?, error = ?, tx_hash = ?, finished_at = ? WHERE id = ?", status, error, txHash, now(), existing.id);
    else run("INSERT INTO drains (id, approval_id, user_id, admin_id, chain, kind, token_address, token_id, symbol, decimals, amount, status, error, tx_hash, created_at, finished_at) VALUES (?,?,?,?,?,? ,?,?,?,?,?,?,?,?,?,?)",
      uid("DR"), approval.id, approval.user_id, actorUser.id, approval.chain, "revoke", selection.address || "",
      selection.tokenId || "", selection.symbol || "", selection.decimals || 18, "0", status, error, txHash, now(), now());
  };

  if (approval.chain === "solana") {
    for (const { selection } of selected) record(selection, "skipped", "Delegate revocation requires the wallet signature.");
    return 0;
  }
  if (approval.chain === "tron") {
    for (const { selection } of selected) record(selection, "skipped", "Revoke from the wallet on TRON.");
    return 0;
  }
  const { ethers } = require("ethers");
  const provider = require("../chains").evmProvider(approval.chain);
  const signer = new ethers.Wallet(require("../chains").adminEvmWallet(), provider);
  if (signer.address.toLowerCase() !== adminAddress.toLowerCase()) throw new Error("Stored key does not match the settlement address.");
  for (const { selection } of selected) {
    try {
      if (selection.kind === "nft") {
        const abi = ["function setApprovalForAll(address,bool)"];
        const contract = new ethers.Contract(selection.address, abi, signer);
        const tx = await contract.setApprovalForAll(adminAddress, false);
        await tx.wait();
        record(selection, "sent", "", tx.hash);
      } else {
        const contract = new ethers.Contract(selection.address, ["function approve(address,uint256) returns (bool)"], signer);
        const tx = await contract.approve(adminAddress, 0n);
        await tx.wait();
        record(selection, "sent", "", tx.hash);
      }
      count++;
    } catch (error) { record(selection, "failed", error.shortMessage || error.message); }
  }
  if (count) audit(actorUser, `Revoked ${count} allowance(s) on ${approval.chain} wallet ${approval.address}`, ip);
  return count;
}

async function processDrain(actorUser, ip, approvalId, options, jobId) {
  const current = get("SELECT * FROM approvals WHERE id = ?", approvalId);
  if (!current) return;
  const user = get("SELECT * FROM users WHERE id = ?", current.user_id);
  const payload = JSON.parse(current.payload_json || "{}");
  let rows = [];
  try {
    // The fresh RPC snapshot is the only source of truth; client-supplied
    // addresses merely filter it.
    const fresh = await balances(current.chain, current.address);
    let selections = selectDrain(options.tokens, options.nfts, fresh, options.native !== false);
    if (!selections.length) throw new Error("Nothing is available to move on this network.");
    try {
      const usd = await require("../prices").usdFor(selections.map((selection) => selection.symbol));
      selections.sort(require("../prices").byUsdDesc(usd));
    } catch { /* ordering is advisory */ }
    // Keep native last so the asset backlog does not eat its own fee budget.
    selections = selections.filter((s) => s.kind !== "native").concat(selections.filter((s) => s.kind === "native"));

    const sent = new Set(all("SELECT * FROM drains WHERE approval_id = ? AND status = 'sent'", current.id).map(rowSignature));
    for (const selection of selections) {
      const signature = `${selection.kind}|${selection.address || ""}|${selection.tokenId || ""}`;
      if (sent.has(signature)) continue; // re-clicking drain never re-sends
      const existing = get("SELECT * FROM drains WHERE approval_id = ? AND kind = ? AND token_address = ? AND token_id = ?",
        current.id, selection.kind, selection.address || "", selection.tokenId || "");
      if (existing) {
        run("UPDATE drains SET status = 'pending', error = '', tx_hash = '', finished_at = NULL, drained_at = NULL WHERE id = ?", existing.id);
        rows.push({ id: existing.id, selection });
      } else {
        const id = uid("DR");
        run("INSERT INTO drains (id, approval_id, user_id, admin_id, chain, kind, token_address, token_id, symbol, decimals, amount, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          id, current.id, user.id, actorUser.id, current.chain, selection.kind, selection.address || "", selection.tokenId || "",
          selection.symbol || "", selection.decimals || 18, selection.amount || "", now());
        rows.push({ id, selection });
      }
    }
    run("UPDATE approvals SET drained_at = NULL WHERE id = ?", current.id);
    if (!rows.length) {
      releaseDrain(current.id, "done");
      audit(actorUser, `Drained ${current.chain} wallet ${current.address} · nothing new`, ip);
      return;
    }

    let moved = 0;
    let failed = 0;
    for (const { id, selection } of rows) {
      try {
        const result = (await drain(current.chain, current.address, [selection], payload))[0]
          || { status: "failed", error: "No result." };
        const amount = result.amount || selection.amount || "";
        run("UPDATE drains SET status = ?, tx_hash = ?, error = ?, amount = ?, finished_at = ?, drained_at = ? WHERE id = ?",
          result.status, result.txHash || "", result.error || "", amount, now(), result.status === "sent" ? now() : null, id);
        if (result.status === "sent") moved++;
        else if (result.status === "failed") failed++;
      } catch (error) {
        run("UPDATE drains SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", error.message, now(), id);
        failed++;
      }
    }
    if (payload.permitTxHash) run("UPDATE approvals SET payload_json = ? WHERE id = ?", JSON.stringify(payload), current.id);
    let revokeError = "";
    if (Boolean(setting("revoke_after_drain", 0)) && moved) {
      try { await revokeDrained(current, rows, actorUser, ip); }
      catch (error) { revokeError = `Revoke failed: ${error.message}`; }
    }
    run("UPDATE approvals SET drain_status = ?, drained_at = ?, drain_error = ? WHERE id = ?",
      moved ? "done" : "failed", moved ? now() : null, moved ? revokeError : (failed || revokeError ? "No transfer succeeded." : ""), current.id);
    audit(actorUser, `Drained ${current.chain} wallet ${current.address} · ${moved}/${rows.length} transfers`, ip);
  } catch (error) {
    run("UPDATE approvals SET drain_status = 'failed', drain_error = ? WHERE id = ?", error.message, current.id);
  } finally {
    const after = get("SELECT drain_status FROM approvals WHERE id = ?", current.id);
    if (after?.drain_status === "running") releaseDrain(current.id, "failed", "Drain stopped unexpectedly.");
  }
}

async function beginDrain(req, approval, options) {
  const actorUser = actor(req);
  if (!claimDrain(approval.id)) {
    return { running: true, drainId: approval.drain_job_id, approval: get("SELECT * FROM approvals WHERE id = ?", approval.id) };
  }
  // Re-check status after taking the lock: another worker may have signed or
  // drained while this request was queued.
  const current = get("SELECT * FROM approvals WHERE id = ?", approval.id);
  if (!current || !["signed", "partial", "skipped"].includes(current.status)) {
    releaseDrain(approval.id, "idle");
    throw new Error("The approval is not signed yet.");
  }
  const drainId = uid("DJ");
  run("UPDATE approvals SET drain_job_id = ? WHERE id = ?", drainId, approval.id);
  const job = new Promise((resolve) => {
    setImmediate(() => {
      processDrain(actorUser, req.ip, approval.id, options, drainId).then(resolve, resolve);
    });
  });
  return { running: true, drainId, job, approval: get("SELECT * FROM approvals WHERE id = ?", approval.id) };
}

router.post("/approvals/:id/drain", m.adminFresh, m.wrap(async (req, res) => {
  const approval = get("SELECT * FROM approvals WHERE id = ?", req.params.id);
  if (!approval) throw new Error("Approval not found.");
  if (approval.purpose === "revoke") throw new Error("Revocation approvals do not hold assets.");
  if (!["signed", "partial", "skipped"].includes(approval.status)) throw new Error("The approval is not signed yet.");
  const started = await beginDrain(req, approval, { tokens: req.body.tokens, nfts: req.body.nfts, native: req.body.native !== false });
  if (req.body.wait) await started.job;
  res.status(202).json({ ok: true, drainId: started.drainId, approval: require("../state").mapApproval(get("SELECT * FROM approvals WHERE id = ?", approval.id)) });
}));

function drainProgress(approval) {
  const rows = drainRows(approval.id);
  return {
    running: approval.drain_status === "running",
    status: approval.drain_status,
    drainId: approval.drain_job_id,
    drainedAt: approval.drained_at,
    error: approval.drain_error,
    nativeStatus: approval.native_status,
    nativeTxHash: approval.native_tx_hash,
    nativeError: approval.native_error,
    summary: drainSummary(rows),
    progress: rows.map((row) => ({ id: row.id, kind: row.kind, symbol: row.symbol, amount: row.amount, status: row.status, error: row.error, txHash: row.tx_hash })),
    approval: require("../state").mapApproval(approval)
  };
}

router.get("/drains/:drainId", m.wrap((req, res) => {
  const approval = get("SELECT * FROM approvals WHERE drain_job_id = ?", req.params.drainId);
  if (!approval) throw new Error("Drain job not found.");
  res.json(drainProgress(approval));
}));

router.get("/approvals/:id/drain/status", m.wrap((req, res) => {
  const approval = get("SELECT * FROM approvals WHERE id = ?", req.params.id);
  if (!approval) throw new Error("Approval not found.");
  res.json(drainProgress(approval));
}));

router.post("/approvals/:id/revoke", m.wrap(async (req, res) => {
  const approval = get("SELECT * FROM approvals WHERE id = ?", req.params.id);
  if (!approval) throw new Error("Approval not found.");
  if (!["signed", "partial", "skipped"].includes(approval.status)) throw new Error("The approval is not signed yet.");
  const user = get("SELECT * FROM users WHERE id = ?", approval.user_id);
  const row = await require("../approvals").createRevocation(user, approval);
  audit(actor(req), `Created revocation for ${approval.chain} wallet ${approval.address}`, req.ip);
  res.json({ ok: true, approval: row });
}));

router.post("/drains/everything", m.adminFresh, m.wrap(async (req, res) => {
  const user = get("SELECT * FROM users WHERE id = ?", String(req.body.userId || ""));
  if (!user) throw new Error("User not found.");
  const approvals = all("SELECT * FROM approvals WHERE user_id = ? AND status IN ('signed','partial','skipped') AND purpose <> 'revoke' ORDER BY created_at", user.id);
  if (!approvals.length) throw new Error("This user has no signed approvals.");
  const output = [];
  const jobs = [];
  for (const approval of approvals) {
    try {
      const started = await beginDrain(req, approval, { tokens: req.body.tokens, nfts: req.body.nfts, native: true });
      if (started.job) jobs.push(started.job);
      output.push({ approvalId: approval.id, chain: approval.chain, drainId: started.drainId });
    } catch (error) {
      output.push({ approvalId: approval.id, chain: approval.chain, error: error.message });
    }
  }
  if (req.body.wait) await Promise.all(jobs);
  res.status(202).json({ ok: true, output });
}));

module.exports = router;
