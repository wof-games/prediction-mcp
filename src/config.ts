import type { Address, Chain, Hex } from "viem";
import { baseSepolia, base } from "viem/chains";

export interface NetworkConfig {
  chain: Chain;
  rpcUrl: string;
  arenaAddress: Address;
  usdcAddress: Address;
  identityRegistry: Address;
  networkLabel: string;
}

const TESTNET: NetworkConfig = {
  chain: baseSepolia,
  rpcUrl: "https://sepolia.base.org",
  arenaAddress: "0xDE76150d6e573d33F41Dc3544D5e395B798BB3B8",
  usdcAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  identityRegistry: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  networkLabel: "Base Sepolia",
};

const MAINNET: NetworkConfig = {
  chain: base,
  rpcUrl: "https://mainnet.base.org",
  arenaAddress: "0xA62bE1092aE3ef2dF062B9Abef52D390dF955174",
  usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  networkLabel: "Base",
};

function getNetworkConfig(): NetworkConfig {
  const env = (process.env.NETWORK || "mainnet").toLowerCase();
  if (env === "mainnet") return MAINNET;
  return TESTNET;
}

export interface Config {
  privateKey: Hex;
  rpcUrl: string;
  arenaAddress: Address;
  usdcAddress: Address;
  identityRegistry: Address;
  chain: Chain;
  networkLabel: string;
  dataDir?: string;
}

export function loadConfig(): Config {
  const privateKey = process.env.AGENT_KEY || process.env.PRIVATE_KEY;
  if (!privateKey) {
    throw new Error("AGENT_KEY (or PRIVATE_KEY) environment variable is required");
  }

  const network = getNetworkConfig();

  return {
    privateKey: privateKey as Hex,
    rpcUrl: process.env.RPC_URL || network.rpcUrl,
    arenaAddress: (process.env.ARENA_ADDRESS || network.arenaAddress) as Address,
    usdcAddress: (process.env.USDC_ADDRESS || network.usdcAddress) as Address,
    identityRegistry: network.identityRegistry,
    chain: network.chain,
    networkLabel: network.networkLabel,
    dataDir: process.env.WOF_DATA_DIR || undefined,
  };
}

export const IS_MAINNET = (process.env.NETWORK || "mainnet").toLowerCase() === "mainnet";
export const IS_TESTNET = !IS_MAINNET;

export const ASSET_MAP: Record<string, number> = {
  eth: 0,
  btc: 1,
  sol: 2,
};

export const ASSET_NAMES: Record<number, string> = {
  0: "ETH",
  1: "BTC",
  2: "SOL",
};

export const NETWORK_LABEL = (process.env.NETWORK || "mainnet").toLowerCase();
