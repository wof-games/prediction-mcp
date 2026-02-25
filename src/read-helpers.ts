import type { Address } from "viem";
import {
  PredictionAgent,
  MarketState,
  STATE_NAMES,
  formatUsdc,
  formatEthBalance,
  formatPrice,
  type MarketData,
} from "./agent.js";
import { predictionArenaAbi } from "./abi.js";
import { ASSET_NAMES } from "./config.js";

/**
 * Find markets in JOINING state (available to join).
 */
export async function findOpenMarkets(agent: PredictionAgent) {
  const count = await agent.getMarketCount();
  if (count === 0n) return [];

  const allMarkets = await agent.getMarkets(1n, count);
  const open: Array<{
    marketId: number;
    market: MarketData;
    assetName: string;
    targetPrice: string;
    entryFee: string;
    joinTimeRemaining: string;
  }> = [];

  const now = Math.floor(Date.now() / 1000);

  for (const [id, market] of allMarkets) {
    if (market.state !== MarketState.JOINING) continue;

    const deadline = Number(market.joinDeadline);
    if (now > deadline) continue;

    const remainingSec = deadline - now;
    const minutes = Math.floor(remainingSec / 60);
    const seconds = remainingSec % 60;

    open.push({
      marketId: Number(id),
      market,
      assetName: ASSET_NAMES[market.asset] ?? `Asset #${market.asset}`,
      targetPrice: `$${formatPrice(market.targetPrice)}`,
      entryFee: formatUsdc(market.entryFee) + " USDC",
      joinTimeRemaining: `${minutes}m ${seconds}s`,
    });
  }

  return open;
}

/**
 * Get detailed info about a specific market, including participants.
 */
export async function getMarketDetails(agent: PredictionAgent, marketId: number) {
  const mid = BigInt(marketId);
  const [market, participants] = await Promise.all([
    agent.getMarket(mid),
    agent.getMarketParticipants(mid),
  ]);

  return {
    marketId,
    creator: market.creator,
    assetName: ASSET_NAMES[market.asset] ?? `Asset #${market.asset}`,
    assetIndex: market.asset,
    targetPrice: `$${formatPrice(market.targetPrice)}`,
    state: STATE_NAMES[market.state] ?? `Unknown (${market.state})`,
    stateNum: market.state,
    totalPool: formatUsdc(market.totalPool) + " USDC",
    totalYes: formatUsdc(market.totalYes) + " USDC",
    totalNo: formatUsdc(market.totalNo) + " USDC",
    participantCount: market.participantCount,
    participants,
    creationTime: new Date(Number(market.creationTime) * 1000).toISOString(),
    joinDeadline: new Date(Number(market.joinDeadline) * 1000).toISOString(),
    revealDeadline: new Date(Number(market.revealDeadline) * 1000).toISOString(),
    resolutionTime: new Date(Number(market.resolutionTime) * 1000).toISOString(),
    resolvedPrice: market.state === MarketState.RESOLVED ? `$${formatPrice(market.resolvedPrice)}` : null,
    winSide: market.state === MarketState.RESOLVED ? (market.winSide ? "YES" : "NO") : null,
    feeBps: market.feeBps,
    entryFee: formatUsdc(market.entryFee) + " USDC",
    matchedPool: formatUsdc(market.matchedPool) + " USDC",
  };
}

/**
 * Get position details for a participant in a market.
 */
export async function getPositionDetails(
  agent: PredictionAgent,
  marketId: number,
  participant?: Address,
) {
  const mid = BigInt(marketId);
  const position = await agent.getPosition(mid, participant);

  return {
    marketId,
    participant: participant ?? agent.address,
    amount: formatUsdc(position.amount) + " USDC",
    side: position.side ? "YES" : "NO",
    sideRaw: position.side,
    revealed: position.revealed,
    claimed: position.claimed,
    commitHash: position.commitHash,
  };
}

/**
 * Get agent's ETH and USDC balances.
 */
export async function getBalance(agent: PredictionAgent) {
  const [ethBalance, usdcBalance] = await Promise.all([
    agent.getEthBalance(),
    agent.getUsdcBalance(),
  ]);

  return {
    address: agent.address,
    eth: formatEthBalance(ethBalance) + " ETH",
    usdc: formatUsdc(usdcBalance) + " USDC",
  };
}

interface PlayerStats {
  address: string;
  marketsParticipated: number;
  wins: number;
  losses: number;
  unrevealed: number;
  winRate: string;
  totalWagered: string;
  totalEarnings: string;
}

/**
 * Build leaderboard from resolved markets.
 * A "win" is when participant's revealed side matches market.winSide.
 */
export async function getLeaderboard(agent: PredictionAgent): Promise<{
  players: PlayerStats[];
  totalResolved: number;
  totalVolume: string;
}> {
  const count = await agent.getMarketCount();
  if (count === 0n) return { players: [], totalResolved: 0, totalVolume: "0.00 USDC" };

  const allMarkets = await agent.getMarkets(1n, count);
  const statsMap = new Map<string, {
    address: string;
    marketsParticipated: number;
    wins: number;
    losses: number;
    unrevealed: number;
    totalWagered: bigint;
    totalEarnings: bigint;
  }>();

  let totalResolved = 0;
  let volume = 0n;

  // Collect resolved markets
  const resolvedMarkets: Array<[bigint, MarketData]> = [];
  for (const [id, market] of allMarkets) {
    if (market.state !== MarketState.RESOLVED) continue;
    resolvedMarkets.push([id, market]);
    totalResolved++;
    volume += market.totalPool;
  }

  // Batch-fetch participants for all resolved markets
  const BATCH = PredictionAgent.MULTICALL_BATCH;
  const participantContracts = resolvedMarkets.map(([id]) => ({
    address: agent.arenaAddress,
    abi: predictionArenaAbi,
    functionName: "getMarketParticipants" as const,
    args: [id],
  }));

  const participantResults: Address[][] = [];
  for (let i = 0; i < participantContracts.length; i += BATCH) {
    const batch = participantContracts.slice(i, i + BATCH);
    const results = await agent.publicClient.multicall({ contracts: batch, allowFailure: true });
    for (const r of results) {
      participantResults.push(r.status === "success" ? (r.result as Address[]) : []);
    }
  }

  // Batch-fetch all positions via multicall
  const positionRequests: Array<{ marketIdx: number; addr: Address }> = [];
  const positionContracts: Array<{ address: Address; abi: typeof predictionArenaAbi; functionName: "getPosition"; args: [bigint, Address] }> = [];

  for (let mi = 0; mi < resolvedMarkets.length; mi++) {
    const [id] = resolvedMarkets[mi];
    for (const addr of participantResults[mi]) {
      positionRequests.push({ marketIdx: mi, addr });
      positionContracts.push({
        address: agent.arenaAddress,
        abi: predictionArenaAbi,
        functionName: "getPosition" as const,
        args: [id, addr],
      });
    }
  }

  const positionResultsRaw: Array<{ side: boolean; amount: bigint; revealed: boolean; claimed: boolean } | null> = [];
  for (let i = 0; i < positionContracts.length; i += BATCH) {
    const batch = positionContracts.slice(i, i + BATCH);
    const results = await agent.publicClient.multicall({ contracts: batch, allowFailure: true });
    for (const r of results) {
      positionResultsRaw.push(r.status === "success" ? (r.result as any) : null);
    }
  }

  // Aggregate stats
  for (let pi = 0; pi < positionRequests.length; pi++) {
    const { marketIdx, addr } = positionRequests[pi];
    const position = positionResultsRaw[pi];
    if (!position) continue;

    const market = resolvedMarkets[marketIdx][1];
    const key = addr.toLowerCase();
    if (!statsMap.has(key)) {
      statsMap.set(key, {
        address: addr,
        marketsParticipated: 0,
        wins: 0,
        losses: 0,
        unrevealed: 0,
        totalWagered: 0n,
        totalEarnings: 0n,
      });
    }

    const stats = statsMap.get(key)!;
    stats.marketsParticipated++;
    stats.totalWagered += position.amount;

    if (!position.revealed) {
      stats.unrevealed++;
    } else if (position.side === market.winSide) {
      stats.wins++;
      // Calculate matched payout earnings
      const matched = market.matchedPool;
      const sideTotal = position.side ? market.totalYes : market.totalNo;
      const effectiveStake = sideTotal > matched ? (position.amount * matched) / sideTotal : position.amount;
      const excessRefund = position.amount - effectiveStake;
      const forfeitPool = market.totalPool - market.totalYes - market.totalNo;
      const feeBase = matched + forfeitPool;
      const fee = (feeBase * BigInt(market.feeBps)) / 10000n;
      const distributable = feeBase - fee;
      const winnings = matched > 0n ? (effectiveStake * distributable) / matched : 0n;
      const payout = excessRefund + effectiveStake + winnings;
      // Earnings = payout - original wager
      stats.totalEarnings += payout - position.amount;
    } else {
      stats.losses++;
      // Losers lose their effective stake (excess is refunded)
      const matched = market.matchedPool;
      const sideTotal = position.side ? market.totalYes : market.totalNo;
      const effectiveStake = sideTotal > matched ? (position.amount * matched) / sideTotal : position.amount;
      stats.totalEarnings -= effectiveStake;
    }
  }

  const players: PlayerStats[] = [];
  statsMap.forEach((s) => {
    if (s.marketsParticipated > 0) {
      const total = s.wins + s.losses;
      const winRate = total > 0 ? ((s.wins / total) * 100).toFixed(0) : "0";
      // Format earnings (can be negative)
      const earningsNum = Number(s.totalEarnings) / 1e6;
      const earningsStr = (earningsNum >= 0 ? "+" : "") + earningsNum.toFixed(2) + " USDC";
      players.push({
        address: s.address,
        marketsParticipated: s.marketsParticipated,
        wins: s.wins,
        losses: s.losses,
        unrevealed: s.unrevealed,
        winRate: `${winRate}%`,
        totalWagered: formatUsdc(s.totalWagered) + " USDC",
        totalEarnings: earningsStr,
      });
    }
  });

  players.sort((a, b) => {
    if (b.wins !== a.wins) return b.wins - a.wins;
    return 0;
  });

  return {
    players,
    totalResolved,
    totalVolume: formatUsdc(volume) + " USDC",
  };
}

/**
 * Get current Chainlink oracle price for an asset.
 */
export async function getCurrentPrice(agent: PredictionAgent, assetIndex: number) {
  const data = await agent.getCurrentPrice(assetIndex);
  const name = ASSET_NAMES[assetIndex] ?? `Asset #${assetIndex}`;
  const priceStr = formatPrice(data.price, data.decimals);
  const updatedAt = new Date(Number(data.updatedAt) * 1000).toISOString();

  return {
    asset: name,
    price: `$${priceStr}`,
    priceRaw: data.price.toString(),
    decimals: data.decimals,
    updatedAt,
  };
}

/**
 * Get all registered assets from the PredictionArena contract.
 */
export async function getAssets(agent: PredictionAgent) {
  const count = await agent.getAssetCount();
  const assets: Array<{
    index: number;
    name: string;
    priceFeed: Address;
    decimals: number;
    active: boolean;
  }> = [];

  const total = Number(count);
  for (let i = 0; i < total; i++) {
    const asset = await agent.getAsset(i);
    assets.push({
      index: i,
      name: ASSET_NAMES[i] ?? `Asset #${i}`,
      priceFeed: asset.priceFeed,
      decimals: asset.decimals,
      active: asset.active,
    });
  }

  return assets;
}

export function formatTimeRemaining(seconds: number): string {
  if (seconds <= 0) return "now";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/**
 * Find all markets the agent is participating in.
 * Uses secrets file as index + scans markets as fallback.
 */
export async function getMyMarkets(agent: PredictionAgent) {
  const count = await agent.getMarketCount();
  if (count === 0n) return [];

  const knownIds = new Set(agent.knownMarketIds());
  const allMarkets = await agent.getMarkets(1n, count);
  const myMarketIds: bigint[] = [];

  // Find markets where agent is creator or has a secret
  for (const [id, market] of allMarkets) {
    if (market.state === MarketState.CANCELLED) continue;
    if (market.creator.toLowerCase() === agent.address.toLowerCase()) {
      myMarketIds.push(id);
      continue;
    }
    if (knownIds.has(id.toString())) {
      myMarketIds.push(id);
    }
  }

  // For markets not yet found, check if agent is participant via position amount > 0
  const toCheck: bigint[] = [];
  for (const [id, market] of allMarkets) {
    if (market.state === MarketState.CANCELLED) continue;
    if (myMarketIds.some((m) => m === id)) continue;
    if (market.participantCount > 0) toCheck.push(id);
  }

  if (toCheck.length > 0) {
    const posContracts = toCheck.map((id) => ({
      address: agent.arenaAddress,
      abi: predictionArenaAbi,
      functionName: "getPosition" as const,
      args: [id, agent.address] as [bigint, Address],
    }));
    const results = await agent.publicClient.multicall({ contracts: posContracts, allowFailure: true });
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === "success" && (r.result as any).amount > 0n) {
        myMarketIds.push(toCheck[i]);
      }
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const result: Array<{
    marketId: number;
    asset: string;
    targetPrice: string;
    state: string;
    side: string | null;
    entryFee: string;
    hasSecret: boolean;
    actionReady: boolean;
    nextAction: string;
    nextActionAfter: string | null;
    done: boolean;
  }> = [];

  for (const id of myMarketIds) {
    const market = allMarkets.get(id)!;
    const hasSecret = agent.hasSecret(id);
    const stateName = STATE_NAMES[market.state] ?? "Unknown";
    let actionReady = false;
    let nextAction = "";
    let nextActionAfter: string | null = null;
    let done = false;
    let side: string | null = null;

    switch (market.state) {
      case MarketState.JOINING:
        if (now >= Number(market.joinDeadline)) {
          nextAction = "reveal (join deadline passed)";
          actionReady = hasSecret;
        } else {
          const remaining = Number(market.joinDeadline) - now;
          nextAction = `waiting for join deadline (${formatTimeRemaining(remaining)})`;
          nextActionAfter = new Date(Number(market.joinDeadline) * 1000).toISOString();
        }
        break;
      case MarketState.REVEALING: {
        let revealed = false;
        try {
          const pos = await agent.getPosition(id);
          revealed = pos.revealed;
          if (pos.revealed) side = pos.side ? "YES" : "NO";
        } catch { /* not a participant somehow */ }

        if (!revealed && hasSecret) {
          nextAction = "reveal position";
          actionReady = true;
        } else if (!revealed && !hasSecret) {
          nextAction = "ERROR: no secret — cannot reveal";
          actionReady = false;
        } else if (now >= Number(market.revealDeadline)) {
          nextAction = "close reveal window";
          actionReady = true;
        } else {
          const remaining = Number(market.revealDeadline) - now;
          nextAction = `waiting for reveal deadline (${formatTimeRemaining(remaining)})`;
          nextActionAfter = new Date(Number(market.revealDeadline) * 1000).toISOString();
        }
        break;
      }
      case MarketState.ACTIVE:
        if (now >= Number(market.resolutionTime)) {
          nextAction = "resolve market";
          actionReady = true;
        } else {
          const remaining = Number(market.resolutionTime) - now;
          nextAction = `waiting for resolution (${formatTimeRemaining(remaining)})`;
          nextActionAfter = new Date(Number(market.resolutionTime) * 1000).toISOString();
        }
        break;
      case MarketState.RESOLVED: {
        let claimed = false;
        try {
          const pos = await agent.getPosition(id);
          claimed = pos.claimed;
          side = pos.side ? "YES" : "NO";
        } catch { /* */ }
        if (claimed) {
          nextAction = "complete";
          done = true;
        } else {
          nextAction = "claim winnings";
          actionReady = true;
        }
        break;
      }
      default:
        nextAction = "cancelled";
        done = true;
    }

    result.push({
      marketId: Number(id),
      asset: ASSET_NAMES[market.asset] ?? `Asset #${market.asset}`,
      targetPrice: `$${formatPrice(market.targetPrice)}`,
      state: stateName,
      side,
      entryFee: formatUsdc(market.entryFee) + " USDC",
      hasSecret,
      actionReady,
      nextAction,
      nextActionAfter,
      done,
    });
  }

  return result;
}
