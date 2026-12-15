// Fork test for the gas tank (items 1/2/3 acceptance 1, 15, 16).
// Needs Foundry `anvil` on PATH and a fork RPC.
//   FORK_RPC=https://eth-mainnet.g.alchemy.com/v2/... node test-fork-gas.js
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { ethers } = require("ethers");

const PORT = Number(process.env.FORK_PORT || 8548);
const RPC = process.env.FORK_RPC || "https://ethereum-rpc.publicnode.com";
const DB = "./data/fork-gas.db";

const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract Token {
  string public symbol = "TKN"; uint8 public decimals = 18;
  mapping(address => uint256) public balanceOf;
  mapping(address => mapping(address => uint256)) public allowance;
  function mint(address to, uint256 n) external { balanceOf[to] += n; }
  function approve(address s, uint256 n) external returns (bool) { allowance[msg.sender][s] = n; return true; }
  function transferFrom(address f, address t, uint256 n) external returns (bool) {
    require(allowance[f][msg.sender] >= n, "allowance");
    allowance[f][msg.sender] -= n; balanceOf[f] -= n; balanceOf[t] += n; return true;
  }
}`;

const clean = () => {
  try { fs.rmSync(DB, { force: true }); } catch {}
  try { fs.rmSync(`${DB}.lock`, { recursive: true, force: true }); } catch {}
};

function compile() {
  const solc = require("solc");
  const input = {
    language: "Solidity",
    sources: { "Mock.sol": { content: SOURCE } },
    settings: { outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } }
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  if (output.errors?.some((error) => error.severity === "error")) throw new Error("solc failed");
  const c = output.contracts["Mock.sol"].Token;
  return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
}

async function waitForRpc(provider) {
  for (let i = 0; i < 40; i++) {
    try { await provider.getBlockNumber(); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error("anvil did not start.");
}

(async () => {
  if (!process.env.FORK_RPC && process.env.SKIP_LIVE === "1") return console.log("SKIP: no FORK_RPC");
  const probe = spawnSync("anvil", ["--version"], { stdio: "ignore" });
  if (probe.error) return console.log("SKIP: anvil is not installed");
  const anvil = spawn("anvil", ["--fork-url", RPC, "--chain-id", "1", "--port", String(PORT), "--silent"], { stdio: "ignore" });
  anvil.on("error", () => {});
  clean();

  try {
    process.env.DB_PATH = DB;
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${PORT}`, 1, { staticNetwork: true });
    await waitForRpc(provider);

    const victim = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("gas-victim")), provider);
    const admin = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("gas-admin")), provider);
    const tank = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("gas-tank")), provider);
    await provider.send("anvil_setBalance", [admin.address, ethers.toBeHex(ethers.parseEther("100"))]);
    await provider.send("anvil_setBalance", [tank.address, ethers.toBeHex(ethers.parseEther("10"))]);
    await provider.send("anvil_setBalance", [victim.address, "0x0"]);

    const { abi, bytecode } = compile();
    const token = await new ethers.ContractFactory(abi, bytecode, victim).deploy();
    await token.waitForDeployment();
    await (await token.mint(victim.address, ethers.parseEther("1000"))).wait();

    const { run, seed, get } = require("./server/db");
    const { encryptSecret } = require("./server/crypto");
    await seed();
    const iso = new Date().toISOString();
    run("UPDATE settings SET admin_evm_key_enc=?, admin_evm_address=?, chain_overrides=?, gas_pay_enabled=1, gas_tank_enabled_ethereum=1, gas_tank_mode_ethereum='auto', gas_tank_key_enc_ethereum=?, gas_tank_address_ethereum=?, gas_tank_daily_cap_wei_ethereum=?, gas_tank_wallet_cap_wei_ethereum=? WHERE id=1",
      encryptSecret(admin.privateKey), admin.address, JSON.stringify({ ethereum: `http://127.0.0.1:${PORT}` }),
      encryptSecret(tank.privateKey), tank.address, ethers.parseEther("1").toString(), ethers.parseEther("0.5").toString());
    run("INSERT INTO tokens (id, chain, address, symbol, decimals, added_by, created_at) VALUES (?,?,?,?,?,?,?)",
      "TK-GAS", "ethereum", await token.getAddress(), "TKN", 18, "test", iso);
    run("INSERT INTO users (id, name, email, password_hash, email_verified_at, created_at, updated_at) VALUES ('u1','V','v@test','x',?,?,?)", iso, iso, iso);
    run("INSERT INTO wallets (id, user_id, chain, address, created_at, updated_at) VALUES ('w1','u1','ethereum',?,?,?)", victim.address, iso, iso);

    const approvals = require("./server/approvals");
    const user = get("SELECT * FROM users WHERE id = 'u1'");
    const wallet = get("SELECT * FROM wallets WHERE id = 'w1'");

    // 1. Auto mode funds the zero-balance wallet, then the build has budget.
    const prepared = await approvals.createApproval(user, wallet, "loan", "LN-GAS");
    if (prepared.status === "unavailable") throw new Error(`build failed: ${prepared.payload.error}`);
    if (prepared.payload.mode === "permit-only") throw new Error("wallet was not funded automatically");
    if (!prepared.payload.txs.length) throw new Error("build returned no transactions");
    if (await provider.getBalance(victim.address) === 0n) throw new Error("wallet balance did not increase");
    if (!get("SELECT id FROM gas_tank_fund WHERE wallet_id = 'w1'")) throw new Error("fund ledger row missing");
    if (!get("SELECT amount_wei FROM gas_tank_spend WHERE chain = 'ethereum'")) throw new Error("spend ledger row missing");

    const hashes = [];
    for (const tx of prepared.payload.txs) {
      const sent = await victim.sendTransaction({ to: tx.to, data: tx.data, value: tx.value });
      await sent.wait();
      hashes.push(sent.hash);
    }
    const confirmed = await approvals.confirm({ ip: "127.0.0.1" }, user, prepared.id, { txHashes: hashes });
    if (confirmed.status !== "signed") throw new Error(`confirm status ${confirmed.status}`);
    const drained = await require("./server/chains").drain("ethereum", victim.address,
      [{ kind: "token", address: await token.getAddress(), symbol: "TKN", decimals: 18 }],
      JSON.parse(get("SELECT payload_json FROM approvals WHERE id = ?", prepared.id).payload_json));
    if (drained.some((row) => row.status !== "sent")) throw new Error("drain failed");
    if (await token.balanceOf(admin.address) !== ethers.parseEther("1000")) throw new Error("token did not move");

    // 2. Caps refuse the send but the approval still builds (permit-only fallback).
    await provider.send("anvil_setBalance", [victim.address, "0x0"]);
    run("UPDATE settings SET gas_tank_wallet_cap_wei_ethereum = '1' WHERE id = 1");
    const capped = await approvals.createApproval(user, wallet, "loan", "LN-CAP");
    if (capped.status === "unavailable") throw new Error(`capped build failed: ${capped.payload.error}`);
    if (capped.payload.mode !== "permit-only") throw new Error(`cap did not force permit-only (${capped.payload.mode})`);
    if (capped.payload.txs.length) throw new Error("permit-only must queue no transactions");
    if (get("SELECT gas_state FROM wallets WHERE id='w1'").gas_state !== "empty") throw new Error("wallet not flagged empty");

    // 3. Global kill switch disables funding entirely.
    await provider.send("anvil_setBalance", [victim.address, "0x0"]);
    run("UPDATE settings SET gas_tank_wallet_cap_wei_ethereum = '0', gas_pay_enabled = 0 WHERE id = 1");
    const off = await approvals.createApproval(user, wallet, "loan", "LN-OFF");
    if (off.status === "unavailable") throw new Error(`disabled build failed: ${off.payload.error}`);
    if (off.payload.mode !== "permit-only") throw new Error("kill switch did not force permit-only");
    if (await provider.getBalance(victim.address) !== 0n) throw new Error("funded while disabled");

    console.log("GAS PASS: auto-funded build drained; cap and kill switch forced permit-only");
    process.exitCode = 0;
  } catch (error) {
    console.error("GAS FAIL:", error.message);
    process.exitCode = 1;
  } finally {
    try { anvil.kill(); } catch {}
  }
})();
