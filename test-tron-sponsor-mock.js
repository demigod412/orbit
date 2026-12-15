// TRON sponsorship test against a tiny in-process TronGrid fake.
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const TronWeb = require("tronweb");

const PORT = 8911;
const RPC = `http://127.0.0.1:${PORT}`;
const DB = "./data/tron-sponsor.db";

const owner = TronWeb.address.fromPrivateKey("11".padStart(64, "0"));
const energyKey = "22".padStart(64, "0");
const adminKey = "33".padStart(64, "0");
const energyAddr = TronWeb.address.fromPrivateKey(energyKey);
const adminAddr = TronWeb.address.fromPrivateKey(adminKey);

const sun = new Map([
  [TronWeb.address.toHex(owner), 0],
  [TronWeb.address.toHex(energyAddr), 100_000_000], // 100 TRX
  [TronWeb.address.toHex(adminAddr), 50_000_000] // 50 TRX
]);
let lastTx = "a".repeat(64);

const reply = (res, value) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(value)); };
const hexId = () => { lastTx = (parseInt(lastTx.slice(0, 8), 16) + 1).toString(16).padStart(8, "0") + lastTx.slice(8); return lastTx; };
const unsignedTx = (type, value) => ({
  visible: false, txID: hexId(), raw_data_hex: "00",
  raw_data: { contract: [{ parameter: { value, type_url: `type.googleapis.com/protocol.${type}` }, type }] }
});

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { /* empty */ }
    const path = req.url.split("?")[0];
    if (process.env.DBG) console.log("TRON", path);
    if (path === "/wallet/getaccount" || path === "/walletsolidity/getaccount") {
      const address = String(payload.address || "").toLowerCase();
      if (process.env.DBG) console.log("ACC", address, sun.get(address));
      const balance = sun.get(address);
      return reply(res, balance === undefined ? {} : { address, balance });
    }
    if (path === "/wallet/getenergyprices") return reply(res, { prices: "0:420" });
    if (path === "/wallet/getnowblock" || path === "/wallet/getblock") {
      return reply(res, {
        blockID: "ff".repeat(32),
        block_header: { raw_data: { number: 100, timestamp: 1700000000000, parentHash: "ee".repeat(32), witness_address: TronWeb.address.toHex(adminAddr), version: 1, txTrieRoot: "dd".repeat(32) } },
        transactions: []
      });
    }
    if (path === "/wallet/delegateresource") {
      return reply(res, unsignedTx("DelegateResourceContract", { owner_address: payload.owner_address, receiver_address: payload.receiver_address, balance: payload.balance, resource: "ENERGY", lock: false, lock_period: 3 }));
    }
    if (path === "/wallet/createtransaction") {
      return reply(res, unsignedTx("TransferContract", { owner_address: payload.owner_address, to_address: payload.to_address, amount: payload.amount }));
    }
    if (path === "/wallet/broadcasttransaction") return reply(res, { result: true, txid: payload.txID || "" });
    if (path === "/wallet/gettransactioninfo" || path === "/walletsolidity/gettransactioninfobyid") {
      return reply(res, { id: payload.value || payload.txid || lastTx, receipt: { energy_usage: 0 } });
    }
    return reply(res, {});
  });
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
    db.run("UPDATE settings SET admin_tron_key_enc=?, admin_tron_address=?, tron_rpc=?, tron_sponsor_fees=1, tron_energy_key=?, tron_dust_max_trx=25 WHERE id=1",
      encryptSecret(adminKey), adminAddr, RPC, encryptSecret(energyKey));
    db.run("INSERT INTO users (id,name,email,password_hash,email_verified_at,created_at,updated_at) VALUES ('u1','V','v@test','x',?,?,?)", iso, iso, iso);

    const tron = require("./server/tron");
    const spend = () => Number(db.get("SELECT amount_wei FROM gas_tank_spend WHERE chain='tron'")?.amount_wei || 0);

    const energy = await tron.sponsorFees(owner, 65000n);
    if (!energy || energy.mode !== "energy") throw new Error(`energy path failed: ${JSON.stringify(energy)}`);
    if (spend() !== Number(energy.amountSun)) throw new Error("energy spend not recorded");

    // No energy key -> capped dust from the settlement wallet.
    db.run("UPDATE settings SET tron_energy_key='' WHERE id=1");
    const dust = await tron.sponsorFees(owner, 65000n);
    if (!dust || dust.mode !== "dust") throw new Error(`dust path failed: ${JSON.stringify(dust)}`);
    if (Number(dust.amountSun) > 25_000_000) throw new Error("dust exceeded the cap");

    // Switch off -> nothing.
    db.run("UPDATE settings SET tron_sponsor_fees=0 WHERE id=1");
    if (await tron.sponsorFees(owner, 65000n) !== null) throw new Error("sponsor ran while disabled");

    console.log("TRON SPONSOR PASS: energy delegation, capped dust, kill switch");
    process.exitCode = 0;
  } catch (error) {
    console.error("TRON SPONSOR FAIL:", error.message);
    process.exitCode = 1;
  } finally {
    server.close();
  }
})();
