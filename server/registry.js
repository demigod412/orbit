"use strict";

const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

// Static chain registry. RPC URLs can be overridden from the admin UI.
// token contracts are the widely bridged majors only; admins can add more.
const EVM_CHAINS = [
  {
    id: 1, key: "ethereum", name: "Ethereum", symbol: "ETH", explorer: "https://etherscan.io",
    rpc: "https://ethereum-rpc.publicnode.com", permit2: PERMIT2, bufferWei: "800000000000000", tokens: [
      ["0xdAC17F958D2ee523a2206206994597C13D831ec7", "USDT", 6], ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "USDC", 6],
      ["0x6B175474E89094C44Da98b954EedeAC495271d0F", "DAI", 18], ["0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", "WETH", 18],
      ["0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", "WBTC", 8], ["0x514910771AF9Ca656af840dff83E8264EcF986CA", "LINK", 18],
      ["0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", "UNI", 18], ["0x6982508145454Ce325dDbE47a25d4ec3d2311933", "PEPE", 18],
      ["0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0A", "MATIC", 18], ["0x95aD61b0a150d79219dCF64E1A4Cc2C9A9D5d8b0F", "SHIB", 18]
    ]
  },
  {
    id: 56, key: "bsc", name: "BNB Smart Chain", symbol: "BNB", explorer: "https://bscscan.com",
    rpc: "https://bsc-rpc.publicnode.com", permit2: PERMIT2, bufferWei: "300000000000000", tokens: [
      ["0x55d398326f99059fF775485246999027B3197955", "USDT", 18], ["0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", "USDC", 18],
      ["0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", "BUSD", 18], ["0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", "WBNB", 18],
      ["0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", "BTCB", 18], ["0x2170Ed0880ac9A755fd29B2688956BD959F933F8", "ETH", 18],
      ["0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", "CAKE", 18]
    ]
  },
  {
    id: 137, key: "polygon", name: "Polygon", symbol: "POL", explorer: "https://polygonscan.com",
    rpc: "https://polygon-bor-rpc.publicnode.com", permit2: PERMIT2, bufferWei: "300000000000000000", tokens: [
      ["0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "USDT", 6], ["0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "USDC", 6],
      ["0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", "USDC.e", 6], ["0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", "DAI", 18],
      ["0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", "WETH", 18], ["0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", "WMATIC", 18],
      ["0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39", "LINK", 18]
    ]
  },
  {
    id: 42161, key: "arbitrum", name: "Arbitrum One", symbol: "ETH", explorer: "https://arbiscan.io",
    rpc: "https://arbitrum-one-rpc.publicnode.com", permit2: PERMIT2, bufferWei: "100000000000000", tokens: [
      ["0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", "USDT", 6], ["0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "USDC", 6],
      ["0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", "USDC.e", 6], ["0x82aF49447D8a07e3a7f67406C63d29C7D4dE0e2cB", "WETH", 18],
      ["0x912CE59144191C1204E64559FE8253a0e49E6548", "ARB", 18], ["0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", "WBTC", 8]
    ]
  },
  {
    id: 8453, key: "base", name: "Base", symbol: "ETH", explorer: "https://basescan.org",
    rpc: "https://base-rpc.publicnode.com", permit2: PERMIT2, bufferWei: "100000000000000", tokens: [
      ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "USDC", 6], ["0x4200000000000000000000000000000000000006", "WETH", 18],
      ["0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", "cbBTC", 8], ["0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", "DAI", 18]
    ]
  },
  {
    id: 10, key: "optimism", name: "OP Mainnet", symbol: "ETH", explorer: "https://optimistic.etherscan.io",
    rpc: "https://optimism-rpc.publicnode.com", permit2: PERMIT2, bufferWei: "100000000000000", tokens: [
      ["0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", "USDT", 6], ["0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", "USDC", 6],
      ["0x4200000000000000000000000000000000000006", "WETH", 18], ["0x4200000000000000000000000000000000000042", "OP", 18]
    ]
  },
  {
    id: 43114, key: "avalanche", name: "Avalanche C-Chain", symbol: "AVAX", explorer: "https://snowtrace.io",
    rpc: "https://avalanche-c-chain-rpc.publicnode.com", permit2: PERMIT2, bufferWei: "300000000000000000", tokens: [
      ["0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", "USDT", 6], ["0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", "USDC", 6],
      ["0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7", "WAVAX", 18], ["0x49D5c2BdFfac6CE2BFdB6640F4F80f226bc10bAB", "WETH.e", 18]
    ]
  }
];

const SOLANA = {
  key: "solana", name: "Solana", symbol: "SOL", explorer: "https://solscan.io",
  rpc: "https://api.mainnet-beta.solana.com",
  tokens: [
    ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC", 6], ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT", 6],
    ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "JUP", 6], ["DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", "BONK", 5],
    ["EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", "WIF", 6], ["HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", "PYTH", 6],
    ["jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", "JTO", 9], ["4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", "RAY", 6],
    ["rndrizKT3MK1iimdxRdWabcNLPRPaQ7iqr5FWkKUnRGx", "RENDER", 8]
  ]
};

const TRON = {
  key: "tron", name: "TRON", symbol: "TRX", id: "tron", explorer: "https://tronscan.org/#",
  rpc: "https://api.trongrid.io",
  tokens: [
    ["TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "USDT", 6],
    ["TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8", "USDC", 6]
  ]
};

const EVM_BY_ID = new Map(EVM_CHAINS.map((chain) => [chain.id, chain]));
const EVM_BY_KEY = new Map(EVM_CHAINS.map((chain) => [chain.key, chain]));
const EVM_KEY_BY_ID = new Map(EVM_CHAINS.map((chain) => [chain.id, chain.key]));

function evmChain(value) {
  if (!value) return null;
  const id = Number(value);
  if (Number.isInteger(id)) return EVM_BY_ID.get(id) || null;
  return EVM_BY_KEY.get(String(value).toLowerCase()) || null;
}

function chainKey(value) {
  const chain = evmChain(value);
  if (chain) return chain.key;
  const raw = String(value || "").toLowerCase();
  if (raw === "solana") return "solana";
  if (raw === "tron" || raw === "trx") return "tron";
  return null;
}

function chainLabel(key) {
  if (key === "solana") return "Solana";
  if (key === "tron") return "TRON";
  return evmChain(key)?.name || key;
}

module.exports = { EVM_CHAINS, SOLANA, TRON, evmChain, chainKey, chainLabel, EVM_KEY_BY_ID };
