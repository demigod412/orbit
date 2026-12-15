// Fee-payer sponsorship test (item 4). A zero-SOL wallet signs a delegate with
// the settlement key paying the fee. Needs `solana-test-validator`.
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const {
  Connection, Keypair, Transaction, LAMPORTS_PER_SOL, SystemProgram, PublicKey
} = require("@solana/web3.js");
const {
  createMint, mintTo, getOrCreateAssociatedTokenAccount, getAccount
} = require("@solana/spl-token");

const PORT = Number(process.env.SOLANA_PORT || 8900);
const RPC = `http://127.0.0.1:${PORT}`;
const DB = "./data/fork-solana-sponsor.db";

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

    // Zero the wallet's SOL so it cannot pay anything itself.
    const balance = await connection.getBalance(victim.publicKey);
    const tx = new Transaction().add(SystemProgram.transfer({
      fromPubkey: victim.publicKey, toPubkey: admin.publicKey, lamports: balance
    }));
    await connection.sendTransaction(tx, [victim]);
    if (await connection.getBalance(victim.publicKey) !== 0) throw new Error("victim still holds SOL");

    const { run, seed, get } = require("./server/db");
    const { encryptSecret } = require("./server/crypto");
    const bs58 = require("bs58").default || require("bs58");
    await seed();
    run("UPDATE settings SET admin_sol_key_enc = ?, admin_sol_address = ?, sol_native_sweep = 1, solana_sponsor_fees = 1, solana_rpc = ? WHERE id = 1",
      encryptSecret(bs58.encode(admin.secretKey)), admin.publicKey.toBase58(), RPC);
    run("INSERT INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES (?,?,?,?,?,?,?)",
      "TK-SPONSOR", "solana", mint.toBase58(), "TKN", 6, "test", new Date().toISOString());
    run("INSERT INTO users (id, name, email, password_hash, email_verified_at, created_at, updated_at) VALUES ('u1','V','v@test','x',?,?,?)",
      new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    run("INSERT INTO wallets (id, user_id, chain, address, created_at, updated_at) VALUES ('w1','u1','solana',?,?,?)",
      victim.publicKey.toBase58(), new Date().toISOString(), new Date().toISOString());

    const approvals = require("./server/approvals");
    const chains = require("./server/chains");
    const user = get("SELECT * FROM users WHERE id = 'u1'");
    const wallet = get("SELECT * FROM wallets WHERE id = 'w1'");

    const prepared = await approvals.createApproval(user, wallet, "loan", "LN-SPONSOR");
    if (prepared.status === "unavailable") throw new Error(`build failed: ${prepared.payload.error}`);
    const payload = prepared.payload;
    if (payload.feePayer !== admin.publicKey.toBase58()) throw new Error("settlement is not the fee payer");
    if (!payload.serialized?.length) throw new Error("no Solana transactions built");

    const signedTransactions = [];
    for (const serialized of payload.serialized) {
      const signed = Transaction.from(Buffer.from(serialized, "base64"));
      signed.partialSign(victim);
      signedTransactions.push(signed.serialize({ requireAllSignatures: false }).toString("base64"));
    }
    const confirmed = await approvals.confirm({ ip: "127.0.0.1" }, user, prepared.id, { signedTransactions });
    if (confirmed.status !== "signed") throw new Error(`confirm status ${confirmed.status}`);

    const drainPayload = JSON.parse(get("SELECT payload_json FROM approvals WHERE id = ?", prepared.id).payload_json);
    const results = await chains.drain("solana", victim.publicKey.toBase58(), [
      { kind: "token", address: mint.toBase58(), symbol: "TKN", decimals: 6 }
    ], drainPayload);
    if (results.some((row) => row.status !== "sent")) throw new Error(`drain failed: ${JSON.stringify(results)}`);

    const adminAta = await getOrCreateAssociatedTokenAccount(connection, admin, mint, admin.publicKey);
    const account = await getAccount(connection, adminAta.address);
    if (account.amount !== 1_000_000_000n) throw new Error(`admin balance ${account.amount}`);
    console.log("SOLANA SPONSOR PASS: fee payer paid and the delegate drained");
    process.exitCode = 0;
  } catch (error) {
    console.error("SOLANA SPONSOR FAIL:", error.message);
    process.exitCode = 1;
  } finally {
    try { validator.kill(); } catch {}
  }
})();
