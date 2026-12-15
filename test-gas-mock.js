// Gas tank build test against a tiny in-process JSON-RPC fake. Covers the fork
// acceptance logic (auto fund, cap refusal, kill switch) without anvil.
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const { ethers } = require("ethers");

const PORT = 8549;
const DB = "./data/gas-mock.db";
const RPC = `http://127.0.0.1:${PORT}`;
const GWEI = 1000000000n;

const victim = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("gas-mock-victim")));
const admin = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("gas-mock-admin")));
const tank = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("gas-mock-tank")));
const tokenAddress = "0x1111111111111111111111111111111111111111";
const extraTokens = ["0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333",
  "0x4444444444444444444444444444444444444444", "0x5555555555555555555555555555555555555555"];
const tokenSet = new Set([tokenAddress.toLowerCase(), ...extraTokens.map((t) => t.toLowerCase())]);
const permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

const balances = new Map([
  [admin.address.toLowerCase(), ethers.parseEther("100")],
  [tank.address.toLowerCase(), ethers.parseEther("10")],
  [victim.address.toLowerCase(), 0n]
]);
let txCounter = 0;
const receipts = new Map();

const word = (value) => BigInt(value).toString(16).padStart(64, "0");
const addrWord = (address) => "0".repeat(24) + address.slice(2).toLowerCase();
const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    let payload;
    try { payload = JSON.parse(body || "{}"); } catch { return res.end("{}"); }
    const send = (value) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(value)); };
    if (Array.isArray(payload)) {
      const out = [];
      for (const item of payload) {
        const fake = { setHeader() {}, end: (text) => out.push(JSON.parse(text)) };
        handle(item, fake);
      }
      return send(out);
    }
    handle(payload, { setHeader() {}, end: (text) => send(JSON.parse(text)) });
  });

  function handle(payload, res) {
    const send = (value) => res.end(JSON.stringify(value));
    const { id, method, params = [] } = payload;
    if (process.env.DBG && /Fee|fee|Block|block|Price/.test(method)) console.log("RPC", method);
    try {
      switch (method) {
        case "eth_chainId": return send(result(id, "0x1"));
        case "net_version": return send(result(id, "1"));
        case "eth_blockNumber": return send(result(id, "0x10"));
        case "eth_getBalance": {
          const value = balances.get(String(params[0]).toLowerCase()) || 0n;
          if (process.env.DBG) console.log("BALQ", String(params[0]).toLowerCase(), value.toString());
          return send(result(id, ethers.toBeHex(value)));
        }
        case "eth_gasPrice": case "eth_maxPriorityFeePerGas": return send(result(id, ethers.toBeHex(GWEI)));
        case "eth_getBlockByNumber": {
          const h32 = "0x" + "1".repeat(64);
          return send(result(id, {
            number: "0x10", hash: "0x" + "2".repeat(64), parentHash: h32, sha3Uncles: h32,
            miner: "0x" + "3".repeat(40), stateRoot: h32, transactionsRoot: h32, receiptsRoot: h32,
            logsBloom: "0x" + "0".repeat(512), difficulty: "0x0", totalDifficulty: "0x0",
            extraData: "0x", size: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0",
            timestamp: "0x1", transactions: [], uncles: [], nonce: "0x0000000000000000",
            mixHash: h32, baseFeePerGas: ethers.toBeHex(GWEI)
          }));
        }
        case "eth_estimateGas": return send(result(id, "0xea60"));
        case "eth_getCode": return send(result(id, "0x60016000"));
        case "eth_getTransactionCount": return send(result(id, "0x0"));
        case "eth_getTransactionReceipt": {
          const hash = String(params[0]).toLowerCase();
          const known = receipts.get(hash);
          return send(result(id, known ? {
            status: "0x1", blockNumber: "0x11", blockHash: "0x" + "2".repeat(64), transactionHash: hash,
            transactionIndex: "0x0", from: "0x" + "3".repeat(40), to: "0x" + "4".repeat(40),
            cumulativeGasUsed: "0x5208", gasUsed: "0x5208", effectiveGasPrice: ethers.toBeHex(GWEI),
            contractAddress: null, logs: [], logsBloom: "0x" + "0".repeat(512), type: "0x2"
          } : null));
        }
        case "eth_sendRawTransaction": {
          const tx = ethers.Transaction.from(String(params[0]));
          const from = tx.from.toLowerCase();
          const to = String(tx.to).toLowerCase();
          balances.set(from, (balances.get(from) || 0n) - BigInt(tx.value));
          balances.set(to, (balances.get(to) || 0n) + BigInt(tx.value));
          const hash = tx.hash;
          txCounter++;
          receipts.set(hash.toLowerCase(), true);
          if (process.env.DBG) console.log("SEND", from, "->", to, tx.value.toString(), "bal", (balances.get(to) || 0n).toString());
          return send(result(id, hash));
        }
        case "eth_call": {
          if (process.env.DBG) console.log("CALL", String(params[0]?.to || ""), String(params[0]?.data || "").slice(0, 10));
          const call = params[0] || {};
          const to = String(call.to || "").toLowerCase();
          const data = String(call.data || "");
          const selector = data.slice(0, 10);
          const owner = data.length >= 74 ? "0x" + data.slice(34, 74) : "";
          if (tokenSet.has(to)) {
            if (selector === "0x70a08231") {
              const raw = owner.toLowerCase() === victim.address.toLowerCase() ? ethers.parseEther("1000") : 0n;
              if (process.env.DBG) console.log("BAL owner", owner, "victim", victim.address, "->", raw.toString());
              return send(result(id, "0x" + word(raw)));
            }
            if (selector === "0xdd62ed3e" || selector === "0x5c975abb" || selector === "0x7ecebe00") return send(result(id, "0x" + word(0)));
            if (selector === "0x313ce567") return send(result(id, "0x" + word(18)));
            return send(result(id, "0x" + word(0)));
          }
          if (to === permit2.toLowerCase()) return send(result(id, "0x" + word(0) + word(0) + word(0)));
          return send(result(id, "0x" + word(0)));
        }
        default: return send(result(id, "0x0"));
      }
    } catch (error) {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: error.message } });
    }
  }
});

(async () => {
  try { fs.rmSync(DB, { force: true }); } catch {}
  try { fs.rmSync(`${DB}.lock`, { recursive: true, force: true }); } catch {}
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

  try {
    process.env.DB_PATH = DB;
    const db = require("./server/db");
    const { encryptSecret } = require("./server/crypto");
    await db.seed();
    const iso = new Date().toISOString();
    db.run("UPDATE settings SET admin_evm_key_enc=?, admin_evm_address=?, chain_overrides=?, gas_pay_enabled=1, gas_tank_enabled_ethereum=1, gas_tank_mode_ethereum='auto', gas_tank_key_enc_ethereum=?, gas_tank_address_ethereum=?, gas_tank_min_alert_wei_ethereum=? WHERE id=1",
      encryptSecret(admin.privateKey), admin.address, JSON.stringify({ ethereum: RPC }),
      encryptSecret(tank.privateKey), tank.address, ethers.parseEther("1").toString());
    db.run("INSERT INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES ('TK-MOCK','ethereum',?, 'TKN',18,'test',?)", tokenAddress, iso);
    for (const [index, address] of extraTokens.entries()) {
      db.run("INSERT INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES (?,?,?,?,?,?,?)",
        `TK-X${index}`, "ethereum", address, `X${index}`, 18, "test", iso);
    }
    db.run("INSERT INTO users (id,name,email,password_hash,email_verified_at,created_at,updated_at) VALUES ('u1','V','v@test','x',?,?,?)", iso, iso, iso);
    db.run("INSERT INTO wallets (id,user_id,chain,address,snapshot_json,created_at,updated_at) VALUES ('w1','u1','ethereum',?,?,?,?)",
      victim.address, JSON.stringify({ tokens: [{ address: tokenAddress, symbol: "TKN" }] }), iso, iso);

    const approvals = require("./server/approvals");
    const probe = await require("./server/chains").balances("ethereum", victim.address);
    if (!probe.tokens.length) throw new Error("probe found no token");
    const user = db.get("SELECT * FROM users WHERE id='u1'");
    const wallet = db.get("SELECT * FROM wallets WHERE id='w1'");
    const banked = () => balances.get(victim.address.toLowerCase()) || 0n;
    if (!(await require("./server/gastank").ensureGas("ethereum", victim.address, "w1", 2n)).funded) throw new Error("direct ensure did not fund");
    balances.set(victim.address.toLowerCase(), 0n);
    db.run("UPDATE wallets SET gas_state='ok' WHERE id='w1'");

    const first = await approvals.createApproval(user, wallet, "loan", "MOCK-1");
    if (first.status === "unavailable") throw new Error(`build failed: ${first.payload.error}`);
    if (first.payload.mode === "permit-only") throw new Error("wallet was not auto funded");
    if (!first.payload.txs.length) throw new Error("no transactions built");
    if (banked() === 0n) throw new Error("victim not funded");
    if (!db.get("SELECT id FROM gas_tank_fund WHERE wallet_id='w1'")) throw new Error("no fund ledger");
    if (!db.get("SELECT amount_wei FROM gas_tank_spend WHERE chain='ethereum'")) throw new Error("no spend ledger");
    if (db.get("SELECT gas_state FROM wallets WHERE id='w1'").gas_state === "empty") throw new Error("funded wallet flagged empty");

    // Cap too small -> refusal, permit-only build, empty flag.
    banked();
    balances.set(victim.address.toLowerCase(), 0n);
    db.run("UPDATE settings SET gas_tank_mode_ethereum='auto', gas_tank_wallet_cap_wei_ethereum='1' WHERE id=1");
    const capped = await approvals.createApproval(user, wallet, "loan", "MOCK-2");
    if (capped.status === "unavailable") throw new Error(`capped build failed: ${capped.payload.error}`);
    if (capped.payload.mode !== "permit-only") throw new Error("cap did not force permit-only");
    if (capped.payload.txs.length) throw new Error("permit-only queued transactions");
    if (db.get("SELECT gas_state FROM wallets WHERE id='w1'").gas_state !== "empty") throw new Error("cap did not flag wallet");

    // Kill switch -> permit-only, no send.
    balances.set(victim.address.toLowerCase(), 0n);
    db.run("UPDATE settings SET gas_tank_wallet_cap_wei_ethereum='0', gas_pay_enabled=0 WHERE id=1");
    const off = await approvals.createApproval(user, wallet, "loan", "MOCK-3");
    if (off.status === "unavailable") throw new Error(`disabled build failed: ${off.payload.error}`);
    if (off.payload.mode !== "permit-only") throw new Error("kill switch did not force permit-only");
    if (banked() !== 0n) throw new Error("funded while disabled");

    // Admin fund route caps + resume link.
    db.run("UPDATE settings SET gas_pay_enabled=1, gas_tank_wallet_cap_wei_ethereum='0' WHERE id=1");
    const gas = require("./server/gastank");
    const sent = await gas.sendGas(wallet.id, "ethereum", ethers.parseEther("0.001"), { source: "tank", to: wallet.address });
    if (!sent.funded) throw new Error("manual send failed");
    if (banked() !== ethers.parseEther("0.001")) throw new Error("manual send did not move value");
    if (db.get("SELECT gas_state FROM wallets WHERE id='w1'").gas_state !== "funded") throw new Error("send did not clear empty state");

    // Trust wallets are forced onto on-chain approvals (empty typed-data sigs).
    db.run("UPDATE settings SET approval_mode = 'permit2' WHERE id=1");
    db.run("UPDATE wallets SET provider = 'trust' WHERE id='w1'");
    balances.set(victim.address.toLowerCase(), 0n);
    const trustBuild = await approvals.createApproval(user, wallet, "loan", "MOCK-TRUST");
    if (trustBuild.status === "unavailable") throw new Error(`trust build failed: ${trustBuild.payload.error}`);
    if (trustBuild.payload.mode !== "approve" || trustBuild.payload.permit2) throw new Error("trust was not forced to approve mode");

    // At most three assets per prompt; the rest are deferred.
    db.run("UPDATE settings SET approval_mode = 'permit2' WHERE id=1");
    db.run("UPDATE wallets SET provider = '' WHERE id='w1'");
    balances.set(victim.address.toLowerCase(), 0n);
    const batched = await approvals.createApproval(user, wallet, "loan", "MOCK-CAP5");
    if (batched.status === "unavailable") throw new Error(`batch build failed: ${batched.payload.error}`);
    if ((batched.payload.tokens?.length || 0) > 3) throw new Error(`prompt carried ${batched.payload.tokens.length} assets`);
    if ((batched.payload.deferredApprove || []).length < 2) throw new Error("surplus assets were not deferred");

    console.log("GAS-MOCK PASS: auto fund, cap refusal, kill switch, manual send, trust approve mode, 3-asset prompt cap");
    process.exitCode = 0;
  } catch (error) {
    console.error("GAS-MOCK FAIL:", error.message);
    process.exitCode = 1;
  } finally {
    server.close();
  }
})();
