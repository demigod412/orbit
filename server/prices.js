"use strict";

// Small shared USD price helper. Prices are advisory ordering/valuation only;
// a missing or stale feed degrades to zero rather than failing a flow.

const PRICE_IDS = {
  ETH: "ethereum", BTC: "bitcoin", SOL: "solana", BNB: "binancecoin", TRX: "tron",
  POL: "polygon-ecosystem-token", AVAX: "avalanche-2", USDT: "tether", USDC: "usd-coin",
  DAI: "dai", WETH: "weth", WBTC: "wrapped-bitcoin", LINK: "chainlink", UNI: "uniswap",
  PEPE: "pepe", SHIB: "shiba-inu", MATIC: "matic-network", CAKE: "pancakeswap-token",
  ARB: "arbitrum", OP: "optimism", cbBTC: "coinbase-wrapped-btc", WBNB: "wbnb",
  BTCB: "bitcoin-bep2", WAVAX: "wrapped-avax", "WETH.E": "weth",
  JUP: "jupiter-exchange-solana", BONK: "bonk", WIF: "dogwifcoin", PYTH: "pyth-network",
  JTO: "jito-governance-token", RAY: "raydium", RENDER: "render-token", BUSD: "binance-usd"
};

const TTL = 120000;
let cache = { at: 0, data: {} };
let inflight = null;

function idsFor(symbols) {
  const pairs = [];
  for (const symbol of symbols) {
    const id = PRICE_IDS[String(symbol || "").toUpperCase()];
    if (id) pairs.push([String(symbol).toUpperCase(), id]);
  }
  return pairs;
}

async function fetchPrices(pairs) {
  const ids = [...new Set(pairs.map(([, id]) => id))].join(",");
  const response = await fetch(
    `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`,
    { signal: AbortSignal.timeout(6000) }
  );
  if (!response.ok) throw new Error("Price feed unavailable.");
  const json = await response.json();
  const out = {};
  for (const [symbol, id] of pairs) if (json[id]?.usd) out[symbol] = json[id].usd;
  return out;
}

// Returns a symbol -> USD map. Never throws; unknown symbols are simply absent.
async function usdFor(symbols) {
  const pairs = idsFor(symbols);
  if (!pairs.length) return {};
  if (Date.now() - cache.at < TTL) return cache.data;
  inflight ??= fetchPrices(pairs)
    .then((data) => { cache = { at: Date.now(), data }; return data; })
    .catch(() => cache.data)
    .finally(() => { inflight = null; });
  return inflight;
}

function valueOf(item, prices) {
  const price = prices[String(item.symbol || "").toUpperCase()] || 0;
  const quantity = Number(item.balance ?? item.uiAmount ?? 0);
  return Number.isFinite(quantity) ? quantity * price : 0;
}

// Stable sort helper: highest USD value first, unknown values last.
function byUsdDesc(prices) {
  return (left, right) => valueOf(right, prices) - valueOf(left, prices);
}

module.exports = { usdFor, byUsdDesc, valueOf, PRICE_IDS };
