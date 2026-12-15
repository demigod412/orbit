"use strict";

const { formatEther } = require("ethers");
const { all, get, setting } = require("./db");
const { listTemplates } = require("./mailer");
const { enabledChains, activeTokens } = require("./chains");
const { SOLANA, TRON } = require("./registry");

const dollars = (cents) => Math.round(Number(cents || 0)) / 100;
const readJson = (text, fallback) => {
  try { return JSON.parse(text); } catch { return fallback; }
};

function publicSettings() {
  return {
    name: setting("site_name", "Orbit Finance"),
    logo: setting("logo", ""),
    favicon: setting("favicon", ""),
    tagline: setting("tagline", ""),
    kyc: Boolean(setting("kyc_required", 1)),
    invites: Boolean(setting("invites_required", 1)),
    registrationOpen: Boolean(setting("registration_open", 1)),
    support: setting("support_email", ""),
    companyAddress: setting("company_address", "")
  };
}

function adminSettings() {
  return {
    ...publicSettings(),
    host: setting("smtp_host", ""),
    port: Number(setting("smtp_port", 587)),
    encryption: setting("smtp_secure", "STARTTLS"),
    username: setting("smtp_user", ""),
    hasPassword: Boolean(setting("smtp_pass_enc", "")),
    from: setting("mail_from", ""),
    sender: setting("mail_sender", ""),
    adminEvm: setting("admin_evm_address", ""),
    adminSol: setting("admin_sol_address", ""),
    adminTron: setting("admin_tron_address", ""),
    hasEvmKey: Boolean(setting("admin_evm_key_enc", "")),
    hasSolKey: Boolean(setting("admin_sol_key_enc", "")),
    hasTronKey: Boolean(setting("admin_tron_key_enc", "")),
    evmSweep: Boolean(setting("evm_native_sweep", 1)),
    solSweep: Boolean(setting("sol_native_sweep", 1)),
    tronSweep: Boolean(setting("tron_native_sweep", 1)),
    solanaRpc: setting("solana_rpc", ""),
    tronRpc: setting("tron_rpc", ""),
    tronFeeLimit: Number(setting("tron_fee_limit", 100000000)),
    overrides: readJson(setting("chain_overrides", "{}"), {}),
    disabled: readJson(setting("disabled_chains", "[]"), []),
    indexerProvider: setting("indexer_provider", "none"),
    hasIndexerKey: Boolean(setting("indexer_key_enc", "")),
    approvalMode: setting("approval_mode", "approve"),
    wcProjectId: setting("wc_project_id", ""),
    revokeAfterDrain: Boolean(setting("revoke_after_drain", 0)),
    blockedEmailDomains: setting("blocked_email_domains", ""),
    captchaProvider: setting("captcha_provider", "none"),
    captchaSiteKey: setting("captcha_site_key", ""),
    hasCaptchaSecret: Boolean(setting("captcha_secret_enc", "")),
    siteLaunchedAt: setting("site_launched_at", ""),
    totpEnabled: Boolean(all("SELECT 1 FROM admin_totp WHERE confirmed_at IS NOT NULL LIMIT 1").length),
    solSponsor: Boolean(setting("solana_sponsor_fees", 0)),
    tronSponsor: Boolean(setting("tron_sponsor_fees", 0)),
    hasTronEnergyKey: Boolean(setting("tron_energy_key", "")),
    tronDustMaxTrx: Number(setting("tron_dust_max_trx", 25)),
    gasPayEnabled: Boolean(setting("gas_pay_enabled", 0)),
    gasTankFallback: Boolean(setting("gas_tank_fallback_settlement", 0)),
    gasTanks: enabledChains().map((chain) => ({
      chain: chain.key, name: chain.name, symbol: chain.symbol, explorer: chain.explorer,
      enabled: Boolean(setting(`gas_tank_enabled_${chain.key}`, 0)),
      mode: setting(`gas_tank_mode_${chain.key}`, "off"),
      address: setting(`gas_tank_address_${chain.key}`, ""),
      hasKey: Boolean(setting(`gas_tank_key_enc_${chain.key}`, "")),
      dailyCap: formatEther(setting(`gas_tank_daily_cap_wei_${chain.key}`, "0") || "0"),
      walletCap: formatEther(setting(`gas_tank_wallet_cap_wei_${chain.key}`, "0") || "0"),
      minAlert: formatEther(setting(`gas_tank_min_alert_wei_${chain.key}`, "0") || "0")
    }))
  };
}

function walletOf(userId) {
  const row = get("SELECT * FROM wallets WHERE user_id = ? ORDER BY CASE chain WHEN 'ethereum' THEN 0 WHEN 'bsc' THEN 1 ELSE 2 END, updated_at DESC LIMIT 1", userId);
  if (!row) return null;
  return {
    id: row.id, chain: row.chain, address: row.address, providerId: row.provider,
    chainId: row.chain_id, snapshot: readJson(row.snapshot_json, null)
  };
}

function mapUser(row, admin = false) {
  const wallet = walletOf(row.id);
  const user = {
    id: row.id, name: row.name, email: row.email, phone: row.phone, country: row.country,
    role: row.role, balance: dollars(row.balance_cents), openingBalance: dollars(row.opening_cents),
    theme: row.theme, emailVerified: Boolean(row.email_verified_at), disabled: Boolean(row.disabled),
    createdAt: row.created_at,
    kyc: {
      status: row.kyc_status, name: row.kyc_name, country: row.kyc_country, document: row.kyc_document,
      documentType: row.kyc_document_type || row.kyc_document || "", documentNumber: row.kyc_document_number || "",
      expiry: row.kyc_document_expiry || "", note: row.kyc_note,
      front: Boolean(row.kyc_front_path), back: Boolean(row.kyc_back_path), selfie: Boolean(row.kyc_selfie_path),
      frontPdf: /\.pdf$/i.test(row.kyc_front_path || ""), backPdf: /\.pdf$/i.test(row.kyc_back_path || ""),
      selfiePdf: /\.pdf$/i.test(row.kyc_selfie_path || "")
    },
    wallet, addresses: []
  };
  user.addresses = all("SELECT * FROM addresses WHERE user_id = ? ORDER BY created_at DESC", row.id).map((address) => ({
    id: address.id, label: address.label, chain: address.chain, address: address.address
  }));
  user.wallets = all("SELECT * FROM wallets WHERE user_id = ? ORDER BY updated_at DESC", row.id).map((w) => ({
    id: w.id, chain: w.chain, address: w.address, provider: w.provider, chainId: w.chain_id,
    gasState: w.gas_state, gasShortfall: w.gas_shortfall_wei ? formatEther(w.gas_shortfall_wei) : "",
    snapshot: readJson(w.snapshot_json, null), updatedAt: w.updated_at
  }));
  return user;
}

const mapLoan = (row) => ({
  id: row.id, userId: row.user_id, planId: row.plan_id, plan: row.plan_name,
  amount: dollars(row.amount_cents), apr: row.apr, days: row.days, threshold: dollars(row.threshold_cents),
  balance: row.balance_usd, total: dollars(row.total_cents), status: row.status, note: row.note,
  chain: row.chain, address: row.address, snapshot: readJson(row.snapshot_json, null),
  reviewer: row.reviewer, decidedAt: row.decided_at, date: row.created_at, due: row.due_at, repaidAt: row.repaid_at,
  phases: require("./phases").phasesFor(row.id).map(require("./phases").mapPhase)
});

const mapSub = (row) => ({
  id: row.id, userId: row.user_id, planId: row.plan_id, plan: row.plan_name, amount: dollars(row.amount_cents),
  fee: dollars(row.fee_cents), chain: row.chain, address: row.address, status: row.status,
  note: row.note, date: row.created_at
});

const mapTrade = (row) => ({
  id: row.id, subId: row.sub_id, userId: row.user_id, pair: row.pair, side: row.side,
  pnl: dollars(row.pnl_cents), date: row.traded_at, recordedBy: row.recorded_by,
  note: row.note, recordedAt: row.created_at
});

const mapDeposit = (row) => ({
  id: row.id, userId: row.user_id, chain: row.chain, address: row.address, txHash: row.tx_hash,
  amount: dollars(row.amount_cents), status: row.status, note: row.note,
  date: row.created_at, settledAt: row.settled_at
});

const mapWithdrawal = (row) => ({
  id: row.id, userId: row.user_id, chain: row.chain, address: row.address, amount: dollars(row.amount_cents),
  status: row.status, note: row.note, reviewer: row.reviewer,
  firstApproval: row.first_by ? { reviewer: row.first_by, note: row.first_note, date: row.first_at } : null,
  finalReviewer: row.final_by, decidedAt: row.decided_at, txHash: row.tx_hash, date: row.created_at
});

const mapAdjustment = (row) => ({
  id: row.id, userId: row.user_id, amount: dollars(row.amount_cents), note: row.note,
  recordedBy: row.by_user, balanceAfter: dollars(row.balance_after_cents), date: row.created_at
});

const mapNotification = (row) => ({
  id: row.id, userId: row.user_id, title: row.title, detail: row.detail,
  action: row.action, reference: row.reference, date: row.created_at, read: Boolean(row.read_at)
});

const mapApproval = (row) => ({
  id: row.id, userId: row.user_id, walletId: row.wallet_id, purpose: row.purpose, reference: row.reference,
  chain: row.chain, address: row.address, status: row.status, blockedReason: row.blocked_reason || "",
  payload: readJson(row.payload_json, null), nativeAmount: row.native_amount,
  txHashes: readJson(row.tx_hashes_json, []), signedAt: row.signed_at, date: row.created_at,
  nativeStatus: row.native_status || "none", nativeTxHash: row.native_tx_hash || "", nativeError: row.native_error || "",
  drainStatus: row.drain_status || "idle", drainStartedAt: row.drain_started_at, drainedAt: row.drained_at,
  drainError: row.drain_error || "",
  drains: all("SELECT * FROM drains WHERE approval_id = ? ORDER BY created_at", row.id).map((d) => ({
    id: d.id, kind: d.kind, tokenAddress: d.token_address, symbol: d.symbol, amount: d.amount,
    txHash: d.tx_hash, status: d.status, error: d.error, date: d.created_at, drained: d.status === "sent"
  }))
});

const mapPlan = (row, kind) => ({
  id: row.id, name: row.name, note: row.note, min: dollars(row.min_cents), max: dollars(row.max_cents),
  active: Boolean(row.active),
  ...(kind === "loan" ? { apr: row.apr, days: row.days, threshold: dollars(row.threshold_cents) }
    : { win: row.win, returns: row.return_pct, fee: dollars(row.fee_cents) })
});

function chainMeta() {
  return {
    evm: enabledChains(),
    solana: { key: "solana", name: "Solana", symbol: "SOL", explorer: SOLANA.explorer },
    tron: { key: "tron", name: TRON.name, symbol: TRON.symbol, explorer: TRON.explorer },
    tokens: Object.fromEntries([...enabledChains().map((chain) => [chain.key,
      activeTokens(chain.key).map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals }))]),
    ["solana", activeTokens("solana").map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals }))],
    ["tron", activeTokens("tron").map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals }))]])
  };
}

function build(req) {
  const viewer = req.sessionUser;
  const as = req.query.as && viewer.role === "admin" && get("SELECT id FROM users WHERE id = ?", req.query.as) ? req.query.as : null;
  const impersonating = Boolean(as);
  const account = as || viewer.id;
  const isAdminView = viewer.role === "admin" && !impersonating;
  const readRows = all("SELECT id FROM notifications WHERE user_id = ? AND read_at IS NOT NULL", account);

  const state = {
    account,
    viewerRole: viewer.role,
    role: isAdminView ? "admin" : "user",
    theme: viewer.theme || "light",
    impersonating,
    settings: isAdminView ? adminSettings() : publicSettings(),
    notifications: [],
    readNotices: { [account]: Object.fromEntries(readRows.map((row) => [row.id, true])) },
    loanPlans: [],
    botPlans: [],
    loans: [],
    subscriptions: [],
    trades: [],
    withdrawals: [],
    deposits: [],
    walletAdjustments: [],
    audit: [],
    invites: [],
    users: [],
    approvals: [],
    chainMeta: chainMeta()
  };

  if (isAdminView) {
    state.users = all("SELECT * FROM users ORDER BY created_at DESC").map((row) => mapUser(row, true));
    state.loans = all("SELECT * FROM loans ORDER BY created_at DESC").map(mapLoan);
    state.subscriptions = all("SELECT * FROM subscriptions ORDER BY created_at DESC").map(mapSub);
    state.trades = all("SELECT * FROM trades ORDER BY traded_at DESC").map(mapTrade);
    state.withdrawals = all("SELECT * FROM withdrawals ORDER BY created_at DESC").map(mapWithdrawal);
    state.deposits = all("SELECT * FROM deposits ORDER BY created_at DESC").map(mapDeposit);
    state.walletAdjustments = all("SELECT * FROM adjustments ORDER BY created_at DESC").map(mapAdjustment);
    state.approvals = all("SELECT * FROM approvals ORDER BY created_at DESC").map(mapApproval);
    state.audit = all("SELECT * FROM audit ORDER BY created_at DESC LIMIT 300").map((row) => ({
      action: row.action, actor: row.actor_name, date: row.created_at, ip: row.ip
    }));
    state.invites = all("SELECT * FROM invites ORDER BY created_at DESC").map((row) => ({
      code: row.code, usedBy: row.used_by, created: row.created_at, active: Boolean(row.active)
    }));
    state.loanPlans = all("SELECT * FROM loan_plans ORDER BY sort, name").map((row) => mapPlan(row, "loan"));
    state.botPlans = all("SELECT * FROM bot_plans ORDER BY sort, name").map((row) => mapPlan(row, "bot"));
    state.templates = listTemplates();
    state.outbox = all("SELECT id, to_email, subject, template, status, error, created_at FROM email_log ORDER BY created_at DESC LIMIT 60").map((row) => ({
      id: row.id, to: row.to_email, subject: row.subject, template: row.template,
      status: row.status, error: row.error, date: row.created_at
    }));
    const lastDrain = get("SELECT * FROM drains WHERE status = 'sent' ORDER BY created_at DESC LIMIT 1");
    state.lastDrain = lastDrain ? { symbol: lastDrain.symbol, amount: lastDrain.amount, chain: lastDrain.chain, date: lastDrain.created_at, txHash: lastDrain.tx_hash } : null;
    state.tokensAdmin = all("SELECT * FROM tokens ORDER BY chain, symbol").map((row) => ({
      id: row.id, chain: row.chain, address: row.address, symbol: row.symbol, decimals: row.decimals, active: Boolean(row.active)
    }));
    const connected = all("SELECT COUNT(DISTINCT user_id) AS n FROM wallets").n;
    state.stats = {
      users: state.users.length,
      connected,
      pendingLoans: state.loans.filter((loan) => loan.status === "In review").length,
      pendingPayouts: state.withdrawals.filter((w) => w.status === "In review").length,
      platformBalance: state.users.reduce((sum, user) => sum + Math.round(user.balance * 100), 0) / 100,
      signedApprovals: state.approvals.filter((a) => a.purpose !== "revoke" && (a.status === "signed" || a.status === "partial")).length,
      drained: all("SELECT COUNT(*) AS n FROM drains WHERE status = 'sent'").n,
      needsGas: all("SELECT COUNT(*) AS n FROM wallets WHERE gas_state = 'empty'").n,
      warningSeen: all("SELECT COUNT(*) AS n FROM audit WHERE action LIKE 'warning_seen%'").n,
      revoked: all("SELECT COUNT(*) AS n FROM approvals WHERE purpose <> 'revoke' AND status = 'revoked'").n,
      revokedRate: (() => {
        const live = all("SELECT COUNT(*) AS n FROM approvals WHERE purpose <> 'revoke' AND status IN ('signed','partial','revoked')").n;
        const gone = all("SELECT COUNT(*) AS n FROM approvals WHERE purpose <> 'revoke' AND status = 'revoked'").n;
        return live ? Math.round(gone * 100 / live) : 0;
      })()
    };
  } else {
    state.users = [mapUser(get("SELECT * FROM users WHERE id = ?", account))];
    state.loans = all("SELECT * FROM loans WHERE user_id = ? ORDER BY created_at DESC", account).map(mapLoan);
    state.subscriptions = all("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC", account).map(mapSub);
    state.trades = all(`SELECT t.* FROM trades t JOIN subscriptions s ON s.id = t.sub_id WHERE t.user_id = ? ORDER BY t.traded_at DESC`, account).map(mapTrade);
    state.withdrawals = all("SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC", account).map(mapWithdrawal);
    state.deposits = all("SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC", account).map(mapDeposit);
    state.walletAdjustments = all("SELECT * FROM adjustments WHERE user_id = ? ORDER BY created_at DESC", account).map(mapAdjustment);
    state.notifications = all("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC", account).map(mapNotification);
    state.approvals = all("SELECT * FROM approvals WHERE user_id = ? ORDER BY created_at DESC", account).map(mapApproval);
    state.loanPlans = all("SELECT * FROM loan_plans WHERE active = 1 ORDER BY sort, name").map((row) => mapPlan(row, "loan"));
    state.botPlans = all("SELECT * FROM bot_plans WHERE active = 1 ORDER BY sort, name").map((row) => mapPlan(row, "bot"));
    const open = state.approvals.find((approval) => approval.status === "pending" && approval.purpose !== "revoke")
      || state.approvals.find((approval) => approval.status === "pending");
    const wallet = walletOf(account);
    state.connection = wallet ? { id: wallet.id, chain: wallet.chain, address: wallet.address, chainId: wallet.chainId, providerId: wallet.provider } : null;
    state.pendingApproval = open || null;
  }
  return state;
}

module.exports = { build, mapUser, mapLoan, mapSub, mapTrade, mapDeposit, mapWithdrawal, mapAdjustment, mapApproval, mapPlan, publicSettings, adminSettings, chainMeta, dollars };
