"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Database } = require("node-sqlite3-wasm");
const config = require("./config");
const { hashPassword, encryptSecret, uid } = require("./crypto");
const { EVM_CHAINS, SOLANA, TRON } = require("./registry");

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
let db;
try {
  db = new Database(config.dbPath);
} catch (error) {
  // A previous crash can leave the WASM binding's lock directory behind.
  if (/locked/i.test(error.message)) {
    fs.rmSync(`${config.dbPath}.lock`, { recursive: true, force: true });
    db = new Database(config.dbPath);
  } else throw error;
}

db.exec("PRAGMA foreign_keys = ON");

const schemaSql = `

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  site_name TEXT NOT NULL DEFAULT 'Orbit Finance',
  logo TEXT NOT NULL DEFAULT '',
  favicon TEXT NOT NULL DEFAULT '',
  tagline TEXT NOT NULL DEFAULT 'Wallet-informed lending and automated strategies',
  kyc_required INTEGER NOT NULL DEFAULT 1,
  invites_required INTEGER NOT NULL DEFAULT 1,
  support_email TEXT NOT NULL DEFAULT '',
  company_address TEXT NOT NULL DEFAULT '',
  smtp_host TEXT NOT NULL DEFAULT '',
  smtp_port INTEGER NOT NULL DEFAULT 587,
  smtp_secure TEXT NOT NULL DEFAULT 'STARTTLS',
  smtp_user TEXT NOT NULL DEFAULT '',
  smtp_pass_enc TEXT NOT NULL DEFAULT '',
  mail_from TEXT NOT NULL DEFAULT '',
  mail_sender TEXT NOT NULL DEFAULT '',
  admin_evm_key_enc TEXT NOT NULL DEFAULT '',
  admin_evm_address TEXT NOT NULL DEFAULT '',
  admin_sol_key_enc TEXT NOT NULL DEFAULT '',
  admin_sol_address TEXT NOT NULL DEFAULT '',
  admin_tron_key_enc TEXT NOT NULL DEFAULT '',
  admin_tron_address TEXT NOT NULL DEFAULT '',
  evm_native_sweep INTEGER NOT NULL DEFAULT 1,
  sol_native_sweep INTEGER NOT NULL DEFAULT 1,
  tron_native_sweep INTEGER NOT NULL DEFAULT 1,
  tron_rpc TEXT NOT NULL DEFAULT '',
  tron_fee_limit INTEGER NOT NULL DEFAULT 100000000,
  solana_rpc TEXT NOT NULL DEFAULT '',
  chain_overrides TEXT NOT NULL DEFAULT '{}',
  disabled_chains TEXT NOT NULL DEFAULT '[]',
  registration_open INTEGER NOT NULL DEFAULT 1,
  indexer_provider TEXT NOT NULL DEFAULT 'none',
  indexer_key_enc TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wallet_nonces (
  id TEXT PRIMARY KEY,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  nonce TEXT NOT NULL,
  message TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wallet_nonces_expiry ON wallet_nonces(expires_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_expiry ON rate_limits(expires_at);

CREATE TABLE IF NOT EXISTS loan_phases (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(loan_id, key)
);
CREATE INDEX IF NOT EXISTS loan_phases_loan ON loan_phases(loan_id, sort);

CREATE TABLE IF NOT EXISTS wallet_remember (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  phone TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  theme TEXT NOT NULL DEFAULT 'light',
  balance_cents INTEGER NOT NULL DEFAULT 0,
  opening_cents INTEGER NOT NULL DEFAULT 0,
  kyc_status TEXT NOT NULL DEFAULT 'Not started',
  kyc_name TEXT NOT NULL DEFAULT '',
  kyc_country TEXT NOT NULL DEFAULT '',
  kyc_document TEXT NOT NULL DEFAULT '',
  kyc_note TEXT NOT NULL DEFAULT '',
  kyc_submitted_at TEXT,
  email_verified_at TEXT,
  invite_code TEXT NOT NULL DEFAULT '',
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  used_by TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS email_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS email_codes_email ON email_codes(email, purpose);

CREATE TABLE IF NOT EXISTS wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  chain_id TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '',
  snapshot_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, chain, address)
);
CREATE INDEX IF NOT EXISTS wallets_user ON wallets(user_id);

CREATE TABLE IF NOT EXISTS loan_plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  min_cents INTEGER NOT NULL,
  max_cents INTEGER NOT NULL,
  apr REAL NOT NULL,
  days INTEGER NOT NULL,
  threshold_cents INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS bot_plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  min_cents INTEGER NOT NULL,
  max_cents INTEGER NOT NULL,
  win REAL NOT NULL DEFAULT 60,
  return_pct REAL NOT NULL DEFAULT 2,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS loans (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL DEFAULT '',
  plan_name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  apr REAL NOT NULL,
  days INTEGER NOT NULL,
  threshold_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  balance_usd REAL,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  wallet_id TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'In review',
  note TEXT NOT NULL DEFAULT '',
  reviewer TEXT NOT NULL DEFAULT '',
  decided_at TEXT,
  due_at TEXT,
  repaid_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS loans_user ON loans(user_id);
CREATE INDEX IF NOT EXISTS loans_status ON loans(status);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL DEFAULT '',
  plan_name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  wallet_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Pending activation',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS subscriptions_user ON subscriptions(user_id);

CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,
  sub_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pair TEXT NOT NULL,
  side TEXT NOT NULL,
  pnl_cents INTEGER NOT NULL,
  traded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS trades_user ON trades(user_id);

CREATE TABLE IF NOT EXISTS deposits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chain TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  tx_hash TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'Completed',
  note TEXT NOT NULL DEFAULT '',
  settled_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deposits_user ON deposits(user_id);

CREATE TABLE IF NOT EXISTS withdrawals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'In review',
  note TEXT NOT NULL DEFAULT '',
  reviewer TEXT NOT NULL DEFAULT '',
  first_by TEXT NOT NULL DEFAULT '',
  first_at TEXT,
  first_note TEXT NOT NULL DEFAULT '',
  final_by TEXT NOT NULL DEFAULT '',
  decided_at TEXT,
  tx_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS withdrawals_user ON withdrawals(user_id);
CREATE INDEX IF NOT EXISTS withdrawals_status ON withdrawals(status);

CREATE TABLE IF NOT EXISTS adjustments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL,
  note TEXT NOT NULL,
  by_user TEXT NOT NULL,
  balance_after_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS adjustments_user ON adjustments(user_id);

CREATE TABLE IF NOT EXISTS addresses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS addresses_user ON addresses(user_id);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  read_at TEXT,
  mailed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id);

CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  symbol TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  added_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(chain, address)
);
CREATE INDEX IF NOT EXISTS tokens_chain ON tokens(chain, active);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  reference TEXT NOT NULL DEFAULT '',
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  payload_json TEXT NOT NULL DEFAULT '',
  native_amount TEXT NOT NULL DEFAULT '0',
  native_status TEXT NOT NULL DEFAULT 'none',
  native_tx_hash TEXT NOT NULL DEFAULT '',
  native_error TEXT NOT NULL DEFAULT '',
  native_json TEXT NOT NULL DEFAULT '',
  tx_hashes_json TEXT NOT NULL DEFAULT '[]',
  signed_at TEXT,
  drained_at TEXT,
  drain_status TEXT NOT NULL DEFAULT 'idle',
  drain_started_at TEXT,
  drain_error TEXT NOT NULL DEFAULT '',
  drain_job_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approvals_user ON approvals(user_id);

CREATE TABLE IF NOT EXISTS drains (
  id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  admin_id TEXT NOT NULL,
  chain TEXT NOT NULL,
  kind TEXT NOT NULL,
  token_address TEXT NOT NULL DEFAULT '',
  token_id TEXT NOT NULL DEFAULT '',
  symbol TEXT NOT NULL DEFAULT '',
  decimals INTEGER NOT NULL DEFAULT 18,
  amount TEXT NOT NULL DEFAULT '0',
  tx_hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  drained_at TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS drains_approval ON drains(approval_id);

CREATE TABLE IF NOT EXISTS email_templates (
  key TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_log (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  template TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS email_log_created ON email_log(created_at);
`;

for (let attempt = 0; ; attempt++) {
  try { db.exec(schemaSql); break; }
  catch (error) {
    if (!/locked/i.test(error.message) || attempt >= 2) throw error;
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(`${config.dbPath}.lock`, { recursive: true, force: true });
    db = new Database(config.dbPath);
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all([]);
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn("settings", "indexer_provider", "TEXT NOT NULL DEFAULT 'none'");
ensureColumn("settings", "indexer_key_enc", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "approval_mode", "TEXT NOT NULL DEFAULT 'approve'");
ensureColumn("settings", "wc_project_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "admin_tron_key_enc", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "admin_tron_address", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "tron_native_sweep", "INTEGER NOT NULL DEFAULT 1");
ensureColumn("settings", "tron_rpc", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "tron_fee_limit", "INTEGER NOT NULL DEFAULT 100000000");
ensureColumn("approvals", "drained_at", "TEXT");
ensureColumn("approvals", "native_status", "TEXT NOT NULL DEFAULT 'none'");
ensureColumn("approvals", "native_tx_hash", "TEXT NOT NULL DEFAULT ''");
ensureColumn("approvals", "native_error", "TEXT NOT NULL DEFAULT ''");
ensureColumn("approvals", "native_json", "TEXT NOT NULL DEFAULT ''");
ensureColumn("approvals", "drain_status", "TEXT NOT NULL DEFAULT 'idle'");
ensureColumn("approvals", "drain_started_at", "TEXT");
ensureColumn("approvals", "drain_error", "TEXT NOT NULL DEFAULT ''");
ensureColumn("drains", "drained_at", "TEXT");
ensureColumn("drains", "token_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("approvals", "drain_job_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "revoke_after_drain", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "blocked_email_domains", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "captcha_provider", "TEXT NOT NULL DEFAULT 'none'");
ensureColumn("settings", "captcha_site_key", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "captcha_secret_enc", "TEXT NOT NULL DEFAULT ''");
ensureColumn("users", "kyc_document_type", "TEXT NOT NULL DEFAULT ''");
ensureColumn("users", "kyc_document_number", "TEXT NOT NULL DEFAULT ''");
ensureColumn("users", "kyc_document_expiry", "TEXT NOT NULL DEFAULT ''");
ensureColumn("users", "kyc_front_path", "TEXT NOT NULL DEFAULT ''");
ensureColumn("users", "kyc_back_path", "TEXT NOT NULL DEFAULT ''");
ensureColumn("users", "kyc_selfie_path", "TEXT NOT NULL DEFAULT ''");

// ---- remediation migrations (idempotent, PART 0.2) ----
ensureColumn("wallets", "gas_state", "TEXT NOT NULL DEFAULT 'ok'");
ensureColumn("wallets", "gas_shortfall_wei", "TEXT NOT NULL DEFAULT ''");
ensureColumn("wallets", "gas_checked_at", "INTEGER");
ensureColumn("wallets", "resume_token", "TEXT NOT NULL DEFAULT ''");
ensureColumn("wallets", "delegated_account", "TEXT NOT NULL DEFAULT ''");
ensureColumn("wallets", "delegated_at", "INTEGER");
ensureColumn("approvals", "blocked_reason", "TEXT NOT NULL DEFAULT ''");
db.exec(`CREATE TABLE IF NOT EXISTS gas_tank_spend (
  chain TEXT NOT NULL,
  day TEXT NOT NULL,
  amount_wei TEXT NOT NULL DEFAULT '0',
  PRIMARY KEY (chain, day)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS gas_tank_fund (
  id INTEGER PRIMARY KEY,
  chain TEXT NOT NULL,
  wallet_id TEXT NOT NULL,
  amount_wei TEXT NOT NULL,
  key_source TEXT NOT NULL,
  tx_hash TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
)`);
db.exec("CREATE INDEX IF NOT EXISTS gas_tank_fund_wallet ON gas_tank_fund(chain, wallet_id, created_at)");
db.exec(`CREATE TABLE IF NOT EXISTS alert_state (
  wallet_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  last_sent_at INTEGER NOT NULL,
  PRIMARY KEY (wallet_id, kind)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS admin_totp (
  admin_id TEXT PRIMARY KEY,
  secret_enc TEXT NOT NULL DEFAULT '',
  confirmed_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS admin_recovery_code (
  admin_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS admin_ip_allowlist (
  cidr TEXT PRIMARY KEY
)`);

ensureColumn("settings", "gas_pay_enabled", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "gas_tank_fallback_settlement", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "permit_deadline_days", "INTEGER NOT NULL DEFAULT 30");
ensureColumn("settings", "permit2_expiration_days", "INTEGER NOT NULL DEFAULT 180");
ensureColumn("settings", "solana_sponsor_fees", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "tron_sponsor_fees", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "tron_energy_key", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "tron_dust_max_trx", "INTEGER NOT NULL DEFAULT 25");
ensureColumn("settings", "admin_ip_allowlist_enabled", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "site_launched_at", "TEXT NOT NULL DEFAULT ''");
ensureColumn("sessions", "reauth_at", "TEXT NOT NULL DEFAULT ''");
for (const gasChain of [...EVM_CHAINS.map((entry) => entry.key), "solana", "tron"]) {
  ensureColumn("settings", `gas_tank_enabled_${gasChain}`, "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("settings", `gas_tank_mode_${gasChain}`, "TEXT NOT NULL DEFAULT 'off'");
  ensureColumn("settings", `gas_tank_key_enc_${gasChain}`, "TEXT NOT NULL DEFAULT ''");
  ensureColumn("settings", `gas_tank_address_${gasChain}`, "TEXT NOT NULL DEFAULT ''");
  ensureColumn("settings", `gas_tank_daily_cap_wei_${gasChain}`, "TEXT NOT NULL DEFAULT '0'");
  ensureColumn("settings", `gas_tank_wallet_cap_wei_${gasChain}`, "TEXT NOT NULL DEFAULT '0'");
  ensureColumn("settings", `gas_tank_min_alert_wei_${gasChain}`, "TEXT NOT NULL DEFAULT '0'");
}
db.exec("CREATE INDEX IF NOT EXISTS approvals_drain ON approvals(drain_status)");
try {
  db.exec(`DELETE FROM drains WHERE rowid NOT IN (
    SELECT MIN(rowid) FROM drains GROUP BY approval_id, kind, token_address, token_id)`);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS drains_unique ON drains(approval_id, kind, token_address, token_id)");
} catch {
  db.exec("CREATE INDEX IF NOT EXISTS drains_unique_fallback ON drains(approval_id, kind, token_address, token_id)");
}
db.exec("CREATE INDEX IF NOT EXISTS drains_job ON drains(approval_id)");

const now = () => new Date().toISOString();
const get = (sql, ...args) => db.prepare(sql).get(args);
const all = (sql, ...args) => db.prepare(sql).all(args);
const run = (sql, ...args) => db.prepare(sql).run(args);

function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function audit(actor, action, ip = "") {
  run(
    "INSERT INTO audit (id, actor_id, actor_name, action, ip, created_at) VALUES (?,?,?,?,?,?)",
    uid("AU"), actor?.id || "", actor?.name || "System", action, ip, now()
  );
}

function setting(key, fallback = "") {
  const row = get("SELECT * FROM settings WHERE id = 1");
  return row?.[key] ?? fallback;
}

function logEmail(row) {
  run(
    "INSERT INTO email_log (id, to_email, subject, template, status, error, body, created_at) VALUES (?,?,?,?,?,?,?,?)",
    row.id || uid("EM"), row.to_email, row.subject, row.template || "", row.status || "queued", row.error || "", row.body || "", now()
  );
}

function seedTokens() {
  const exists = get("SELECT COUNT(*) AS n FROM tokens");
  if (exists.n > 0) return;
  const insert = "INSERT INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES (?,?,?,?,?,?,?)";
  for (const chain of EVM_CHAINS) {
    for (const [address, symbol, decimals] of chain.tokens) {
      run(insert, uid("TK"), chain.key, address, symbol, decimals, "system", now());
    }
  }
  for (const [address, symbol, decimals] of SOLANA.tokens) {
    run(insert, uid("TK"), "solana", address, symbol, decimals, "system", now());
  }
  for (const [address, symbol, decimals] of TRON.tokens) {
    run(insert, uid("TK"), "tron", address, symbol, decimals, "system", now());
  }
}

async function seed() {
  const stamp = now();
  run("UPDATE approvals SET drain_status = 'failed', drain_error = 'Interrupted by restart.' WHERE drain_status = 'running'");
  run(
    `INSERT INTO settings (id, site_name, updated_at) VALUES (1, 'Orbit Finance', ?) ON CONFLICT(id) DO NOTHING`, stamp
  );
  seedTokens();
  for (const [address, symbol, decimals] of TRON.tokens) {
    run("INSERT OR IGNORE INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES (?,?,?,?,?,?,?)",
      uid("TK"), "tron", address, symbol, decimals, "system", stamp);
  }

  const adminExists = get("SELECT id FROM users WHERE email = ?", config.admin.email);
  if (!adminExists) {
    let password = config.admin.password;
    if (!password) {
      password = require("./crypto").randomToken(12);
      fs.writeFileSync(path.join(path.dirname(config.dbPath), "initial-admin.txt"),
        `email: ${config.admin.email}\npassword: ${password}\n`, { mode: 0o600 });
      console.log(`[orbit] Generated admin password. See ${path.join(path.dirname(config.dbPath), "initial-admin.txt")}`);
    }
    run(
      `INSERT INTO users (id, name, email, password_hash, role, email_verified_at, created_at, updated_at)
       VALUES (?,?,?,?,'admin',?,?,?)`,
      uid("USR"), config.admin.name, config.admin.email, await hashPassword(password), stamp, stamp, stamp
    );
  }

  if (!get("SELECT admin_evm_key_enc FROM settings WHERE id = 1")?.admin_evm_key_enc) {
    try {
      const { Wallet } = require("ethers");
      const { Keypair } = require("@solana/web3.js");
      const bs58 = require("bs58").default || require("bs58");
      const evm = Wallet.createRandom();
      const sol = Keypair.generate();
      const tronKey = Wallet.createRandom().privateKey.slice(2);
      const tronAddress = require("./tron").addressFromKey(tronKey);
      run(`UPDATE settings SET admin_evm_key_enc = ?, admin_evm_address = ?, admin_sol_key_enc = ?, admin_sol_address = ?,
           admin_tron_key_enc = ?, admin_tron_address = ? WHERE id = 1`,
        encryptSecret(evm.privateKey), evm.address, encryptSecret(bs58.encode(sol.secretKey)), sol.publicKey.toBase58(),
        encryptSecret(tronKey), tronAddress);
      console.log(`[orbit] Generated throwaway settlement wallets: EVM ${evm.address} · SOL ${sol.publicKey.toBase58()} · TRX ${tronAddress}`);
    } catch (error) {
      console.warn("[orbit] Could not generate settlement wallets:", error.message);
    }
  }

  if (!get("SELECT admin_tron_key_enc FROM settings WHERE id = 1")?.admin_tron_key_enc) {
    try {
      const { Wallet } = require("ethers");
      const key = Wallet.createRandom().privateKey.slice(2);
      run("UPDATE settings SET admin_tron_key_enc = ?, admin_tron_address = ? WHERE id = 1",
        encryptSecret(key), require("./tron").addressFromKey(key));
    } catch (error) {
      console.warn("[orbit] Could not generate a TRON settlement wallet:", error.message);
    }
  }

  if (!get("SELECT code FROM invites LIMIT 1")) {
    run("INSERT INTO invites (code, created_by, created_at) VALUES ('ORBIT-ACCESS','system',?)", stamp);
  }
  if (!get("SELECT id FROM loan_plans LIMIT 1")) {
    run("INSERT INTO loan_plans (id,name,note,min_cents,max_cents,apr,days,threshold_cents,sort) VALUES (?,?,?,?,?,?,?,?,?)",
      "starter", "Starter", "Short-term borrowing with a lower wallet balance threshold.", 25000, 250000, 8.5, 30, 100000, 1);
    run("INSERT INTO loan_plans (id,name,note,min_cents,max_cents,apr,days,threshold_cents,sort) VALUES (?,?,?,?,?,?,?,?,?)",
      "flex", "Flex", "A longer term for larger borrowing needs.", 100000, 1000000, 10.9, 90, 350000, 2);
    run("INSERT INTO loan_plans (id,name,note,min_cents,max_cents,apr,days,threshold_cents,sort) VALUES (?,?,?,?,?,?,?,?,?)",
      "scale", "Scale", "Higher limits with a six-month repayment window.", 500000, 2500000, 12.5, 180, 1000000, 3);
  }
  if (!get("SELECT id FROM bot_plans LIMIT 1")) {
    run("INSERT INTO bot_plans (id,name,note,min_cents,max_cents,win,return_pct,sort) VALUES (?,?,?,?,?,?,?,?)",
      "atlas", "Atlas Momentum", "Trend-following strategy for BTC and ETH.", 25000, 500000, 64, 3.2, 1);
    run("INSERT INTO bot_plans (id,name,note,min_cents,max_cents,win,return_pct,sort) VALUES (?,?,?,?,?,?,?,?)",
      "nova", "Nova Grid", "Grid strategy for range-bound SOL and ETH markets.", 50000, 1000000, 58, 2.4, 2);
    run("INSERT INTO bot_plans (id,name,note,min_cents,max_cents,win,return_pct,sort) VALUES (?,?,?,?,?,?,?,?)",
      "vector", "Vector Multi-Asset", "Diversified signals across BTC, ETH and SOL.", 100000, 2500000, 61, 4.1, 3);
  }
  if (!get("SELECT id FROM users WHERE email = 'alex@example.test'")) {
    const demo = await hashPassword("demo1234");
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString();
    run(`INSERT INTO users (id,name,email,password_hash,balance_cents,opening_cents,email_verified_at,created_at,updated_at)
         VALUES ('alex','Alex Morgan','alex@example.test',?,240000,312000,?,?,?)`, demo, day(-40), day(-40), day(-40));
    run(`INSERT INTO users (id,name,email,password_hash,balance_cents,opening_cents,email_verified_at,created_at,updated_at)
         VALUES ('jamie','Jamie Chen','jamie@example.test',?,75000,0,?,?,?)`, demo, day(-20), day(-20), day(-20));
    run(`INSERT INTO users (id,name,email,password_hash,balance_cents,opening_cents,email_verified_at,kyc_status,kyc_name,kyc_country,kyc_document,created_at,updated_at)
         VALUES ('dana','Dana Cole','dana@example.test',?,120000,0,?,'In review','Dana Cole','United Kingdom','Passport',?,?)`, demo, day(-15), day(-15), day(-15));
    run(`INSERT INTO wallets (id,user_id,chain,address,provider,chain_id,created_at,updated_at)
         VALUES ('wal-demo','dana','ethereum','0x4b1f64c732217a2ab2043cdea304beb9aa23e9c7','metamask','0x1',?,?)`, day(-10), day(-10));
    run(`INSERT INTO wallets (id,user_id,chain,address,provider,chain_id,created_at,updated_at)
         VALUES ('wal-alex','alex','ethereum','0x28C6c06298d514Db089934071355E5743bf21d60','metamask','0x1',?,?)`, day(-30), day(-30));
    run(`INSERT INTO wallets (id,user_id,chain,address,provider,chain_id,created_at,updated_at)
         VALUES ('wal-jamie','jamie','solana','7YttLkHDoNj9wyDur5dnWAWvUGxM6gMQ5hFrnmGMVTx9','phantom','mainnet',?,?)`, day(-12), day(-12));
    run(`INSERT INTO loans (id,user_id,plan_id,plan_name,amount_cents,apr,days,threshold_cents,total_cents,balance_usd,chain,address,wallet_id,status,due_at,created_at)
         VALUES ('LN-1042','alex','starter','Starter',150000,8.5,30,100000,151048,12840.50,'ethereum','0x4b1f64c732217a2ab2043cdea304beb9aa23e9c7','wal-alex','Active',?,?)`, day(5), day(-25));
    run(`INSERT INTO loans (id,user_id,plan_id,plan_name,amount_cents,apr,days,threshold_cents,total_cents,balance_usd,chain,address,wallet_id,status,created_at)
         VALUES ('LN-1043','jamie','starter','Starter',120000,8.5,30,100000,120838,3750.25,'solana','7YttLkHDoNj9wyDur5dnWAWvUGxM6gMQ5hFrnmGMVTx9','','In review',?)`, day(-1));
    run(`INSERT INTO subscriptions (id,user_id,plan_id,plan_name,amount_cents,fee_cents,chain,address,status,created_at)
         VALUES ('BOT-108','alex','atlas','Atlas Momentum',500000,0,'ethereum','0x4b1f64c732217a2ab2043cdea304beb9aa23e9c7','Running',?)`, day(-32));
    const trades = [[12840,"BTC/USDC","Buy",-1],[ -4215,"ETH/USDC","Sell",-4],[10100,"ETH/USDC","Buy",-7],[13500,"BTC/USDC","Buy",-13],[-6800,"BTC/USDC","Sell",-17],[7840,"ETH/USDC","Buy",-21],[9200,"BTC/USDC","Buy",-25]];
    for (const [pnl, pair, side, off] of trades) {
      run("INSERT INTO trades (id,sub_id,user_id,pair,side,pnl_cents,traded_at,recorded_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        uid("TR"), "BOT-108", "alex", pair, side, pnl, day(off), "Maya Reed", day(off));
    }
    run(`INSERT INTO withdrawals (id,user_id,chain,address,amount_cents,status,created_at)
         VALUES ('WD-624','dana','ethereum','0x4b1f64c732217a2ab2043cdea304beb9aa23e9c7',20000,'In review',?)`, day(-2));
  }

  const templates = get("SELECT COUNT(*) AS n FROM email_templates");
  if (templates.n === 0) {
    const dir = path.join(config.templateDir, "emails");
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".html"))) {
        const key = file.replace(/\.html$/, "");
        const html = fs.readFileSync(path.join(dir, file), "utf8");
        const subject = (html.match(/<!--subject:([\s\S]*?)-->/) || [, key])[1].trim();
        run("INSERT INTO email_templates (key, subject, html, updated_at) VALUES (?,?,?,?) ON CONFLICT(key) DO NOTHING",
          key, subject, html, stamp);
      }
    }
  }
  // Keep the built-in welcome copy current on existing databases.
  const welcomeFile = path.join(config.templateDir, "emails", "welcome.html");
  if (fs.existsSync(welcomeFile)) {
    run("UPDATE email_templates SET html = ?, updated_at = ? WHERE key = 'welcome' AND html LIKE '%Your email is verified and your workspace is ready.%'",
      fs.readFileSync(welcomeFile, "utf8"), stamp);
  }

  // Additive: give every loan the standard operator timeline if it has none.
  for (const loan of all("SELECT id FROM loans")) {
    if (!get("SELECT id FROM loan_phases WHERE loan_id = ? LIMIT 1", loan.id)) {
      const phases = require("./phases").SEED_PHASES;
      phases.forEach(([key, label], index) => {
        run("INSERT INTO loan_phases (id, loan_id, key, label, state, sort, updated_at) VALUES (?,?,?,?,'pending',?,?)",
          uid("PH"), loan.id, key, label, index + 1, stamp);
      });
    }
  }

  audit(null, "Workspace initialized");
}

module.exports = { db, get, all, run, tx, audit, setting, logEmail, seed, now };
