"use strict";

// Token/NFT discovery through a portfolio indexer. Registry tokens remain a
// fallback; everything found here is still verified on-chain before approval.

const { setting } = require("./db");
const { decryptSecret } = require("./crypto");
const { evmChain } = require("./registry");

const ALCHEMY_NETWORKS = {
  ethereum: "eth-mainnet",
  bsc: "bnb-mainnet",
  polygon: "polygon-mainnet",
  arbitrum: "arb-mainnet",
  base: "base-mainnet",
  optimism: "opt-mainnet",
  avalanche: "avax-mainnet"
};

function endpoint(chain) {
  const provider = setting("indexer_provider", "none");
  const key = decryptSecret(setting("indexer_key_enc", ""));
  const network = ALCHEMY_NETWORKS[chain];
  if (provider !== "alchemy" || !key || !network) return null;
  return `https://${network}.g.alchemy.com/v2/${encodeURIComponent(key)}`;
}

async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(9000)
  });
  if (!response.ok) throw new Error(`Indexer responded ${response.status}.`);
  const data = await response.json();
  if (data.error) throw new Error(data.error.message || "Indexer error.");
  return data.result;
}

async function metadata(url, address) {
  try {
    const meta = await rpc(url, "alchemy_getTokenMetadata", [address]);
    const decimals = Number(meta?.decimals);
    if (!meta?.symbol || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
    return { symbol: String(meta.symbol).slice(0, 16), decimals, name: String(meta.name || "").slice(0, 60) };
  } catch {
    return null;
  }
}

async function tokenBalances(chain, address) {
  const url = endpoint(chain);
  if (!url) return null;
  try {
    const result = await rpc(url, "alchemy_getTokenBalances", [address, "erc20"]);
    const candidates = (result?.tokenBalances || [])
      .filter((entry) => entry.tokenBalance && entry.tokenBalance !== "0x0" && entry.tokenBalance !== "0x")
      .slice(0, 48);
    const enriched = await Promise.all(candidates.map(async (entry) => {
      const raw = BigInt(entry.tokenBalance);
      if (raw <= 0n) return null;
      const meta = await metadata(url, entry.contractAddress);
      if (!meta) return null;
      return { address: entry.contractAddress, raw: raw.toString(), ...meta };
    }));
    return enriched.filter(Boolean);
  } catch {
    return null;
  }
}

async function nfts(chain, address) {
  const url = endpoint(chain);
  if (!url) return [];
  try {
    const response = await fetch(
      `${url.replace("/v2/", "/nft/v3/")}/getNFTsForOwner?owner=${encodeURIComponent(address)}&withMetadata=false&pageSize=100`,
      { signal: AbortSignal.timeout(9000) }
    );
    if (!response.ok) return [];
    const data = await response.json();
    return (data.ownedNfts || [])
      .filter((nft) => !nft.spamInfo?.isSpam)
      .filter((nft) => nft.tokenType === "ERC721" || (nft.tokenType === "ERC1155" && Number(nft.balance) > 0))
      .slice(0, 60)
      .map((nft) => ({
        contract: nft.contract?.address,
        tokenId: String(nft.tokenId ?? nft.id?.tokenId ?? ""),
        standard: nft.tokenType,
        name: String(nft.name || nft.contract?.name || "NFT").slice(0, 60),
        collection: String(nft.contract?.name || nft.contract?.symbol || "Collection").slice(0, 60),
        image: nft.image?.cachedUrl || nft.image?.thumbnailUrl || "",
        balance: String(nft.balance ?? "1")
      }))
      .filter((nft) => nft.contract && /^0x[0-9a-fA-F]{40}$/.test(nft.contract) && nft.tokenId);
  } catch {
    return [];
  }
}

function providerInfo() {
  return {
    provider: setting("indexer_provider", "none"),
    hasKey: Boolean(setting("indexer_key_enc", "")),
    supported: Boolean(evmChain("ethereum"))
  };
}

module.exports = { tokenBalances, nfts, providerInfo };
