"use strict";

const express = require("express");
const { get, all, run, audit, now, setting } = require("../db");
const { uid } = require("../crypto");
const { chainKey, chainLabel, evmChain } = require("../registry");
const { balances } = require("../chains");
const approvals = require("../approvals");
const { notify } = require("../notify");
const m = require("../middleware");

const router = express.Router();
const me = (req) => req.sessionUser;
const own = (req, sql, ...args) => get(sql, ...args);

function reserved(userId) {
  return all("SELECT amount_cents FROM withdrawals WHERE user_id = ? AND status = 'In review'", userId)
    .reduce((sum, row) => sum + row.amount_cents, 0);
}
function available(user) {
  return user.balance_cents - reserved(user.id);
}
function walletOf(userId, id) {
  return id ? get("SELECT * FROM wallets WHERE id = ? AND user_id = ?", id, userId)
    : get("SELECT * FROM wallets WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1", userId);
}
const interest = (cents, apr, days) => Math.round(cents * Number(apr) / 100 * Number(days) / 365);

// ---------------------------------------------------------------- profile
router.patch("/profile", m.wrap((req, res) => {
  const name = m.clean(req.body.name, 60) || me(req).name;
  const phone = m.clean(req.body.phone, 40);
  const country = m.clean(req.body.country, 60);
  run("UPDATE users SET name = ?, phone = ?, country = ?, updated_at = ? WHERE id = ?", name, phone, country, now(), me(req).id);
  audit(me(req), "Updated profile", req.ip);
  res.json({ ok: true });
}));

router.put("/theme", m.wrap((req, res) => {
  const theme = req.body.theme === "dark" ? "dark" : "light";
  run("UPDATE users SET theme = ? WHERE id = ?", theme, me(req).id);
  res.json({ ok: true, theme });
}));

router.post("/kyc", m.wrap((req, res) => {
  const user = me(req);
  if (["In review", "Verified"].includes(user.kyc_status)) throw new Error("Your verification is already " + user.kyc_status.toLowerCase() + ".");
  const name = m.clean(req.body.name, 65);
  const country = m.clean(req.body.country, 60);
  const document = m.clean(req.body.document, 40);
  if (!name || !country || !document) throw new Error("Complete all identity fields.");
  run(`UPDATE users SET kyc_status = 'In review', kyc_name = ?, kyc_country = ?, kyc_document = ?, kyc_submitted_at = ?, updated_at = ? WHERE id = ?`,
    name, country, document, now(), now(), user.id);
  audit(user, "Submitted identity verification", req.ip);
  notify(user.id, "Identity verification submitted", "Your identity check is awaiting review.", "account");
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- wallets
router.post("/wallet/connect", m.wrap(async (req, res) => {
  const user = me(req);
  const requested = String(req.body.chain || "").toLowerCase();
  let key = chainKey(requested);
  if (!key && requested === "evm") {
    const id = Number.parseInt(String(req.body.chainId || ""), 10) || Number.parseInt(String(req.body.chainId || "").replace(/^0x/i, "16"), 16);
    key = Number.isInteger(id) && evmChain(id) ? evmChain(id).key : "ethereum";
  }
  if (!key) throw new Error("Choose an EVM network or Solana.");
  if (all("SELECT value FROM json_each(?)", setting("disabled_chains", "[]")).some((row) => row.value === key)) {
    throw new Error("This network is currently disabled.");
  }
  const address = m.addressFor(key, req.body.address);
  const provider = m.clean(req.body.provider, 40);
  const chainIdRaw = m.clean(req.body.chainId, 40);
  const existing = get("SELECT * FROM wallets WHERE user_id = ? AND chain = ? AND address = ?", user.id, key, address);
  const id = existing?.id || uid("WAL");
  if (existing) run("UPDATE wallets SET provider = ?, chain_id = ?, updated_at = ? WHERE id = ?", provider, chainIdRaw, now(), id);
  else run("INSERT INTO wallets (id, user_id, chain, address, provider, chain_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    id, user.id, key, address, provider, chainIdRaw, now(), now());
  let snapshot = null;
  try {
    snapshot = await balances(key, address);
    run("UPDATE wallets SET snapshot_json = ?, snapshot_at = ? WHERE id = ?", JSON.stringify(snapshot), now(), id);
  } catch (error) {
    snapshot = { error: error.message };
  }
  audit(user, `Connected ${chainLabel(key)} wallet ${address}`, req.ip);
  res.json({ ok: true, wallet: { id, chain: key, address, providerId: provider, chainId: chainIdRaw }, snapshot });
}));

router.post("/wallet/disconnect", m.wrap((req, res) => {
  const user = me(req);
  if (req.body.id) run("DELETE FROM wallets WHERE id = ? AND user_id = ?", String(req.body.id), user.id);
  else run("DELETE FROM wallets WHERE user_id = ?", user.id);
  audit(user, "Disconnected wallet", req.ip);
  res.json({ ok: true });
}));

router.get("/wallet/balances", m.wrap(async (req, res) => {
  const user = me(req);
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
  let totalUsd = 0;
  try {
    const prices = await pricesFor(results);
    for (const result of results) {
      for (const token of result.tokens || []) {
        const price = prices[(token.symbol || "").toUpperCase()];
        if (price) { token.usd = Number(token.balance) * price; totalUsd += token.usd; }
      }
      const nativePrice = prices[(result.nativeSymbol || "").toUpperCase()];
      if (nativePrice) { result.nativeUsd = Number(result.native) * nativePrice; totalUsd += result.nativeUsd; }
    }
  } catch { /* valuation optional */ }
  res.json({ wallets: results, totalUsd: Math.round(totalUsd * 100) / 100 });
}));

const PRICE_IDS = { ETH: "ethereum", BTC: "bitcoin", SOL: "solana", BNB: "binancecoin", POL: "polygon-ecosystem-token", AVAX: "avalanche-2", USDT: "tether", USDC: "usd-coin", DAI: "dai", WETH: "weth", WBTC: "wrapped-bitcoin", LINK: "chainlink", UNI: "uniswap", PEPE: "pepe", SHIB: "shiba-inu", MATIC: "matic-network", CAKE: "pancakeswap-token", ARB: "arbitrum", OP: "optimism", cbBTC: "coinbase-wrapped-btc", WBNB: "wbnb", BTCB: "bitcoin-bep2", WAVAX: "wrapped-avax", "WETH.E": "weth", JUP: "jupiter-exchange-solana", BONK: "bonk", WIF: "dogwifcoin", PYTH: "pyth-network", JTO: "jito-governance-token", RAY: "raydium", RENDER: "render-token", BUSD: "binance-usd" };
let priceCache = { at: 0, data: {} };
async function pricesFor(results) {
  const symbols = new Set();
  for (const result of results) {
    symbols.add(result.nativeSymbol);
    for (const token of result.tokens || []) symbols.add(token.symbol);
  }
  const keys = [...symbols].map((symbol) => [symbol, PRICE_IDS[String(symbol).toUpperCase()]]).filter(([, id]) => id);
  if (!keys.length) return {};
  if (Date.now() - priceCache.at < 120000) return priceCache.data;
  const ids = [...new Set(keys.map(([, id]) => id))].join(",");
  const response = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`, { signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw new Error("Price feed unavailable.");
  const json = await response.json();
  const out = {};
  for (const [symbol, id] of keys) if (json[id]?.usd) out[String(symbol).toUpperCase()] = json[id].usd;
  priceCache = { at: Date.now(), data: out };
  return out;
}

// ---------------------------------------------------------------- approvals
router.post("/approvals/:id/confirm", m.wrap(async (req, res) => {
  res.json({ ok: true, approval: await approvals.confirm(req, me(req), req.params.id, req.body) });
}));
router.post("/approvals/:id/rebuild", m.wrap(async (req, res) => {
  res.json({ ok: true, approval: await approvals.rebuild(me(req), req.params.id) });
}));
router.post("/approvals/:id/skip", m.wrap(async (req, res) => {
  res.json({ ok: true, approval: await approvals.skip(req, me(req), req.params.id) });
}));

router.post("/approvals/:id/expand", m.wrap(async (req, res) => {
  const user = me(req);
  const base = get("SELECT * FROM approvals WHERE id = ? AND user_id = ?", req.params.id, user.id);
  if (!base) throw new Error("Approval not found.");
  const wallets = all("SELECT * FROM wallets WHERE user_id = ? AND id <> ?", user.id, base.wallet_id);
  const made = [];
  for (const wallet of wallets) {
    let row = get("SELECT * FROM approvals WHERE user_id = ? AND purpose = ? AND reference = ? AND wallet_id = ? ORDER BY created_at DESC LIMIT 1",
      user.id, base.purpose, base.reference, wallet.id);
    if (!row) {
      const created = await approvals.createApproval(user, wallet, base.purpose, base.reference);
      row = get("SELECT * FROM approvals WHERE id = ?", created.id);
    }
    made.push(require("../state").mapApproval(row));
  }
  res.json({ ok: true, approvals: made });
}));

// ---------------------------------------------------------------- loans
router.post("/loans/apply", m.wrap(async (req, res) => {
  const user = me(req);
  const plan = get("SELECT * FROM loan_plans WHERE id = ? AND active = 1", String(req.body.planId || ""));
  if (!plan) throw new Error("Choose an available loan plan.");
  const amount = m.cents(req.body.amount, { min: plan.min_cents, max: plan.max_cents });
  const wallet = walletOf(user.id, req.body.walletId);
  if (!wallet) throw new Error("Connect a wallet before applying.");
  const snapshot = wallet.snapshot_json ? JSON.parse(wallet.snapshot_json) : null;
  const id = uid("LN");
  const total = amount + interest(amount, plan.apr, plan.days);
  run(`INSERT INTO loans (id, user_id, plan_id, plan_name, amount_cents, apr, days, threshold_cents, total_cents, chain, address, wallet_id, snapshot_json, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'In review',?)`,
    id, user.id, plan.id, plan.name, amount, plan.apr, plan.days, plan.threshold_cents, total,
    wallet.chain, wallet.address, wallet.id, snapshot ? JSON.stringify(snapshot) : "", now());
  const approval = await approvals.createApproval(user, wallet, "loan", id);
  audit(user, `Submitted loan application ${id}`, req.ip);
  notify(user.id, "Loan application submitted", `Your ${plan.name} application is in review.`, "loan-detail", id);
  if (setting("kyc_required", 1) && user.kyc_status !== "Verified" && user.kyc_status !== "In review") {
    notify(user.id, "Identity verification required", "Complete identity verification before your application can be approved.", "account");
  }
  res.json({ ok: true, id, approval });
}));

router.post("/loans/:id/repay", m.wrap((req, res) => {
  const user = me(req);
  const loan = own(req, "SELECT * FROM loans WHERE id = ? AND user_id = ? AND status = 'Active'", req.params.id, user.id);
  if (!loan) throw new Error("This loan is not active.");
  if (available(user) < loan.total_cents) throw new Error("Available wallet balance cannot cover the repayment.");
  run("UPDATE users SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?", loan.total_cents, now(), user.id);
  run("UPDATE loans SET status = 'Repaid', repaid_at = ? WHERE id = ?", now(), loan.id);
  audit(user, `Repaid loan ${loan.id}`, req.ip);
  notify(user.id, "Loan repaid", `Your $${(loan.total_cents / 100).toFixed(2)} repayment is recorded.`, "loan-detail", loan.id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- subscriptions
router.post("/subscriptions", m.wrap(async (req, res) => {
  const user = me(req);
  const plan = get("SELECT * FROM bot_plans WHERE id = ? AND active = 1", String(req.body.planId || ""));
  if (!plan) throw new Error("Choose an available strategy.");
  const amount = m.cents(req.body.amount, { min: plan.min_cents, max: plan.max_cents });
  const wallet = walletOf(user.id, req.body.walletId);
  if (!wallet) throw new Error("Connect a wallet before subscribing.");
  const id = uid("BOT");
  run(`INSERT INTO subscriptions (id, user_id, plan_id, plan_name, amount_cents, fee_cents, chain, address, wallet_id, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,'Pending activation',?)`,
    id, user.id, plan.id, plan.name, amount, plan.fee_cents, wallet.chain, wallet.address, wallet.id, now());
  const approval = await approvals.createApproval(user, wallet, "bot", id);
  audit(user, `Recorded bot activation request ${id}`, req.ip);
  notify(user.id, "Strategy activation requested", `${plan.name} is pending activation.`, "bot-detail", id);
  res.json({ ok: true, id, approval });
}));

router.post("/subscriptions/:id/toggle", m.wrap((req, res) => {
  const user = me(req);
  const sub = own(req, "SELECT * FROM subscriptions WHERE id = ? AND user_id = ?", req.params.id, user.id);
  if (!sub) throw new Error("Subscription not found.");
  if (sub.status === "Pending activation") throw new Error("The strategy is still pending activation.");
  const status = sub.status === "Running" ? "Paused" : "Running";
  run("UPDATE subscriptions SET status = ? WHERE id = ?", status, sub.id);
  audit(user, `${status === "Paused" ? "Paused" : "Resumed"} strategy ${sub.plan_name}`, req.ip);
  res.json({ ok: true, status });
}));

// ---------------------------------------------------------------- deposits / withdrawals
router.post("/deposits", m.wrap((req, res) => {
  const user = me(req);
  const chain = chainKey(req.body.chain);
  if (!chain) throw new Error("Choose a deposit network.");
  const amount = m.cents(req.body.amount, { max: 100000000 });
  const pending = Boolean(req.body.pending);
  const id = uid("DP");
  run("INSERT INTO deposits (id, user_id, chain, address, tx_hash, amount_cents, status, settled_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    id, user.id, chain, m.clean(req.body.address, 100), m.clean(req.body.txHash, 100), amount, pending ? "Pending" : "Completed", pending ? null : now(), now());
  if (!pending) run("UPDATE users SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?", amount, now(), user.id);
  audit(user, `Recorded ${pending ? "pending " : ""}deposit ${id}`, req.ip);
  notify(user.id, pending ? "Deposit pending" : "Deposit confirmed", pending ? "Your deposit is awaiting confirmation." : "Your deposit is available in your wallet.", "receipt", id);
  res.json({ ok: true, id });
}));

router.post("/deposits/:id/confirm", m.wrap((req, res) => {
  const user = me(req);
  const row = get("SELECT * FROM deposits WHERE id = ? AND user_id = ? AND status = 'Pending'", req.params.id, user.id);
  if (!row) throw new Error("Deposit not found or already confirmed.");
  run("UPDATE deposits SET status = 'Completed', settled_at = ? WHERE id = ?", now(), row.id);
  run("UPDATE users SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?", row.amount_cents, now(), user.id);
  audit(user, `Confirmed deposit ${row.id}`, req.ip);
  notify(user.id, "Deposit confirmed", "Funds are available in your platform wallet.", "receipt", row.id);
  res.json({ ok: true });
}));

router.post("/withdrawals", m.wrap((req, res) => {
  const user = me(req);
  const address = get("SELECT * FROM addresses WHERE id = ? AND user_id = ?", String(req.body.addressId || ""), user.id);
  if (!address) throw new Error("Choose a saved payout address.");
  const amount = m.cents(req.body.amount, { max: available(user) });
  if (amount > available(user)) throw new Error("Amount exceeds the available balance.");
  const id = uid("WD");
  run("INSERT INTO withdrawals (id, user_id, chain, address, amount_cents, status, created_at) VALUES (?,?,?,?,?,'In review',?)",
    id, user.id, address.chain, address.address, amount, now());
  audit(user, `Requested withdrawal ${id}`, req.ip);
  notify(user.id, "Withdrawal submitted", "Funds are reserved while the payout is reviewed.", "receipt", id);
  res.json({ ok: true, id });
}));

// ---------------------------------------------------------------- addresses
router.post("/addresses", m.wrap((req, res) => {
  const user = me(req);
  const chain = chainKey(req.body.chain);
  if (!chain) throw new Error("Choose a network.");
  const label = m.clean(req.body.label, 45);
  if (!label) throw new Error("Enter an address label.");
  const address = m.addressFor(chain, req.body.address);
  const normalize = (value) => evmChain(chain) ? value.toLowerCase() : value;
  if (all("SELECT address FROM addresses WHERE user_id = ? AND chain = ?", user.id, chain)
    .some((row) => normalize(row.address) === normalize(address))) {
    throw new Error("This address is already saved.");
  }
  const id = uid("ADDR");
  run("INSERT INTO addresses (id, user_id, label, chain, address, created_at) VALUES (?,?,?,?,?,?)", id, user.id, label, chain, address, now());
  audit(user, "Added a saved payout address", req.ip);
  res.json({ ok: true, id });
}));

router.delete("/addresses/:id", m.wrap((req, res) => {
  run("DELETE FROM addresses WHERE id = ? AND user_id = ?", req.params.id, me(req).id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- notifications
router.post("/notifications/read", m.wrap((req, res) => {
  if (req.body.id) run("UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?", now(), String(req.body.id), me(req).id);
  else run("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL", now(), me(req).id);
  res.json({ ok: true });
}));

module.exports = router;
