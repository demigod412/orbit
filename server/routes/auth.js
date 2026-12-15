"use strict";

const express = require("express");
const { ethers } = require("ethers");
const nacl = require("tweetnacl");
const bs58 = require("bs58").default || require("bs58");
const { get, run, setting, audit } = require("../db");
const { hashPassword, verifyPassword, sha256, numericCode, uid, randomToken, decryptSecret } = require("../crypto");
const totp = require("../totp");
const { sendTemplate } = require("../mailer");
const { evmChain, chainLabel } = require("../registry");
const tron = require("../tron");
const sessions = require("../sessions");
const m = require("../middleware");
const config = require("../config");
const guard = require("../guard");

const router = express.Router();
const WALLET_SESSION_DAYS = 90;

function chainIdNumber(value) {
  const raw = String(value ?? "").trim();
  if (/^0x/i.test(raw)) {
    try { return Number(BigInt(raw)); } catch { return NaN; }
  }
  return Number(raw);
}

function resolveChain(body) {
  const raw = String(body.chain || "").toLowerCase();
  if (raw === "solana") return { key: "solana", id: "solana" };
  if (raw === "tron" || raw === "trx") return { key: "tron", id: "tron" };
  const direct = evmChain(raw);
  if (direct) return { key: direct.key, id: direct.id };
  const id = chainIdNumber(body.chainId);
  const chain = Number.isInteger(id) ? evmChain(id) : null;
  if (!chain) throw new Error("Unsupported network.");
  return { key: chain.key, id: chain.id };
}

function loginMessage(chain, id, address, nonce) {
  const host = new URL(config.origin).host;
  const label = chain === "solana" ? "Solana" : chain === "tron" ? "TRON" : chainLabel(chain);
  return `${host} wants you to sign in with your ${label} account:
${address}

Sign in to ${setting("site_name", "Orbit Finance")}. This signature proves wallet ownership and does not send a transaction.

URI: ${config.origin}/auth.html
Version: 1
Chain ID: ${chain === "solana" ? "solana:mainnet" : chain === "tron" ? "tron:mainnet" : id}
Nonce: ${nonce}
Issued At: ${new Date().toISOString()}`;
}

router.get("/wallet/nonce", m.wrap((req, res) => {
  const { key, id } = resolveChain(req.query);
  const address = m.addressFor(key, req.query.address);
  const wait = guard.nonceWait(address);
  if (wait) return guard.tooMany(res, wait);
  guard.nonceBump(address);
  const nonce = randomToken(12);
  const message = loginMessage(key, id, address, nonce);
  const stamp = new Date();
  run("DELETE FROM wallet_nonces WHERE address = ? AND chain = ? AND consumed_at IS NULL", address, key);
  // Remove this wallet's expired rows so the table cannot grow unbounded.
  run("DELETE FROM wallet_nonces WHERE expires_at < ?", stamp.toISOString());
  run("INSERT INTO wallet_nonces (id, chain, address, nonce, message, expires_at, created_at) VALUES (?,?,?,?,?,?,?)",
    uid("WN"), key, address, nonce, message, new Date(stamp.getTime() + 5 * 60000).toISOString(), stamp.toISOString());
  res.setHeader("Cache-Control", "no-store");
  res.json({ nonce, message, address, chain: key });
}));

// Smart-contract wallets (Safe, account-abstraction) return an EIP-1271
// signature that does not recover to an EOA, so fall back to the contract.
const EIP1271_ABI = ["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"];
async function isValidContractSignature(key, address, message, signature) {
  try {
    const provider = new ethers.JsonRpcProvider(require("../chains").rpcFor(key), undefined, { staticNetwork: true });
    const contract = new ethers.Contract(address, EIP1271_ABI, provider);
    const magic = await Promise.race([
      contract.isValidSignature(ethers.hashMessage(message), signature),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 6000))
    ]);
    return magic === "0x1626ba7e";
  } catch { return false; }
}

function findWalletUser(chain, address) {
  if (chain === "solana" || chain === "tron") {
    return get(
      `SELECT u.*, w.id AS wallet_id FROM wallets w JOIN users u ON u.id = w.user_id
       WHERE w.chain = ? AND w.address = ? ORDER BY u.created_at LIMIT 1`, chain, address
    );
  }
  return get(
    `SELECT u.*, w.id AS wallet_id FROM wallets w JOIN users u ON u.id = w.user_id
     WHERE w.chain = ? AND w.address = ? COLLATE NOCASE ORDER BY u.created_at LIMIT 1`,
    chain, address
  );
}

async function createWalletUser(chain, address) {
  const id = uid("USR");
  const stamp = new Date().toISOString();
  const name = `Wallet ${address.slice(0, 6)}…${address.slice(-4)}`;
  const email = `${chain}-${address.toLowerCase()}@wallet.local`;
  run(`INSERT INTO users (id, name, email, password_hash, role, email_verified_at, created_at, updated_at)
       VALUES (?,?,?,?,'user',?,?,?)`,
    id, name, email, await hashPassword(randomToken(9)), stamp, stamp, stamp);
  run("INSERT INTO wallets (id, user_id, chain, address, provider, chain_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    uid("WAL"), id, chain, address, "wallet-auth", "", stamp, stamp);
  return get("SELECT * FROM users WHERE id = ?", id);
}

router.post("/wallet/verify", m.wrap(async (req, res) => {
  const { key } = resolveChain(req.body);
  const address = m.addressFor(key, req.body.address);
  const row = get(
    "SELECT * FROM wallet_nonces WHERE address = ? AND chain = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    address, key
  );
  if (!row) throw new Error("Request a new sign-in message.");
  if (new Date(row.expires_at) < new Date()) throw new Error("The sign-in message expired. Try again.");
  if (String(req.body.message || "") !== row.message) throw new Error("The sign-in message does not match.");
  const signature = String(req.body.signature || "");

  if (key === "solana") {
    let valid = false;
    try {
      const bytes = req.body.signatureEncoding === "base64" ? Buffer.from(signature, "base64") : bs58.decode(signature);
      valid = nacl.sign.detached.verify(
        Buffer.from(row.message, "utf8"),
        bytes,
        bs58.decode(address)
      );
    } catch { valid = false; }
    if (!valid) throw new Error("The Solana signature is not valid.");
  } else if (key === "tron") {
    if (!tron.verifyMessage(address, row.message, signature)) throw new Error("The TRON signature is not valid.");
  } else {
    let recovered = "";
    try { recovered = ethers.verifyMessage(row.message, signature); } catch { recovered = ""; }
    if ((!recovered || recovered.toLowerCase() !== address.toLowerCase())
      && !(await isValidContractSignature(key, address, row.message, signature))) {
      throw new Error("The EVM signature is not valid.");
    }
  }
  run("UPDATE wallet_nonces SET consumed_at = ? WHERE id = ?", new Date().toISOString(), row.id);

  let user = findWalletUser(key, address);
  if (!user) user = await createWalletUser(key, address);
  if (user.disabled) throw new Error("This account is disabled.");

  sessions.create(req, res, user.id, WALLET_SESSION_DAYS);
  run("DELETE FROM wallet_remember WHERE expires_at < ?", new Date().toISOString());
  const remember = randomToken(32);
  run("INSERT INTO wallet_remember (id, user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?)",
    uid("WR"), user.id, sha256(remember), new Date(Date.now() + WALLET_SESSION_DAYS * 86400000).toISOString(), new Date().toISOString());
  run("UPDATE wallets SET updated_at = ? WHERE user_id = ? AND chain = ? AND address = ?", new Date().toISOString(), user.id, key, address);
  audit(user, `Wallet sign-in ${key} ${address}`, req.ip);
  res.json({ ok: true, remember, role: user.role });
}));

router.post("/wallet/remember", m.wrap((req, res) => {
  const token = String(req.body.token || "");
  if (!token) throw new Error("Missing token.");
  const row = get("SELECT * FROM wallet_remember WHERE token_hash = ? AND expires_at > ?", sha256(token), new Date().toISOString());
  if (!row) throw new Error("Remembered session expired.");
  const user = get("SELECT * FROM users WHERE id = ? AND disabled = 0", row.user_id);
  if (!user) throw new Error("Account unavailable.");
  // Single-use: rotate on every restore so a copied token stops working.
  run("DELETE FROM wallet_remember WHERE id = ?", row.id);
  sessions.create(req, res, user.id, WALLET_SESSION_DAYS);
  const remember = randomToken(32);
  run("INSERT INTO wallet_remember (id, user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?)",
    uid("WR"), user.id, sha256(remember), new Date(Date.now() + WALLET_SESSION_DAYS * 86400000).toISOString(), new Date().toISOString());
  res.json({ ok: true, remember });
}));

function codeRow(email, purpose) {
  return get(
    "SELECT * FROM email_codes WHERE email = ? AND purpose = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    email, purpose
  );
}

async function issueCode(user, purpose) {
  const wait = guard.codeWait(user.email);
  if (wait) {
    const error = new Error(`Too many codes requested. Try again in ${wait} second${wait === 1 ? "" : "s"}.`);
    error.status = 429;
    error.payload = { retryAfter: wait };
    throw error;
  }
  guard.codeBump(user.email);
  const code = numericCode(6);
  const created = new Date();
  const expires = new Date(created.getTime() + config.emailCodeMinutes * 60000);
  run("INSERT INTO email_codes (id, user_id, email, purpose, code_hash, expires_at, created_at) VALUES (?,?,?,?,?,?,?)",
    uid("EC"), user.id, user.email, purpose, sha256(code), expires.toISOString(), created.toISOString());
  const result = await sendTemplate(purpose === "reset" ? "reset" : "verify", user.email, {
    name: user.name, email: user.email, code, expires: String(config.emailCodeMinutes)
  });
  return { code, queued: result.queued };
}

function checkCode(email, purpose, code) {
  const row = codeRow(email, purpose);
  if (!row) throw new Error("No active code. Request a new one.");
  if (new Date(row.expires_at) < new Date()) throw new Error("The code has expired. Request a new one.");
  if (row.attempts >= 6) throw new Error("Too many attempts. Request a new code.");
  if (row.code_hash !== sha256(String(code || "").trim())) {
    run("UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?", row.id);
    throw new Error("That code is not correct.");
  }
  run("UPDATE email_codes SET consumed_at = ? WHERE id = ?", new Date().toISOString(), row.id);
  return row;
}

router.post("/register", m.wrap(async (req, res) => {
  const name = m.clean(req.body.name, 60);
  const email = m.email(req.body.email);
  const password = m.password(req.body.password);
  const inviteCode = m.clean(req.body.invite, 30).toUpperCase();
  const country = req.body.country ? m.countryCode(req.body.country) : "";
  if (name.length < 2) throw new Error("Enter your display name.");
  if (guard.honeypot(req.body.company_website)) throw new Error("Bot detected. Leave the hidden field empty.");
  const tokenError = guard.formTokenWait(req.body.formToken);
  if (tokenError) throw new Error(tokenError);
  if (guard.domainBlocked(email)) throw new Error("Disposable email domains are not accepted. Use your primary inbox.");
  await guard.captcha(req.body, req);
  const wait = guard.registerWait(email);
  if (wait) return guard.tooMany(res, wait, `This email has registered too often. Try again in ${wait} second${wait === 1 ? "" : "s"}.`);
  const codeWait = guard.codeWait(email);
  if (codeWait) return guard.tooMany(res, codeWait);
  if (get("SELECT id FROM users WHERE email = ?", email)) throw new Error("That email is already registered.");

  const requiresInvite = Boolean(setting("invites_required", 1)) || !setting("registration_open", 1);
  let invite = null;
  if (requiresInvite) {
    invite = get("SELECT * FROM invites WHERE code = ? AND active = 1 AND used_by = ''", inviteCode);
    if (!invite) throw new Error("Enter a valid, unused invite code.");
  }

  const stamp = new Date().toISOString();
  const id = uid("USR");
  run(`INSERT INTO users (id, name, email, password_hash, phone, country, invite_code, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    id, name, email, await hashPassword(password), m.clean(req.body.phone, 40), country,
    invite?.code || "", stamp, stamp);
  guard.registerBump(email);
  audit({ id, name }, `Registered account ${email}`, req.ip);
  const sent = await issueCode(get("SELECT * FROM users WHERE id = ?", id), "verify");
  res.json({
    ok: true, email,
    delivery: sent.queued ? "email" : "outbox",
    code: sent.queued ? undefined : sent.code
  });
}));

router.post("/verify", m.wrap(async (req, res) => {
  const email = m.email(req.body.email);
  const user = get("SELECT * FROM users WHERE email = ?", email);
  if (!user) throw new Error("No account uses that email.");
  if (user.email_verified_at) return res.json({ ok: true, already: true });
  checkCode(email, "verify", req.body.code);
  if (user.invite_code) {
    const invite = get("SELECT * FROM invites WHERE code = ? AND active = 1", user.invite_code);
    if (!invite) throw new Error("Your invite code was revoked. Ask an administrator for a new one.");
    if (invite.used_by && invite.used_by !== user.id) throw new Error("That invite code was already used by another account.");
  }
  const stamp = new Date().toISOString();
  run("UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?", stamp, stamp, user.id);
  if (user.invite_code) {
    run("UPDATE invites SET used_by = ? WHERE code = ? AND used_by = ''", user.id, user.invite_code);
  }
  sessions.create(req, res, user.id);
  audit(user, "Verified email address", req.ip);
  await sendTemplate("welcome", user.email, { name: user.name, email: user.email });
  res.json({ ok: true });
}));

router.post("/resend", m.wrap(async (req, res) => {
  const email = m.email(req.body.email);
  const user = get("SELECT * FROM users WHERE email = ?", email);
  if (!user) throw new Error("No account uses that email.");
  const purpose = req.body.purpose === "reset" ? "reset" : "verify";
  if (purpose === "verify" && user.email_verified_at) return res.json({ ok: true, already: true });
  const sent = await issueCode(user, purpose);
  res.json({ ok: true, delivery: sent.queued ? "email" : "outbox", code: sent.queued ? undefined : sent.code });
}));

router.post("/login", m.wrap(async (req, res) => {
  const email = m.email(req.body.email);
  if (guard.honeypot(req.body.company_website)) throw new Error("Bot detected. Leave the hidden field empty.");
  const wait = guard.loginWait(email);
  if (wait) return guard.tooMany(res, wait, `Too many failed attempts. Try again in ${wait} second${wait === 1 ? "" : "s"}.`);
  await guard.captcha(req.body, req);
  const user = get("SELECT * FROM users WHERE email = ?", email);
  if (!user || !(await verifyPassword(req.body.password, user.password_hash))) {
    guard.loginFail(email);
    throw new Error("Email or password is incorrect.");
  }
  guard.loginClear(email);
  if (user.disabled) throw new Error("This account is disabled.");
  let usedRecovery = false;
  if (user.role === "admin") {
    const row = get("SELECT * FROM admin_totp WHERE admin_id = ? AND confirmed_at IS NOT NULL", user.id);
    if (row) {
      const code = String(req.body.totp || "").trim();
      if (!code) return res.json({ ok: false, totp: true });
      let valid = totp.verify(decryptSecret(row.secret_enc), code);
      if (!valid && /^[A-Za-z0-9-]{8,}$/.test(code)) {
        const hash = sha256(code.toUpperCase().replace(/-/g, ""));
        const recovery = get("SELECT * FROM admin_recovery_code WHERE admin_id = ? AND code_hash = ? AND used_at IS NULL", user.id, hash);
        if (recovery) {
          run("UPDATE admin_recovery_code SET used_at = ? WHERE admin_id = ? AND code_hash = ?", Date.now(), user.id, hash);
          valid = true;
          usedRecovery = true;
        }
      }
      if (!valid) {
        guard.loginFail(email);
        throw new Error("The authenticator code is incorrect.");
      }
    }
  }
  if (!user.email_verified_at) {
    const sent = await issueCode(user, "verify");
    const error = new Error("Verify your email to sign in. A new code was sent.");
    error.status = 403;
    error.payload = {
      unverified: true, delivery: sent.queued ? "email" : "outbox",
      code: sent.queued ? undefined : sent.code
    };
    throw error;
  }
  sessions.destroyAll(user.id);
  const sessionToken = sessions.create(req, res, user.id, user.role === "admin" ? 0.5 : undefined);
  if (user.role === "admin") {
    run("UPDATE sessions SET reauth_at = ? WHERE token_hash = ?", new Date().toISOString(), sha256(sessionToken));
  }
  audit(user, user.role === "admin" ? `admin_login${usedRecovery ? " · recovery code" : ""}` : "Signed in", req.ip);
  res.json({ ok: true, role: user.role });
}));

router.post("/logout", (req, res) => {
  const user = req.sessionUser;
  sessions.destroy(req, res);
  if (user) audit(user, "Signed out", req.ip);
  res.json({ ok: true });
});

router.post("/forgot", m.wrap(async (req, res) => {
  const email = m.email(req.body.email);
  const wait = guard.codeWait(email);
  if (wait) return guard.tooMany(res, wait);
  const user = get("SELECT * FROM users WHERE email = ?", email);
  if (!user) return res.json({ ok: true, delivery: "none" });
  const sent = await issueCode(user, "reset");
  res.json({ ok: true, delivery: sent.queued ? "email" : "outbox", code: sent.queued ? undefined : sent.code });
}));

router.post("/reset", m.wrap(async (req, res) => {
  const email = m.email(req.body.email);
  const password = m.password(req.body.password);
  const user = get("SELECT * FROM users WHERE email = ?", email);
  if (!user) throw new Error("No account uses that email.");
  checkCode(email, "reset", req.body.code);
  run("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", await hashPassword(password), new Date().toISOString(), user.id);
  sessions.destroyAll(user.id);
  audit(user, "Reset password", req.ip);
  res.json({ ok: true });
}));

router.post("/password", m.auth, m.wrap(async (req, res) => {
  const user = req.sessionUser;
  if (!(await verifyPassword(req.body.current, user.password_hash))) throw new Error("Current password is incorrect.");
  const password = m.password(req.body.password);
  run("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", await hashPassword(password), new Date().toISOString(), user.id);
  sessions.destroyAll(user.id);
  sessions.create(req, res, user.id);
  audit(user, "Changed password", req.ip);
  res.json({ ok: true });
}));

module.exports = router;
