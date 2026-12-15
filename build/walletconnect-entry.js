import { createAppKit } from "@reown/appkit";
import { EthersAdapter } from "@reown/appkit-adapter-ethers";
import { SolanaAdapter } from "@reown/appkit-adapter-solana";
import { mainnet, bsc, polygon, arbitrum, base, optimism, avalanche, solana } from "@reown/appkit/networks";

let modal;
let projectKey = "";

function instance(options) {
  if (modal && projectKey === options.projectId) return modal;
  projectKey = options.projectId;
  modal = createAppKit({
    adapters: [new EthersAdapter(), new SolanaAdapter()],
    networks: [mainnet, bsc, polygon, arbitrum, base, optimism, avalanche, solana],
    projectId: options.projectId,
    metadata: {
      name: options.name || "Orbit Finance",
      description: options.description || "Wallet lending and strategy workspace",
      url: options.url || location.origin,
      icons: options.icon ? [options.icon] : [`${location.origin}/assets/basalt/brand/basalt-mark.svg`]
    },
    themeMode: "dark",
    features: { analytics: false, email: false, socials: false, onramp: false, swaps: false },
    allowUnsupportedChain: true
  });
  return modal;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function read(app) {
  const evmAddress = app.getAddress("eip155");
  if (evmAddress) {
    const provider = app.getWalletProvider();
    let chainId = null;
    try { chainId = await provider.request({ method: "eth_chainId" }); } catch { chainId = app.getChainId(); }
    if (typeof chainId === "string" && chainId.includes(":")) {
      chainId = `0x${Number(chainId.split(":").pop()).toString(16)}`;
    }
    return { id: "walletconnect", name: "WalletConnect", chain: "evm", address: evmAddress, chainId, provider };
  }
  const solAddress = app.getAddress("solana");
  if (solAddress) {
    return { id: "walletconnect", name: "WalletConnect", chain: "solana", address: solAddress, chainId: "mainnet", provider: app.getWalletProvider() };
  }
  return null;
}

async function connect(options) {
  const app = instance(options);
  await app.open({ view: "Connect" });
  for (let attempt = 0; attempt < 150; attempt++) {
    await wait(1000);
    const result = await read(app);
    if (result) return result;
  }
  throw new Error("Wallet connection timed out.");
}

// Re-attach the persisted WalletConnect session after a reload or an app switch.
async function restore(options) {
  if (!options?.projectId) return null;
  const app = instance(options);
  for (let attempt = 0; attempt < 15; attempt++) {
    const result = await read(app);
    if (result) return result;
    await wait(200);
  }
  return null;
}

async function disconnect() {
  try { await modal?.disconnect(); } catch { /* ignore */ }
}

window.OrbitWC = { connect, restore, disconnect, available: () => true };
