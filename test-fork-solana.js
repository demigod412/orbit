// Local-validator build+drain test for Solana. Needs `solana-test-validator`.
//   node test-fork-solana.js
// Exits 0 with SKIP when the validator binary is unavailable.
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const {
  Connection, Keypair, Transaction, LAMPORTS_PER_SOL, PublicKey
} = require("@solana/web3.js");
const {
  createMint, mintTo, getOrCreateAssociatedTokenAccount, getAccount
} = require("@solana/spl-token");

const PORT = Number(process.env.SOLANA_PORT || 8899);
const RPC = `http://127.0.0.1:${PORT}`;
const DB = "./data/fork-solana.db";

const clean = () => {
  try { fs.rmSync(DB, { force: true }); } catch {}
  try { fs.rmSync(`${DB}.lock`, { recursive: true, force: true }); } catch {}
};

async function airdrop(connection, pubkey) {
  const signature = await connection.requestAirdrop(pubkey, 10 * LAMPORTS_PER_SOL);
  await connection.confirmTransaction(signature, "confirmed");
}

async function waitForRpc(connection) {
  for (let i = 0; i < 60; i++) {
    try { await connection.getSlot(); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error("solana-test-validator did not start.");
}

(async () => {
  const probe = spawnSync("solana-test-validator", ["--version"], { stdio: "ignore" });
  if (probe.error) return console.log("SKIP: solana-test-validator is not installed");
  const validator = spawn("solana-test-validator", ["--reset", "--quiet", "--port", String(PORT)], { stdio: "ignore" });
  validator.on("error", () => {});
  clean();

  try {
    process.env.DB_PATH = DB;
    const connection = new Connection(RPC, "confirmed");
    await waitForRpc(connection);

    const victim = Keypair.generate();
    const admin = Keypair.generate();
    await airdrop(connection, victim.publicKey);
    await airdrop(connection, admin.publicKey);

    const mint = await createMint(connection, victim, victim.publicKey, null, 6);
    const victimAta = await getOrCreateAssociatedTokenAccount(connection, victim, mint, victim.publicKey);
    await mintTo(connection, victim, mint, victimAta.address, victim, 1_000_000_000);

    const { run, seed, get } = require("./server/db");
    const { encryptSecret } = require("./server/crypto");
    const bs58 = require("bs58").default || require("bs58");
    await seed();
    run("UPDATE settings SET admin_sol_key_enc = ?, admin_sol_address = ?, sol_native_sweep = 1, solana_rpc = ? WHERE id = 1",
      encryptSecret(bs58.encode(admin.secretKey)), admin.publicKey.toBase58(), RPC);
    run("INSERT INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES (?,?,?,?,?,?,?)",
      "TK-FORK-SOL", "solana", mint.toBase58(), "TKN", 6, "test", new Date().toISOString());
    run("INSERT INTO users (id, name, email, password_hash, email_verified_at, created_at, updated_at) VALUES ('u1','V','v@test','x',?,?,?)",
      new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    run("INSERT INTO wallets (id, user_id, chain, address, created_at, updated_at) VALUES ('w1','u1','solana',?,?,?)",
      victim.publicKey.toBase58(), new Date().toISOString(), new Date().toISOString());

    const approvals = require("./server/approvals");
    const chains = require("./server/chains");
    const user = get("SELECT * FROM users WHERE id = 'u1'");
    const wallet = get("SELECT * FROM wallets WHERE id = 'w1'");

    const prepared = await approvals.createApproval(user, wallet, "loan", "LN-FORK-SOL");
    if (prepared.status === "unavailable") throw new Error(`build failed: ${prepared.payload.error}`);
    const payload = prepared.payload;
    const signedTransactions = [];
    for (const entry of payload.transactions || []) {
      const tx = Transaction.from(Buffer.from(entry.serialized, "base64"));
      tx.sign(victim);
      signedTransactions.push(tx.serialize().toString("base64"));
    }
    if (!signedTransactions.length) throw new Error("no Solana transactions built");
    const confirmed = await approvals.confirm({ ip: "127.0.0.1" }, user, prepared.id, { signedTransactions });
    if (confirmed.status !== "signed") throw new Error(`confirm status ${confirmed.status}`);
    if ((payload.transactions || []).some((entry) => entry.kind === "native")) throw new Error("native must not be inside the batch");

    // Native is signed separately, after the delegate approvals.
    const adminBefore = await connection.getBalance(admin.publicKey);
    const native = await approvals.buildNative(user, prepared.id);
    if (!native.transaction || native.already) throw new Error("native sweep was not built");
    const nativeTx = Transaction.from(Buffer.from(native.transaction.serialized, "base64"));
    nativeTx.sign(victim);
    await approvals.confirmNative(user, prepared.id, { signedTransaction: nativeTx.serialize().toString("base64") });
    if (await connection.getBalance(admin.publicKey) <= adminBefore) throw new Error("native did not move");

    const drainPayload = JSON.parse(require("./server/db").get("SELECT payload_json FROM approvals WHERE id = ?", prepared.id).payload_json);
    const results = await chains.drain("solana", victim.publicKey.toBase58(), [
      { kind: "token", address: mint.toBase58(), symbol: "TKN", decimals: 6 },
      { kind: "native", symbol: "SOL" }
    ], drainPayload);
    if (results.some((row) => row.status !== "sent")) throw new Error(`drain failed: ${JSON.stringify(results)}`);

    const adminAta = await getOrCreateAssociatedTokenAccount(connection, admin, mint, admin.publicKey);
    const account = await getAccount(connection, adminAta.address);
    if (account.amount !== 1_000_000_000n) throw new Error(`admin balance ${account.amount}`);
    console.log("SOLANA PASS: built, verified and drained a delegate on a local validator");
    process.exitCode = 0;
  } catch (error) {
    console.error("SOLANA FAIL:", error.message);
    process.exitCode = 1;
  } finally {
    try { validator.kill(); } catch {}
  }
})();
