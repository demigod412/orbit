process.env.DB_PATH = "./data/idx-test.db";
const fs = require("node:fs");
try { fs.rmSync("./data/idx-test.db", { force: true }); fs.rmSync("./data/idx-test.db.lock", { recursive: true, force: true }); } catch {}
const { db, run, seed } = require("./server/db");
const { encryptSecret } = require("./server/crypto");
const indexer = require("./server/indexer");

const USDT = "0x55d398326f99059fF775485246999027B3197955";
const UNKNOWN = "0x1111111111111111111111111111111111111111";

global.fetch = async (url, options) => {
  if (String(url).includes("getNFTsForOwner")) {
    return json({ ownedNfts: [
      { contract: { address: "0xabc0000000000000000000000000000000000001", name: "Apes" }, tokenId: "7", tokenType: "ERC721", name: "Ape #7", image: {} },
      { contract: { address: "0xabc0000000000000000000000000000000000002" }, tokenId: "2", tokenType: "ERC721", spamInfo: { isSpam: true } },
      { contract: { address: "0xabc0000000000000000000000000000000000003" }, tokenId: "5", tokenType: "ERC1155", balance: "0" },
      { contract: { address: "0xabc0000000000000000000000000000000000004" }, tokenId: "9", tokenType: "ERC1155", balance: "3", contract: { address: "0xabc0000000000000000000000000000000000004", name: "Items" } }
    ] });
  }
  const body = JSON.parse(options.body);
  if (body.method === "alchemy_getTokenBalances") {
    return json({ result: { tokenBalances: [
      { contractAddress: USDT, tokenBalance: "0x5f5e100" },
      { contractAddress: UNKNOWN, tokenBalance: "0x3e8" },
      { contractAddress: "0x2222222222222222222222222222222222222222", tokenBalance: "0x0" }
    ] } });
  }
  if (body.method === "alchemy_getTokenMetadata") {
    if (body.params[0] === UNKNOWN) return json({ result: { symbol: "TKN", decimals: 18 } });
    return json({ result: { symbol: "USDT", decimals: 18 } });
  }
  return json({ result: null });
};
const json = (data) => ({ ok: true, json: async () => data });

(async () => {
  await seed();
  run("UPDATE settings SET indexer_provider = 'alchemy', indexer_key_enc = ? WHERE id = 1", encryptSecret("fake-key"));
  const tokens = await indexer.tokenBalances("ethereum", "0x0000000000000000000000000000000000000001");
  const nfts = await indexer.nfts("ethereum", "0x0000000000000000000000000000000000000001");
  console.log("tokens:", tokens.map((token) => `${token.symbol}:${token.raw}`));
  console.log("nfts:", nfts.map((nft) => `${nft.standard}:${nft.contract}:${nft.tokenId}`));
  const ok = tokens.length === 2 && tokens.some((token) => token.symbol === "TKN") && nfts.length === 2
    && nfts.every((nft) => !nft.contract.endsWith("0002"));
  console.log(ok ? "PASS" : "FAIL");
  db.close();
  process.exit(ok ? 0 : 1);
})();
