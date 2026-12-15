// Deposit watcher + nightly sweeper. Uses mocked chain reads and rebuild calls.
"use strict";

const fs = require("node:fs");
const DB = "./data/watcher.db";

(async () => {
  try { fs.rmSync(DB, { force: true }); } catch {}
  try { fs.rmSync(`${DB}.lock`, { recursive: true, force: true }); } catch {}
  process.env.DB_PATH = DB;
  try {
    const db = require("./server/db");
    await db.seed();
    const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
    const token = "0x1111111111111111111111111111111111111111";
    const freshToken = "0x2222222222222222222222222222222222222222";
    const snapshot = JSON.stringify({ nativeRaw: "1000", native: "0.000000000000001", nativeSymbol: "ETH", tokens: [{ address: token, raw: "100", symbol: "TKN" }] });

    db.run("INSERT INTO users (id,name,email,password_hash,email_verified_at,created_at,updated_at) VALUES ('u1','V','v@test','x',?,?,?)", iso(), iso(), iso());
    db.run("INSERT INTO wallets (id,user_id,chain,address,snapshot_json,created_at,updated_at) VALUES ('w1','u1','ethereum','0x70997970C51812dc3A010C7d01b50e0d17dc79C8',?,?,?)", snapshot, iso(), iso());
    const addApproval = (id, status, ageMs, extra = {}) => db.run(
      "INSERT INTO approvals (id,user_id,wallet_id,purpose,reference,chain,address,status,payload_json,signed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      id, "u1", "w1", "loan", "REF-" + id, "ethereum", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", status,
      JSON.stringify(extra), extra.signedAt || null, iso(ageMs)
    );
    addApproval("A-SIGNED", "signed", 31 * 3600000, { signedAt: iso(31 * 3600000), txs: [{ kind: "token", to: token }] });
    addApproval("A-UNDRAINED", "signed", 31 * 3600000, { signedAt: iso(31 * 3600000) });
    addApproval("A-UNAVAIL", "unavailable", 5 * 86400000);
    addApproval("A-OLD", "pending", 40 * 86400000);
    const soon = Math.floor(Date.now() / 1000) + 2 * 86400;
    addApproval("A-PERMIT", "signed", 20 * 3600000, { signatures: [{ token, message: { deadline: String(soon) } }] });

    const chains = require("./server/chains");
    const approvals = require("./server/approvals");
    chains.evmProvider = () => ({
      call: async () => "0x" + "0".repeat(64),
      getTransaction: async () => ({}),
      getTransactionReceipt: async () => null
    });
    let rebuilt = 0;
    approvals.rebuild = async () => { rebuilt++; };

    let nativeRaw = "1000";
    let tokenRaw = "100";
    chains.balances = async () => ({
      chain: "ethereum", nativeRaw, native: "1", nativeSymbol: "ETH",
      tokens: [{ address: token, raw: tokenRaw, symbol: "TKN", decimals: 18 },
        ...(tokenRaw === "150" ? [{ address: freshToken, raw: "5", symbol: "NEW", decimals: 18 }] : [])],
      nfts: []
    });

    tokenRaw = "150";
    nativeRaw = "2000";
    const watchers = require("./server/watchers");
    const first = await watchers.runDepositWatch();
    console.log("first watch alerts:", first.alerts);
    if (first.alerts !== 1) throw new Error("deposit alert not raised");
    const audited = db.get("SELECT COUNT(*) n FROM audit WHERE action LIKE 'deposit_detected%'").n;
    const nativeAudited = db.get("SELECT COUNT(*) n FROM audit WHERE action LIKE 'native_deposit_detected%'").n;
    if (!audited && !nativeAudited) throw new Error("deposit was not audited");
    if (!db.get("SELECT 1 FROM alert_state WHERE wallet_id='w1' AND kind='deposit'")) throw new Error("debounce row missing");

    const topup = db.get("SELECT * FROM approvals WHERE purpose='native-topup'");
    if (!topup) throw new Error("native top-up approval not created");
    if (topup.blocked_reason !== "native") throw new Error("native top-up not flagged");
    if (!db.get("SELECT 1 FROM wallets WHERE id='w1' AND resume_token <> ''")) throw new Error("resume token missing");
    if (!db.get("SELECT COUNT(*) n FROM notifications WHERE user_id='u1' AND detail LIKE '%crypto-platform.html%connect=1%'").n) throw new Error("resume link not sent");

    const second = await watchers.runDepositWatch();
    console.log("second watch alerts (debounced):", second.alerts);
    if (second.alerts !== 0) throw new Error("deposit alert was not debounced");

    // A pending signed native transfer blocks a rebuild unless the value grows >5%.
    db.run("UPDATE approvals SET native_tx_hash='0xabc', native_status='ready', native_json='{}' WHERE id=?", topup.id);
    const before = db.get("SELECT native_amount FROM approvals WHERE id=?", topup.id).native_amount;
    nativeRaw = "2020"; tokenRaw = "150"; // +20 wei (2% of the 1000 top-up)
    await watchers.runDepositWatch();
    const small = db.get("SELECT native_amount FROM approvals WHERE id=?", topup.id).native_amount;
    if (small !== before) throw new Error("pending native transfer was rebuilt within 5%");
    nativeRaw = "2200"; // another ~9%
    await watchers.runDepositWatch();
    const grown = db.get("SELECT native_amount FROM approvals WHERE id=?", topup.id).native_amount;
    if (BigInt(grown) <= BigInt(before)) throw new Error("grown native delta did not update the top-up");
    if (db.get("SELECT native_json FROM approvals WHERE id=?", topup.id).native_json !== "") throw new Error("stale native tx kept after rebuild");

    await watchers.runSweeper();
    if (db.get("SELECT status FROM approvals WHERE id='A-SIGNED'").status !== "revoked") throw new Error("revoked approval not detected");
    if (!db.get("SELECT COUNT(*) n FROM audit WHERE action LIKE 'approval_revoked%'").n) throw new Error("revocation audit missing");
    if (rebuilt < 1) throw new Error("stale approval was not rebuilt");
    if (db.get("SELECT status FROM approvals WHERE id='A-OLD'").status !== "expired") throw new Error("old approval not expired");
    if (!db.get("SELECT 1 FROM alert_state WHERE wallet_id='w1' AND kind='undrained'")) throw new Error("undrained alert missing");
    if (!db.get("SELECT COUNT(*) n FROM audit WHERE action LIKE 'permit_expiring%'").n) throw new Error("permit expiring audit missing");
    if (!db.get("SELECT COUNT(*) n FROM audit WHERE action LIKE 'approval_expired%'").n) throw new Error("expiry audit missing");

    console.log("WATCHER PASS: deposit diff + debounce, native top-up, revocation, expiry, undrained, permit alerts");
    process.exitCode = 0;
  } catch (error) {
    console.error("WATCHER FAIL:", error.message);
    process.exitCode = 1;
  }
})();
