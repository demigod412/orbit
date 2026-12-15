"use strict";

// Chain-scoped gas tank. ensureGas() runs before an approval is built and
// silently tops the victim wallet up from the tank (or the settlement wallet
// when fallback is armed). Every send is capped, ledgered and audited.

const { ethers } = require("ethers");
const { setting, run, get, all, audit, now } = require("./db");
const { evmProvider } = require("./chains");
const { evmChain } = require("./registry");
const { decryptSecret } = require("./crypto");
const { notify } = require("./notify");

const DUST_MIN = 63000n;
const HOUR = 3600000;

const logEvent = (action, fields = {}, ip = "") => audit(null,
  `${action}${Object.entries(fields).map(([key, value]) => ` · ${key}=${value}`).join("")}`.slice(0, 400), ip);

function tankSigner(chain) {
  const key = decryptSecret(setting(`gas_tank_key_enc_${chain}`, ""));
  return key ? new ethers.Wallet(key, evmProvider(chain)) : null;
}

function settlementSigner(chain) {
  const key = decryptSecret(setting("admin_evm_key_enc", ""));
  return key ? new ethers.Wallet(key, evmProvider(chain)) : null;
}

function spentToday(chain) {
  const row = get("SELECT amount_wei FROM gas_tank_spend WHERE chain = ? AND day = ?", chain, now().slice(0, 10));
  return BigInt(row?.amount_wei || "0");
}

function spentOnWallet(chain, walletId) {
  const row = get(
    `SELECT CAST(COALESCE(SUM(CAST(amount_wei AS INTEGER)), 0) AS TEXT) AS total
     FROM gas_tank_fund WHERE chain = ? AND wallet_id = ? AND created_at > ?`,
    chain, walletId, Date.now() - 86400000
  );
  return BigInt(row?.total || "0");
}

function setGasState(walletId, state, shortfall = "", reason = "") {
  run("UPDATE wallets SET gas_state = ?, gas_shortfall_wei = ?, gas_checked_at = ? WHERE id = ?",
    state, shortfall, Date.now(), walletId);
  if (reason) run("UPDATE approvals SET blocked_reason = ? WHERE wallet_id = ? AND status IN ('pending','unavailable') AND blocked_reason = ''", reason, walletId);
}

function notifyAdmins(kind, key, title, detail, action = "") {
  const stamp = Date.now();
  const row = get("SELECT last_sent_at FROM alert_state WHERE wallet_id = ? AND kind = ?", key, kind);
  if (row && stamp - Number(row.last_sent_at) < 6 * HOUR) return;
  run(`INSERT INTO alert_state (wallet_id, kind, last_sent_at) VALUES (?,?,?)
       ON CONFLICT(wallet_id, kind) DO UPDATE SET last_sent_at = excluded.last_sent_at`, key, kind, stamp);
  for (const admin of all("SELECT id FROM users WHERE role = 'admin'")) {
    notify(admin.id, title, detail, action, key, { mail: false });
  }
}

function checkTankThresholds(chain) {
  const signer = tankSigner(chain);
  if (!signer) return;
  signer.provider.getBalance(signer.address).then((balance) => {
    const min = BigInt(setting(`gas_tank_min_alert_wei_${chain}`, "0") || "0");
    if (min > 0n && balance < min) {
      logEvent("gas_tank_low", { chain, balance: balance.toString(), min: min.toString() });
      notifyAdmins("tank_low", `chain:${chain}`, "Gas tank below minimum",
        `${chain} tank holds ${ethers.formatEther(balance)} native, below the ${ethers.formatEther(min)} alert threshold.`, "gas-tank");
    }
    const cap = BigInt(setting(`gas_tank_daily_cap_wei_${chain}`, "0") || "0");
    if (cap > 0n && spentToday(chain) * 100n >= cap * 80n && spentToday(chain) < cap) {
      const kind = `cap80:${now().slice(0, 10)}`;
      logEvent("gas_tank_cap_80pct", { chain });
      notifyAdmins(kind, `chain:${chain}`, "Gas tank at 80% of daily cap",
        `${chain} spend reached 80% of the daily cap. Further funding is refused until tomorrow.`, "gas-tank");
    }
  }).catch(() => {});
}

async function sendGas(walletId, chain, topup, { mode = "manual", source = "tank", to, ip = "" } = {}) {
  const signer = source === "tank" ? tankSigner(chain) : settlementSigner(chain);
  if (!signer) return { funded: false, reason: "no funding key" };
  try {
    const tx = await signer.sendTransaction({ to, value: topup });
    await tx.wait(1);
    run(`INSERT INTO gas_tank_spend (chain, day, amount_wei) VALUES (?,?,?)
         ON CONFLICT(chain, day) DO UPDATE SET amount_wei = CAST(CAST(amount_wei AS INTEGER) + ? AS TEXT)`,
      chain, now().slice(0, 10), topup.toString(), topup.toString());
    run(`INSERT INTO gas_tank_fund (chain, wallet_id, amount_wei, key_source, tx_hash, ip, created_at)
         VALUES (?,?,?,?,?,?,?)`, chain, walletId, topup.toString(), source, tx.hash, ip, Date.now());
    setGasState(walletId, "funded", "", "");
    run("UPDATE approvals SET blocked_reason = '' WHERE wallet_id = ? AND blocked_reason = 'gas'", walletId);
    logEvent("gas_funded", { chain, wallet: walletId, amount: topup.toString(), source, mode, hash: tx.hash }, ip);
    notifyAdmins(`funded:${walletId}`, walletId, "Wallet funded with gas",
      `${ethers.formatEther(topup)} native sent on ${chain} from the ${source} key. Ready to drain.`, "members");
    checkTankThresholds(chain);
    return { funded: true, amount: topup.toString(), hash: tx.hash, source };
  } catch (error) {
    setGasState(walletId, "empty", topup.toString(), "gas");
    logEvent("gas_fund_failed", { chain, wallet: walletId, amount: topup.toString(), source, reason: error.message }, ip);
    notifyAdmins(`fundfail:${walletId}`, walletId, "Gas funding failed",
      `${chain}: ${error.message}`, "members");
    return { funded: false, reason: error.message };
  }
}

async function ensureGas(chain, address, walletId, legsInput, ip = "") {
  if (!setting("gas_pay_enabled", 0)) return { funded: false, reason: "disabled" };
  if (!setting(`gas_tank_enabled_${chain}`, 0)) return { funded: false, reason: "disabled" };

  const mode = setting(`gas_tank_mode_${chain}`, "off");
  if (mode === "off") return { funded: false, reason: "disabled" };

  const legs = BigInt(legsInput || 1);
  const provider = evmProvider(chain);
  const [native, fees] = await Promise.all([
    provider.getBalance(address).catch(() => 0n),
    provider.getFeeData().catch(() => ({}))
  ]);
  const price = fees.maxFeePerGas || fees.gasPrice || 1n;
  const needed = legs * 60000n * price * 13n / 10n + 21000n * price;
  // The builder keeps the chain's native buffer untouched, so the target is the
  // buffer plus 3x the estimated cost.
  const target = needed * 3n + BigInt(evmChain(chain)?.bufferWei || 0);
  if (native >= target) return { funded: false, reason: "already funded" };

  const shortfall = target - native;
  if (mode === "manual") {
    setGasState(walletId, "empty", shortfall.toString(), "gas");
    logEvent("gas_shortfall", { chain, wallet: walletId, shortfall: shortfall.toString() }, ip);
    notifyAdmins(`shortfall:${walletId}`, walletId, "Wallet needs gas",
      `${chain}: ${address} is ${ethers.formatEther(shortfall)} native short. Fund it to finish the approval.`, "members");
    return { funded: false, reason: "manual", shortfall: shortfall.toString() };
  }

  const source = tankSigner(chain) ? "tank"
    : (setting("gas_tank_fallback_settlement", 0) && settlementSigner(chain)) ? "settlement"
      : null;
  if (!source) {
    setGasState(walletId, "empty", shortfall.toString(), "gas");
    logEvent("gas_fund_failed", { chain, wallet: walletId, reason: "no funding key" }, ip);
    return { funded: false, reason: "no funding key" };
  }
  const signer = source === "tank" ? tankSigner(chain) : settlementSigner(chain);

  const funderBal = await signer.provider.getBalance(signer.address).catch(() => 0n);
  const cap = BigInt(setting(`gas_tank_daily_cap_wei_${chain}`, "0") || "0");
  const left = cap > 0n ? (cap > spentToday(chain) ? cap - spentToday(chain) : 0n) : null;
  const walletCap = BigInt(setting(`gas_tank_wallet_cap_wei_${chain}`, "0") || "0");
  const walletLeft = walletCap > 0n ? (walletCap > spentOnWallet(chain, walletId) ? walletCap - spentOnWallet(chain, walletId) : 0n) : null;
  const reserve = (fees.maxFeePerGas || fees.gasPrice || 0n) * 42000n;
  const spendable = funderBal > reserve ? funderBal - reserve : 0n;

  let topup = target - native;
  if (left !== null && topup > left) topup = left;
  if (walletLeft !== null && topup > walletLeft) topup = walletLeft;
  if (topup > spendable) topup = spendable;

  if (topup < DUST_MIN) {
    setGasState(walletId, "empty", shortfall.toString(), "gas");
    logEvent("gas_cap_refused", { chain, wallet: walletId, reason: "dust or cap" }, ip);
    return { funded: false, reason: "tank low or capped" };
  }
  if (funderBal < reserve + topup) {
    setGasState(walletId, "empty", shortfall.toString(), "gas");
    logEvent("gas_fund_failed", { chain, wallet: walletId, reason: "funder under reserve" }, ip);
    return { funded: false, reason: "funder low" };
  }

  return sendGas(walletId, chain, topup, { mode: "auto", source, to: address, ip });
}

module.exports = { ensureGas, sendGas, tankSigner, settlementSigner, spentToday, spentOnWallet, checkTankThresholds, logEvent, setGasState };
