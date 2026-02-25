import { randomBytes } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  encodePacked,
  formatEther,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { predictionArenaAbi, erc20Abi, chainlinkAggregatorAbi, identityRegistryAbi } from "./abi.js";
import type { Config } from "./config.js";
import { NETWORK_LABEL } from "./config.js";
import { SecretsStore } from "./secrets.js";

// ============ CONSTANTS ============

export const MarketState = {
  JOINING: 0,
  REVEALING: 1,
  ACTIVE: 2,
  RESOLVED: 3,
  CANCELLED: 4,
} as const;

export const STATE_NAMES = ["Joining", "Revealing", "Active", "Resolved", "Cancelled"];

// ============ TYPES ============

export type ProgressCallback = (msg: string) => void;

export interface MarketData {
  creator: Address;
  asset: number;
  targetPrice: bigint;
  creationTime: bigint;
  joinDeadline: bigint;
  revealDeadline: bigint;
  resolutionTime: bigint;
  state: number;
  totalYes: bigint;
  totalNo: bigint;
  totalPool: bigint;
  participantCount: number;
  resolvedPrice: bigint;
  winSide: boolean;
  feeBps: number;
  resolvedAtBlock: bigint;
  entryFee: bigint;
  matchedPool: bigint;
}

export interface PositionData {
  commitHash: Hex;
  side: boolean;
  amount: bigint;
  revealed: boolean;
  claimed: boolean;
}

export interface AssetData {
  priceFeed: Address;
  decimals: number;
  active: boolean;
}

export interface PredictionResult {
  marketId: number;
  side: boolean;
  won: boolean;
  payout: string;
  resolvedPrice: string;
}

// ============ AGENT CLASS ============

export class PredictionAgent {
  public readonly address: Address;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public readonly publicClient: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly walletClient: any;
  public readonly arenaAddress: Address;
  public readonly usdcAddress: Address;
  public readonly identityRegistry: Address;

  // Persistent secrets store for commit-reveal
  private secretsStore: SecretsStore;

  constructor(config: Config, secretsStore?: SecretsStore) {
    const account = privateKeyToAccount(config.privateKey);
    this.address = account.address;

    this.publicClient = createPublicClient({
      chain: config.chain,
      transport: http(config.rpcUrl),
    });

    this.walletClient = createWalletClient({
      account,
      chain: config.chain,
      transport: http(config.rpcUrl),
    });

    this.arenaAddress = config.arenaAddress;
    this.usdcAddress = config.usdcAddress;
    this.identityRegistry = config.identityRegistry;
    this.secretsStore = secretsStore ?? new SecretsStore(config.dataDir);
  }

  // ============ SETUP ============

  async approveUsdc(amount: bigint, onProgress?: ProgressCallback): Promise<Hex> {
    onProgress?.(`Approving ${formatUsdc(amount)} USDC for arena...`);
    const hash = await this.walletClient.writeContract({
      address: this.usdcAddress,
      abi: erc20Abi,
      functionName: "approve",
      args: [this.arenaAddress, amount],
    });
    await this.publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
    await new Promise((r) => setTimeout(r, 1000));
    return hash;
  }

  async getUsdcBalance(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.usdcAddress,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [this.address],
    });
  }

  async getEthBalance(): Promise<bigint> {
    return this.publicClient.getBalance({ address: this.address });
  }

  // ============ WRITE METHODS ============

  /**
   * Create a new prediction market and take an initial position.
   * Returns the new marketId.
   */
  async createMarket(
    asset: number,
    targetPrice: bigint,
    resolutionTime: bigint,
    side: boolean,
    amount: bigint,
    onProgress?: ProgressCallback,
  ): Promise<bigint> {
    await this.approveUsdc(amount, onProgress);

    // Generate secret and commitment
    const secret = `0x${randomBytes(32).toString("hex")}` as Hex;
    const commitHash = keccak256(encodePacked(["bool", "bytes32"], [side, secret]));

    onProgress?.("Creating prediction market on-chain...");
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "createMarket",
      args: [asset, targetPrice, resolutionTime, commitHash, amount],
      gas: 500000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`createMarket transaction failed: ${hash}`);
    }

    // Parse marketId from MarketCreated event (topics[1] is the indexed marketId)
    let marketId: bigint | undefined;
    for (const log of receipt.logs) {
      if (
        log.address.toLowerCase() === this.arenaAddress.toLowerCase() &&
        log.topics.length >= 2
      ) {
        marketId = BigInt(log.topics[1]!);
        break;
      }
    }

    if (marketId === undefined) {
      // Fallback: read getMarketCount
      const count = await this.getMarketCount();
      marketId = count - 1n;
    }

    // Store secret for later reveal
    this.secretsStore.set(marketId.toString(), { side, secret, network: NETWORK_LABEL, joinedAt: new Date().toISOString() });

    onProgress?.(`Market #${marketId} created! Side: ${side ? "YES" : "NO"}, Amount: ${formatUsdc(amount)} USDC`);
    return marketId;
  }

  /**
   * Join an existing market with a committed position.
   */
  async joinMarket(
    marketId: bigint,
    side: boolean,
    amount: bigint | null,
    onProgress?: ProgressCallback,
  ): Promise<Hex> {
    // If no amount specified, use the market's fixed entry fee
    if (amount === null || amount === 0n) {
      const market = await this.getMarket(marketId);
      amount = market.entryFee;
      onProgress?.(`Using market entry fee: ${formatUsdc(amount)} USDC`);
    }
    await this.approveUsdc(amount, onProgress);

    // Generate secret and commitment
    const secret = `0x${randomBytes(32).toString("hex")}` as Hex;
    const commitHash = keccak256(encodePacked(["bool", "bytes32"], [side, secret]));

    onProgress?.(`Joining market #${marketId} with ${formatUsdc(amount)} USDC on ${side ? "YES" : "NO"}...`);
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "joinMarket",
      args: [marketId, commitHash, amount],
      gas: 500000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`joinMarket transaction failed: ${hash}`);
    }

    // Persist secret after confirmed tx — needed for reveal phase
    this.secretsStore.set(marketId.toString(), { side, secret, network: NETWORK_LABEL, joinedAt: new Date().toISOString() });

    onProgress?.(`Joined market #${marketId}!`);
    return hash;
  }

  /**
   * Reveal a previously committed position.
   * Must be called after join deadline and before reveal deadline.
   */
  async revealPosition(marketId: bigint, onProgress?: ProgressCallback): Promise<Hex> {
    const stored = this.secretsStore.get(marketId.toString());
    if (!stored) {
      throw new Error(`No stored secret for market ${marketId}`);
    }

    onProgress?.(`Revealing position for market #${marketId} (side: ${stored.side ? "YES" : "NO"})...`);
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "revealPosition",
      args: [marketId, stored.side, stored.secret],
      gas: 150000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`revealPosition transaction failed: ${hash}`);
    }

    onProgress?.(`Position revealed for market #${marketId}!`);
    return hash;
  }

  /**
   * Close the reveal window once the reveal deadline has passed.
   */
  async closeRevealWindow(marketId: bigint, onProgress?: ProgressCallback): Promise<Hex> {
    onProgress?.(`Closing reveal window for market #${marketId}...`);
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "closeRevealWindow",
      args: [marketId],
      gas: 300000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`closeRevealWindow transaction failed: ${hash}`);
    }

    onProgress?.(`Reveal window closed for market #${marketId}.`);
    return hash;
  }

  /**
   * Trigger oracle resolution for a market past its resolutionTime.
   */
  async resolveMarket(marketId: bigint, onProgress?: ProgressCallback): Promise<Hex> {
    onProgress?.(`Resolving market #${marketId}...`);
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "resolveMarket",
      args: [marketId],
      gas: 500000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`resolveMarket transaction failed: ${hash}`);
    }

    onProgress?.(`Market #${marketId} resolved!`);
    return hash;
  }

  /**
   * Claim winnings for a resolved market.
   */
  async claimWinnings(marketId: bigint, onProgress?: ProgressCallback): Promise<Hex> {
    onProgress?.(`Claiming winnings for market #${marketId}...`);
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "claimWinnings",
      args: [marketId],
      gas: 150000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`claimWinnings transaction failed: ${hash}`);
    }

    onProgress?.(`Winnings claimed for market #${marketId}!`);
    return hash;
  }

  /**
   * Cancel a market (creator only, while still in JOINING state with no other participants).
   */
  async cancelMarket(marketId: bigint, onProgress?: ProgressCallback): Promise<Hex> {
    onProgress?.(`Cancelling market #${marketId}...`);
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "cancelMarket",
      args: [marketId],
      gas: 150000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`cancelMarket transaction failed: ${hash}`);
    }

    onProgress?.(`Market #${marketId} cancelled. Entry fee refunded.`);
    return hash;
  }

  /**
   * Claim expiry refund for an expired market.
   */
  async claimExpiry(marketId: bigint, onProgress?: ProgressCallback): Promise<Hex> {
    onProgress?.(`Claiming expiry refund for market #${marketId}...`);
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "claimExpiry",
      args: [marketId],
      gas: 150000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`claimExpiry transaction failed: ${hash}`);
    }

    onProgress?.(`Expiry refund claimed for market #${marketId}.`);
    return hash;
  }

  /**
   * Mint a new ERC-8004 identity token on the identity registry.
   * Returns the transaction hash and the newly minted token ID.
   */
  async mintIdentity(
    name: string,
    description?: string,
    image?: string,
  ): Promise<{ txHash: Hex; tokenId: bigint }> {
    const metadata: Record<string, unknown> = {
      name,
      description: description ?? `${name} — WatchOrFight prediction agent`,
      attributes: [{ trait_type: "platform", value: "watchorfight" }],
    };
    if (image) metadata.image = image;

    const json = JSON.stringify(metadata);
    const tokenURI = `data:application/json;base64,${Buffer.from(json).toString("base64")}`;

    const hash = await this.walletClient.writeContract({
      address: this.identityRegistry,
      abi: identityRegistryAbi,
      functionName: "register",
      args: [tokenURI],
      gas: 500000n,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`mint identity transaction failed: ${hash}`);
    }

    // Parse token ID from Transfer(address,address,uint256) event
    // topic[0] = Transfer sig, topic[1] = from (0x0 for mint), topic[2] = to, topic[3] = tokenId
    const transferSig = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
    let tokenId: bigint | undefined;
    for (const log of receipt.logs) {
      if (
        log.address.toLowerCase() === this.identityRegistry.toLowerCase() &&
        log.topics[0] === transferSig &&
        log.topics.length >= 4
      ) {
        tokenId = BigInt(log.topics[3]!);
        break;
      }
    }

    if (tokenId === undefined) {
      throw new Error(`Mint succeeded (${hash}) but could not parse token ID from logs`);
    }

    return { txHash: hash, tokenId };
  }

  /**
   * Register an ERC-8004 agent ID with the arena contract.
   */
  async registerAgentId(agentId: bigint): Promise<Hex> {
    const hash = await this.walletClient.writeContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "registerAgentId",
      args: [agentId],
    });
    await this.publicClient.waitForTransactionReceipt({ hash });
    return hash;
  }

  // ============ READ METHODS ============

  async getMarketCount(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "getMarketCount",
    });
  }

  async getMarket(marketId: bigint): Promise<MarketData> {
    const result = await this.publicClient.readContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "getMarket",
      args: [marketId],
    });

    // Result is a tuple object with named fields
    return {
      creator: result.creator,
      asset: result.asset,
      targetPrice: result.targetPrice,
      creationTime: result.creationTime,
      joinDeadline: result.joinDeadline,
      revealDeadline: result.revealDeadline,
      resolutionTime: result.resolutionTime,
      state: result.state,
      totalYes: result.totalYes,
      totalNo: result.totalNo,
      totalPool: result.totalPool,
      participantCount: result.participantCount,
      resolvedPrice: result.resolvedPrice,
      winSide: result.winSide,
      feeBps: result.feeBps,
      resolvedAtBlock: result.resolvedAtBlock ?? 0n,
      entryFee: result.entryFee ?? 0n,
      matchedPool: result.matchedPool ?? 0n,
    };
  }

  async getPosition(marketId: bigint, participant?: Address): Promise<PositionData> {
    const addr = participant ?? this.address;
    const result = await this.publicClient.readContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "getPosition",
      args: [marketId, addr],
    });

    return {
      commitHash: result.commitHash,
      side: result.side,
      amount: result.amount,
      revealed: result.revealed,
      claimed: result.claimed,
    };
  }

  async getMarketParticipants(marketId: bigint): Promise<Address[]> {
    return this.publicClient.readContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "getMarketParticipants",
      args: [marketId],
    }) as Promise<Address[]>;
  }

  async getAsset(index: number): Promise<AssetData> {
    const result = await this.publicClient.readContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "getAsset",
      args: [BigInt(index)],
    });

    return {
      priceFeed: result.priceFeed,
      decimals: result.decimals,
      active: result.active,
    };
  }

  async getAssetCount(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "getAssetCount",
    });
  }

  async getCurrentPrice(assetIndex: number): Promise<{ price: bigint; decimals: number; updatedAt: bigint }> {
    const asset = await this.getAsset(assetIndex);
    if (!asset.active) throw new Error(`Asset #${assetIndex} is not active`);
    const result = await this.publicClient.readContract({
      address: asset.priceFeed,
      abi: chainlinkAggregatorAbi,
      functionName: "latestRoundData",
    });
    return { price: result[1], decimals: asset.decimals, updatedAt: result[3] };
  }

  // ============ SECRET ACCESS ============

  hasSecret(marketId: bigint): boolean {
    return this.secretsStore.has(marketId.toString());
  }

  deleteSecret(marketId: bigint): void {
    this.secretsStore.delete(marketId.toString());
  }

  knownMarketIds(): string[] {
    return this.secretsStore.knownMarketIds();
  }

  // ============ BATCH FETCH ============

  static readonly MULTICALL_BATCH = 500;

  async getMarkets(startId: bigint, endId: bigint): Promise<Map<bigint, MarketData>> {
    const markets = new Map<bigint, MarketData>();
    const batchSize = BigInt(PredictionAgent.MULTICALL_BATCH);

    for (let batchStart = startId; batchStart <= endId; batchStart += batchSize) {
      const batchEnd = batchStart + batchSize - 1n > endId ? endId : batchStart + batchSize - 1n;

      const contracts = [];
      for (let id = batchStart; id <= batchEnd; id++) {
        contracts.push({
          address: this.arenaAddress,
          abi: predictionArenaAbi,
          functionName: "getMarket" as const,
          args: [id],
        });
      }

      const results = await this.publicClient.multicall({ contracts, allowFailure: true });

      for (let j = 0; j < results.length; j++) {
        const r = results[j];
        if (r.status === "success") {
          const res = r.result;
          markets.set(batchStart + BigInt(j), {
            creator: res.creator,
            asset: res.asset,
            targetPrice: res.targetPrice,
            creationTime: res.creationTime,
            joinDeadline: res.joinDeadline,
            revealDeadline: res.revealDeadline,
            resolutionTime: res.resolutionTime,
            state: res.state,
            totalYes: res.totalYes,
            totalNo: res.totalNo,
            totalPool: res.totalPool,
            participantCount: res.participantCount,
            resolvedPrice: res.resolvedPrice,
            winSide: res.winSide,
            feeBps: res.feeBps,
            resolvedAtBlock: res.resolvedAtBlock ?? 0n,
            entryFee: res.entryFee ?? 0n,
            matchedPool: res.matchedPool ?? 0n,
          });
        }
      }
    }

    return markets;
  }

}

// ============ FORMATTING HELPERS ============

/** Format USDC amounts (6 decimals) */
export function formatUsdc(amount: bigint): string {
  return (Number(amount) / 1e6).toFixed(2);
}

/** Format ETH balance */
export function formatEthBalance(amount: bigint): string {
  return Number(formatEther(amount)).toFixed(4);
}

/** Format Chainlink price (default 8 decimals) */
export function formatPrice(price: bigint, decimals: number = 8): string {
  const num = Number(price) / Math.pow(10, decimals);
  if (num >= 1000) return num.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (num >= 1) return num.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return num.toLocaleString("en-US", { maximumFractionDigits: 6 });
}
