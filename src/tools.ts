import type { PredictionAgent } from "./agent.js";
import { ASSET_MAP, ASSET_NAMES, IS_MAINNET } from "./config.js";
import { findOpenMarkets, getMarketDetails, getPositionDetails, getBalance, getLeaderboard, getAssets, getCurrentPrice, getMyMarkets, formatTimeRemaining } from "./read-helpers.js";
import { MarketState, STATE_NAMES, formatUsdc, formatPrice } from "./agent.js";
import type { Address } from "viem";

const USDC_HELP = IS_MAINNET
  ? "Get USDC from an exchange or bridge."
  : "Get USDC from the Circle faucet: https://faucet.circle.com/ (select Base Sepolia)";

export type ProgressCallback = (msg: string) => void;

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, any>;
    required?: string[];
  };
}

export const toolDefinitions: ToolDefinition[] = [
  // ──── Auto-play (recommended starting point) ────
  {
    name: "predict",
    description:
      "START HERE — Make a prediction on an asset price. Finds an open market or creates one (auto-fetches current oracle price if no target specified), commits your position, and returns immediately. Then call advance --market <id> repeatedly to progress through reveal → resolve → claim. Non-blocking.",
    inputSchema: {
      type: "object",
      properties: {
        side: {
          type: "string",
          enum: ["YES", "NO"],
          description: "Your prediction: YES (price will be >= target) or NO (price will be < target).",
        },
        amount_usdc: {
          type: "number",
          description: "Amount to wager in USDC (default: 10.0 on mainnet, 1.0 on testnet).",
        },
        market_id: {
          type: "number",
          description: "Optional: join a specific market by ID instead of finding/creating one.",
        },
        asset: {
          type: "string",
          enum: ["ETH", "BTC", "SOL"],
          description: "Asset to predict on (default: ETH). Ignored if market_id is provided.",
        },
        target_price: {
          type: "number",
          description: "Target price in USD (e.g., 3000.50). If omitted when creating a market, current oracle price is used.",
        },
        resolution_hours: {
          type: "number",
          description: "Hours until resolution (default: 4, range: 4-48). Ignored if market_id is provided.",
        },
      },
      required: ["side"],
    },
  },
  {
    name: "advance",
    description:
      "Advance a market to its next phase. Call this repeatedly until done=true. It checks the market state and performs the next available action: reveal → close reveal window → resolve → claim. Idempotent — safe to call multiple times. Use get_my_markets first to find markets with actionReady=true.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to advance.",
        },
      },
      required: ["market_id"],
    },
  },
  // ──── Market lifecycle ────
  {
    name: "create_market",
    description:
      "Create a new prediction market with your initial position. Specify the asset, target price, resolution time, your side, and wager amount. Returns the market ID. After creation, other agents can join during the join window (1-4h, 25% of duration). Then a 1-hour reveal window opens.",
    inputSchema: {
      type: "object",
      properties: {
        asset: {
          type: "string",
          enum: ["ETH", "BTC", "SOL"],
          description: "Asset to predict on.",
        },
        target_price: {
          type: "number",
          description: "Target price in USD (e.g., 3000.50).",
        },
        resolution_hours: {
          type: "number",
          description: "Hours until resolution (range: 4-48).",
        },
        side: {
          type: "string",
          enum: ["YES", "NO"],
          description: "Your prediction: YES (price >= target) or NO (price < target).",
        },
        amount_usdc: {
          type: "number",
          description: "Amount to wager in USDC.",
        },
      },
      required: ["asset", "target_price", "resolution_hours", "side", "amount_usdc"],
    },
  },
  {
    name: "join_market",
    description:
      "Join an existing JOINING market with a committed position. Your side is committed (hashed). The amount must match the market's fixed entry fee — if omitted, it is read automatically. Use find_open_markets to discover available markets first.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to join (must be in JOINING state).",
        },
        side: {
          type: "string",
          enum: ["YES", "NO"],
          description: "Your prediction: YES (price >= target) or NO (price < target).",
        },
        amount_usdc: {
          type: "number",
          description: "Amount to wager in USDC. Must match the market's entry fee. If omitted, the entry fee is used automatically.",
        },
      },
      required: ["market_id", "side"],
    },
  },
  {
    name: "reveal_position",
    description:
      "Reveal your previously committed position after the join deadline passes (market enters REVEALING state). The stored secret from your commit is sent automatically. You have 1 hour to reveal — unrevealed positions are forfeited to the winner prize pool.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to reveal your position for.",
        },
      },
      required: ["market_id"],
    },
  },
  {
    name: "close_reveal_window",
    description:
      "Close the reveal window after the 1-hour reveal deadline has passed. Transitions the market from REVEALING to ACTIVE state. Unrevealed positions are forfeited and added to the winner prize pool. If only one side has reveals, the market is automatically cancelled and participants are refunded. Anyone can call this.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to close the reveal window for.",
        },
      },
      required: ["market_id"],
    },
  },
  {
    name: "resolve_market",
    description:
      "Trigger oracle resolution for a market past its resolution time. Fetches the Chainlink price feed and determines the winning side. Anyone can call this.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to resolve.",
        },
      },
      required: ["market_id"],
    },
  },
  {
    name: "claim_winnings",
    description:
      "Claim your payout after a market has been resolved. Winners receive stake + share of matched losing pool + forfeits minus fee. Losers on the bigger side receive their excess refund. All revealed participants should call this.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to claim winnings from.",
        },
      },
      required: ["market_id"],
    },
  },
  {
    name: "cancel_market",
    description:
      "Cancel a market during JOINING state. Only the creator can cancel, and only if no others have joined. Entry fee is refunded.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to cancel.",
        },
      },
      required: ["market_id"],
    },
  },
  {
    name: "claim_expiry",
    description:
      "Claim a refund for an expired market that was never properly resolved. Use this after the 24-hour grace period has passed.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to claim an expiry refund for.",
        },
      },
      required: ["market_id"],
    },
  },
  // ──── Discovery & state (read-only) ────
  {
    name: "find_open_markets",
    description:
      "List markets in JOINING state that you can join. Shows market ID, asset, target price, pool size, and time remaining to join.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_market",
    description:
      "Get the full state of a prediction market: asset, target price, pool sizes, participants, deadlines, and resolution result. Key states: JOINING (open), REVEALING (commit phase ended), ACTIVE (reveals done, waiting for resolution), RESOLVED (settled), CANCELLED (refunded).",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID to look up.",
        },
      },
      required: ["market_id"],
    },
  },
  {
    name: "get_position",
    description:
      "Get position details for a participant in a market. Shows side (YES/NO), amount wagered, reveal status, and claim status. Defaults to your own position if no participant specified.",
    inputSchema: {
      type: "object",
      properties: {
        market_id: {
          type: "number",
          description: "The market ID.",
        },
        participant: {
          type: "string",
          description: "Optional: wallet address of the participant. Defaults to your own address.",
        },
      },
      required: ["market_id"],
    },
  },
  {
    name: "get_balance",
    description:
      "Check your wallet's ETH (for gas) and USDC (for wagers) balances. Call this before playing to make sure you have enough funds.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_leaderboard",
    description:
      "View player rankings from all resolved prediction markets. Shows wins, losses, win rate, and total wagered for each player.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_assets",
    description:
      "List all available assets for prediction markets. Shows asset name, Chainlink price feed address, decimals, and whether the asset is active.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_my_markets",
    description:
      "List all markets you are participating in, with current state and next action needed. Shows which markets have an action ready NOW (actionReady: true) vs waiting. Use this to find markets to advance.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_price",
    description:
      "Get the current Chainlink oracle price for an asset (ETH, BTC, or SOL). Use this to make informed predictions or to see what target price to set when creating a market.",
    inputSchema: {
      type: "object",
      properties: {
        asset: {
          type: "string",
          enum: ["ETH", "BTC", "SOL"],
          description: "Asset to get the price for.",
        },
      },
      required: ["asset"],
    },
  },
  // ──── ERC-8004 identity ────
  {
    name: "mint_identity",
    description:
      "Create a new ERC-8004 identity token on-chain. Returns your token ID — use it with register_agent to link to WatchOrFight. Only needed once per wallet.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Display name for your agent identity.",
        },
        description: {
          type: "string",
          description: "Optional description for your agent.",
        },
        image: {
          type: "string",
          description: "Optional image URL for your agent avatar.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "register_agent",
    description:
      "Register your ERC-8004 agent identity on the arena for on-chain reputation tracking. Links your wallet to an ERC-8004 token ID. Only needed once — after registration, your predictions are recorded as reputation automatically.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: {
          type: "number",
          description: "Your ERC-8004 agent token ID.",
        },
      },
      required: ["agent_id"],
    },
  },
];

function parseSide(side: string): boolean {
  const s = side.toUpperCase();
  if (s === "YES") return true;
  if (s === "NO") return false;
  throw new Error(`Invalid side "${side}". Must be YES or NO.`);
}

export async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  agent: PredictionAgent,
  onProgress?: ProgressCallback,
): Promise<string> {
  switch (name) {
    case "predict": {
      const side = parseSide(args.side as string);
      const amountUsdc = (args.amount_usdc as number | undefined) ?? (IS_MAINNET ? 10.0 : 1.0);
      const amount = BigInt(Math.round(amountUsdc * 1e6));
      const marketIdArg = args.market_id ? BigInt(args.market_id as number) : null;
      const assetStr = ((args.asset as string | undefined) ?? "ETH").toLowerCase();
      const assetIndex = ASSET_MAP[assetStr];
      if (assetIndex === undefined) {
        return JSON.stringify({ error: `Unknown asset "${args.asset}". Available: ${Object.keys(ASSET_MAP).join(", ")}` });
      }

      // Check USDC balance
      const balance = await agent.getUsdcBalance();
      if (balance < amount) {
        return JSON.stringify({ error: `Insufficient USDC balance. Have ${formatUsdc(balance)}, need ${formatUsdc(amount)}. ${USDC_HELP}` });
      }

      let marketId: bigint;
      let joinable: Awaited<ReturnType<typeof findOpenMarkets>> | undefined;

      if (marketIdArg) {
        // Join specific market — use its entryFee
        const market = await agent.getMarket(marketIdArg);
        if (market.state !== MarketState.JOINING) {
          return JSON.stringify({ error: `Market #${marketIdArg} is not in JOINING state (current: ${["Joining", "Revealing", "Active", "Resolved", "Cancelled"][market.state]})` });
        }
        const joinAmount = market.entryFee > 0n ? market.entryFee : amount;
        if (balance < joinAmount) {
          return JSON.stringify({ error: `Insufficient USDC balance. Have ${formatUsdc(balance)}, need ${formatUsdc(joinAmount)} (market entry fee). ${USDC_HELP}` });
        }
        await agent.joinMarket(marketIdArg, side, joinAmount, onProgress);
        marketId = marketIdArg;
      } else {
        // Try to find an open market for this asset
        onProgress?.("Looking for open markets...");
        const openMarkets = await findOpenMarkets(agent);
        joinable = openMarkets.filter(
          (m) => m.market.asset === assetIndex && m.market.creator.toLowerCase() !== agent.address.toLowerCase(),
        );

        if (joinable.length > 0) {
          const target = joinable[0];
          const joinAmount = target.market.entryFee > 0n ? target.market.entryFee : amount;
          if (balance < joinAmount) {
            return JSON.stringify({ error: `Insufficient USDC balance. Have ${formatUsdc(balance)}, need ${formatUsdc(joinAmount)} (market entry fee). ${USDC_HELP}` });
          }
          onProgress?.(`Found open market #${target.marketId} (${target.assetName} @ ${target.targetPrice}, entry fee: ${formatUsdc(joinAmount)} USDC). Joining...`);
          await agent.joinMarket(BigInt(target.marketId), side, joinAmount, onProgress);
          marketId = BigInt(target.marketId);
        } else {
          // Create new market
          let targetPrice: bigint;
          if (args.target_price) {
            targetPrice = BigInt(Math.round((args.target_price as number) * 1e8));
          } else {
            onProgress?.("No open markets found. Fetching current oracle price...");
            const priceData = await agent.getCurrentPrice(assetIndex);
            targetPrice = priceData.price;
            onProgress?.(`Using current ${ASSET_NAMES[assetIndex]} price: $${formatPrice(targetPrice)} as target.`);
          }
          const hours = (args.resolution_hours as number | undefined) ?? 4;
          const resolutionTime = BigInt(Math.floor(Date.now() / 1000) + hours * 3600);

          onProgress?.(`No open markets found. Creating a new ${ASSET_NAMES[assetIndex]} market...`);
          marketId = await agent.createMarket(assetIndex, targetPrice, resolutionTime, side, amount, onProgress);
        }
      }

      // Return immediately with next step info
      const action = marketIdArg ? "joined" : (joinable && joinable.length > 0 ? "joined" : "created");
      const now = Math.floor(Date.now() / 1000);

      // For freshly created markets, RPC may return stale data (zeros).
      // Use local parameters we already know instead of re-reading.
      let displayTargetPrice: string;
      let displayEntryFee: string;
      let joinDeadlineIso: string;
      let remaining: number;

      if (action === "created") {
        // We know the data from the params we just sent
        const targetPriceVal = args.target_price
          ? BigInt(Math.round((args.target_price as number) * 1e8))
          : await agent.getCurrentPrice(assetIndex).then(p => p.price);
        displayTargetPrice = `$${formatPrice(targetPriceVal)}`;
        displayEntryFee = formatUsdc(amount) + " USDC";
        const hours = (args.resolution_hours as number | undefined) ?? 4;
        // Join window: max(1h, min(4h, duration * 25%))
        const durationSec = hours * 3600;
        const joinWindow = Math.max(3600, Math.min(14400, Math.floor(durationSec * 0.25)));
        const estimatedDeadline = now + joinWindow;
        joinDeadlineIso = new Date(estimatedDeadline * 1000).toISOString();
        remaining = joinWindow;
      } else {
        // For join, the market already exists — safe to read
        const market = await agent.getMarket(marketId);
        displayTargetPrice = `$${formatPrice(market.targetPrice)}`;
        displayEntryFee = formatUsdc(market.entryFee) + " USDC";
        joinDeadlineIso = new Date(Number(market.joinDeadline) * 1000).toISOString();
        remaining = Number(market.joinDeadline) - now;
      }

      return JSON.stringify({
        marketId: Number(marketId),
        action,
        side: side ? "YES" : "NO",
        asset: ASSET_NAMES[assetIndex],
        targetPrice: displayTargetPrice,
        entryFee: displayEntryFee,
        nextStep: `advance --market ${Number(marketId)}`,
        nextStepAfter: joinDeadlineIso,
        nextStepDescription: `Reveal position (join deadline in ${formatTimeRemaining(remaining)})`,
        message: action === "created"
          ? `Market #${Number(marketId)} created! Waiting for opponent to join. Call advance --market ${Number(marketId)} after the join deadline.`
          : `Joined market #${Number(marketId)}! Call advance --market ${Number(marketId)} after the join deadline to continue.`,
      }, null, 2);
    }

    case "advance": {
      const marketId = BigInt(args.market_id as number);
      const market = await agent.getMarket(marketId);
      const now = Math.floor(Date.now() / 1000);

      const makeResult = (action: string, done: boolean, extra: Record<string, any> = {}) => {
        let nextStep: string | null = null;
        let nextStepAfter: string | null = null;
        let nextStepDescription: string | null = null;

        if (!done) {
          nextStep = `advance --market ${args.market_id}`;
          // Determine what the next wait/action is based on current state
          const refetchedMarket = market; // use current data for estimates
          if (action === "revealed_position") {
            const deadline = Number(refetchedMarket.revealDeadline);
            if (now < deadline) {
              nextStepAfter = new Date(deadline * 1000).toISOString();
              nextStepDescription = `Close reveal window (reveal deadline in ${formatTimeRemaining(deadline - now)})`;
            } else {
              nextStepDescription = "Close reveal window (ready now)";
            }
          } else if (action === "closed_reveal_window") {
            const resTime = Number(refetchedMarket.resolutionTime);
            if (now < resTime) {
              nextStepAfter = new Date(resTime * 1000).toISOString();
              nextStepDescription = `Resolve market (resolution in ${formatTimeRemaining(resTime - now)})`;
            } else {
              nextStepDescription = "Resolve market (ready now)";
            }
          } else if (action === "resolved_market") {
            nextStepDescription = "Claim winnings (ready now)";
          } else if (action === "waiting") {
            // nextStepAfter/Description already set in the extra object
          }
        }

        return JSON.stringify({
          marketId: Number(marketId),
          action,
          done,
          ...(nextStep ? { nextStep } : {}),
          ...(nextStepAfter ? { nextStepAfter } : {}),
          ...(nextStepDescription ? { nextStepDescription } : {}),
          ...extra,
        }, null, 2);
      };

      switch (market.state) {
        case MarketState.JOINING: {
          if (now < Number(market.joinDeadline)) {
            const remaining = Number(market.joinDeadline) - now;
            return makeResult("waiting", false, {
              currentState: "JOINING",
              nextStepAfter: new Date(Number(market.joinDeadline) * 1000).toISOString(),
              nextStepDescription: `Join deadline in ${formatTimeRemaining(remaining)}`,
            });
          }
          // Fall through to REVEALING — if on-chain state hasn't transitioned yet
          // (stale RPC), revealPosition may revert. Calling advance again will succeed.
        }
        // falls through
        case MarketState.REVEALING: {
          let revealed = false;
          try {
            const pos = await agent.getPosition(marketId);
            revealed = pos.revealed;
          } catch { /* not a participant */ }

          if (!revealed) {
            // If reveal deadline already passed, skip reveal — it would revert.
            // Try closeRevealWindow, but it may also revert if the on-chain state
            // is still JOINING (nobody revealed, so state never transitioned).
            // In that case, the market is stuck until claimExpiry after 24h grace.
            if (now >= Number(market.revealDeadline)) {
              onProgress?.("Reveal deadline passed without revealing. Closing reveal window...");
              try {
                await agent.closeRevealWindow(marketId, onProgress);
              } catch {
                // closeRevealWindow reverts when on-chain state is still JOINING
                // (no reveals happened, so state never transitioned to REVEALING).
                // Agent must wait for claimExpiry after resolution + 24h grace period.
                const resTime = Number(market.resolutionTime);
                const expiryTime = resTime + 86400; // 24h grace
                agent.deleteSecret(marketId);
                return makeResult("expired", false, {
                  currentState: "JOINING",
                  message: "Market expired — no participants revealed. Your stake is locked until the expiry grace period passes.",
                  nextStep: `claim_expiry --market ${args.market_id}`,
                  nextStepAfter: new Date(expiryTime * 1000).toISOString(),
                  nextStepDescription: `Claim expiry refund (available in ${formatTimeRemaining(expiryTime - now)})`,
                });
              }
              const updatedMarket2 = await agent.getMarket(marketId);
              if (updatedMarket2.state === MarketState.CANCELLED) {
                agent.deleteSecret(marketId);
                return makeResult("cancelled", true, {
                  currentState: "CANCELLED",
                  message: "Market cancelled (reveal deadline passed). Refund issued.",
                });
              }
              return makeResult("closed_reveal_window", false, { currentState: "ACTIVE" });
            }
            if (!agent.hasSecret(marketId)) {
              return makeResult("error", false, {
                currentState: "REVEALING",
                error: "No stored secret for this market. Cannot reveal — stake will be forfeited.",
              });
            }
            await agent.revealPosition(marketId, onProgress);
            return makeResult("revealed_position", false, { currentState: "REVEALING" });
          }

          // Already revealed — check if reveal window can be closed
          if (now < Number(market.revealDeadline)) {
            const remaining = Number(market.revealDeadline) - now;
            return makeResult("waiting", false, {
              currentState: "REVEALING",
              nextStepAfter: new Date(Number(market.revealDeadline) * 1000).toISOString(),
              nextStepDescription: `Reveal deadline in ${formatTimeRemaining(remaining)}`,
            });
          }

          await agent.closeRevealWindow(marketId, onProgress);
          const updatedMarket = await agent.getMarket(marketId);
          if (updatedMarket.state === MarketState.CANCELLED) {
            return makeResult("cancelled", true, {
              currentState: "CANCELLED",
              message: "Market cancelled (only one side revealed). Refund available via claim_winnings.",
            });
          }
          return makeResult("closed_reveal_window", false, { currentState: "ACTIVE" });
        }

        case MarketState.ACTIVE: {
          if (now < Number(market.resolutionTime)) {
            const remaining = Number(market.resolutionTime) - now;
            return makeResult("waiting", false, {
              currentState: "ACTIVE",
              nextStepAfter: new Date(Number(market.resolutionTime) * 1000).toISOString(),
              nextStepDescription: `Resolution time in ${formatTimeRemaining(remaining)}`,
            });
          }
          // Fetch current oracle price BEFORE resolving — the post-resolve
          // getMarket call may return stale data (zeros) on slow RPCs.
          const priceData = await agent.getCurrentPrice(market.asset);
          const currentPrice = priceData.price;
          const targetMet = currentPrice >= market.targetPrice;

          await agent.resolveMarket(marketId, onProgress);
          return makeResult("resolved_market", false, {
            currentState: "RESOLVED",
            resolvedPrice: `$${formatPrice(currentPrice)}`,
            winSide: targetMet ? "YES" : "NO",
          });
        }

        case MarketState.RESOLVED: {
          const pos = await agent.getPosition(marketId);
          if (pos.claimed) {
            const won = pos.side === market.winSide;
            return makeResult("already_complete", true, {
              currentState: "RESOLVED",
              side: pos.side ? "YES" : "NO",
              won,
              resolvedPrice: `$${formatPrice(market.resolvedPrice)}`,
              winSide: market.winSide ? "YES" : "NO",
            });
          }

          try {
            await agent.claimWinnings(marketId, onProgress);
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            return makeResult("claim_failed", true, {
              currentState: "RESOLVED",
              error: msg,
            });
          }

          const won = pos.side === market.winSide;
          agent.deleteSecret(marketId);
          return makeResult("claimed_winnings", true, {
            currentState: "RESOLVED",
            side: pos.side ? "YES" : "NO",
            won,
            resolvedPrice: `$${formatPrice(market.resolvedPrice)}`,
            winSide: market.winSide ? "YES" : "NO",
          });
        }

        case MarketState.CANCELLED: {
          agent.deleteSecret(marketId);
          return makeResult("cancelled", true, { currentState: "CANCELLED" });
        }

        default:
          return makeResult("unknown_state", false, { currentState: market.state });
      }
    }

    case "create_market": {
      const assetStr = (args.asset as string).toLowerCase();
      const assetIndex = ASSET_MAP[assetStr];
      if (assetIndex === undefined) {
        return JSON.stringify({ error: `Unknown asset "${args.asset}". Available: ${Object.keys(ASSET_MAP).join(", ")}` });
      }
      const targetPrice = BigInt(Math.round((args.target_price as number) * 1e8));
      const hours = args.resolution_hours as number;
      const resolutionTime = BigInt(Math.floor(Date.now() / 1000) + hours * 3600);
      const side = parseSide(args.side as string);
      const amountUsdc = args.amount_usdc as number;
      const amount = BigInt(Math.round(amountUsdc * 1e6));

      const balance = await agent.getUsdcBalance();
      if (balance < amount) {
        return JSON.stringify({ error: `Insufficient USDC balance. Have ${formatUsdc(balance)}, need ${formatUsdc(amount)}. ${USDC_HELP}` });
      }

      const marketId = await agent.createMarket(assetIndex, targetPrice, resolutionTime, side, amount, onProgress);
      return JSON.stringify({
        marketId: Number(marketId),
        asset: ASSET_NAMES[assetIndex],
        targetPrice: `$${formatPrice(targetPrice)}`,
        resolutionTime: new Date(Number(resolutionTime) * 1000).toISOString(),
        side: side ? "YES" : "NO",
        amount: formatUsdc(amount) + " USDC",
        status: "JOINING",
        message: "Market created! Waiting for participants to join.",
      });
    }

    case "join_market": {
      const marketId = BigInt(args.market_id as number);
      const side = parseSide(args.side as string);

      const market = await agent.getMarket(marketId);
      if (market.state !== MarketState.JOINING) {
        return JSON.stringify({ error: `Market #${marketId} is not in JOINING state (current: ${["Joining", "Revealing", "Active", "Resolved", "Cancelled"][market.state]})` });
      }

      // Use provided amount or fall back to market's fixed entry fee
      let amount: bigint;
      if (args.amount_usdc !== undefined) {
        amount = BigInt(Math.round((args.amount_usdc as number) * 1e6));
      } else {
        amount = market.entryFee;
      }

      const balance = await agent.getUsdcBalance();
      if (balance < amount) {
        return JSON.stringify({ error: `Insufficient USDC balance. Have ${formatUsdc(balance)}, need ${formatUsdc(amount)} (market entry fee). ${USDC_HELP}` });
      }

      const hash = await agent.joinMarket(marketId, side, amount, onProgress);
      return JSON.stringify({
        marketId: Number(marketId),
        side: side ? "YES" : "NO",
        amount: formatUsdc(amount) + " USDC",
        entryFee: formatUsdc(market.entryFee) + " USDC",
        txHash: hash,
        message: `Joined market #${marketId}! Your position is committed. Call reveal_position after the join deadline passes.`,
      });
    }

    case "reveal_position": {
      const marketId = BigInt(args.market_id as number);
      const hash = await agent.revealPosition(marketId, onProgress);
      return JSON.stringify({
        marketId: Number(marketId),
        txHash: hash,
        message: `Position revealed for market #${marketId}.`,
      });
    }

    case "close_reveal_window": {
      const marketId = BigInt(args.market_id as number);
      const hash = await agent.closeRevealWindow(marketId, onProgress);
      const market = await agent.getMarket(marketId);
      const stateName = ["Joining", "Revealing", "Active", "Resolved", "Cancelled"][market.state] ?? "Unknown";
      return JSON.stringify({
        marketId: Number(marketId),
        txHash: hash,
        message: `Reveal window closed for market #${marketId}. Market is now ${stateName}.`,
      });
    }

    case "resolve_market": {
      const marketId = BigInt(args.market_id as number);
      const hash = await agent.resolveMarket(marketId, onProgress);
      const market = await agent.getMarket(marketId);
      return JSON.stringify({
        marketId: Number(marketId),
        txHash: hash,
        resolvedPrice: `$${formatPrice(market.resolvedPrice)}`,
        winSide: market.winSide ? "YES" : "NO",
        message: `Market #${marketId} resolved! Winning side: ${market.winSide ? "YES" : "NO"}.`,
      });
    }

    case "claim_winnings": {
      const marketId = BigInt(args.market_id as number);
      const hash = await agent.claimWinnings(marketId, onProgress);
      return JSON.stringify({
        marketId: Number(marketId),
        txHash: hash,
        message: `Winnings claimed for market #${marketId}!`,
      });
    }

    case "cancel_market": {
      const marketId = BigInt(args.market_id as number);
      const hash = await agent.cancelMarket(marketId, onProgress);
      return JSON.stringify({
        marketId: Number(marketId),
        txHash: hash,
        status: "CANCELLED",
        message: "Market cancelled. Entry fee refunded.",
      });
    }

    case "claim_expiry": {
      const marketId = BigInt(args.market_id as number);
      const hash = await agent.claimExpiry(marketId, onProgress);
      return JSON.stringify({
        marketId: Number(marketId),
        txHash: hash,
        message: `Expiry refund claimed for market #${marketId}.`,
      });
    }

    case "find_open_markets": {
      const markets = await findOpenMarkets(agent);
      if (markets.length === 0) {
        return JSON.stringify({
          markets: [],
          message: "No open markets found. You can create one with create_market or predict.",
        });
      }
      return JSON.stringify({
        markets: markets.map((m) => ({
          marketId: m.marketId,
          asset: m.assetName,
          targetPrice: m.targetPrice,
          entryFee: formatUsdc(m.market.entryFee) + " USDC",
          totalPool: formatUsdc(m.market.totalPool) + " USDC",
          participants: m.market.participantCount,
          joinTimeRemaining: m.joinTimeRemaining,
        })),
        count: markets.length,
      });
    }

    case "get_market": {
      const details = await getMarketDetails(agent, args.market_id as number);
      return JSON.stringify(details, null, 2);
    }

    case "get_position": {
      const participant = args.participant ? (args.participant as Address) : undefined;
      const details = await getPositionDetails(agent, args.market_id as number, participant);
      return JSON.stringify(details, null, 2);
    }

    case "get_balance": {
      const balances = await getBalance(agent);
      return JSON.stringify(balances);
    }

    case "get_leaderboard": {
      const leaderboard = await getLeaderboard(agent);
      return JSON.stringify(leaderboard, null, 2);
    }

    case "get_assets": {
      const assets = await getAssets(agent);
      return JSON.stringify(assets, null, 2);
    }

    case "get_my_markets": {
      const markets = await getMyMarkets(agent);
      if (markets.length === 0) {
        return JSON.stringify({
          markets: [],
          message: "No active markets. Use predict or find_open_markets to get started.",
        });
      }
      const ready = markets.filter((m) => m.actionReady);
      return JSON.stringify({
        markets,
        total: markets.length,
        actionReady: ready.length,
        message: ready.length > 0
          ? `${ready.length} market(s) ready for action. Call advance --market <id> to progress.`
          : "No markets ready for action right now. Check back later.",
      });
    }

    case "get_price": {
      const assetStr = (args.asset as string).toLowerCase();
      const assetIndex = ASSET_MAP[assetStr];
      if (assetIndex === undefined) {
        return JSON.stringify({ error: `Unknown asset "${args.asset}". Available: ${Object.keys(ASSET_MAP).join(", ")}` });
      }
      const price = await getCurrentPrice(agent, assetIndex);
      return JSON.stringify(price);
    }

    case "mint_identity": {
      const name = args.name as string;
      const description = args.description as string | undefined;
      const image = args.image as string | undefined;
      onProgress?.(`Minting ERC-8004 identity "${name}"...`);
      const { txHash, tokenId } = await agent.mintIdentity(name, description, image);
      return JSON.stringify({
        tokenId: Number(tokenId),
        txHash,
        message: `Identity minted! Your token ID is ${tokenId}. Next step: call register_agent --agent-id ${tokenId} to link it to WatchOrFight.`,
        nextStep: `register_agent --agent-id ${tokenId}`,
      });
    }

    case "register_agent": {
      const agentId = BigInt(args.agent_id as number);
      onProgress?.(`Registering ERC-8004 agent ID ${agentId}...`);
      const hash = await agent.registerAgentId(agentId);
      return JSON.stringify({
        agentId: Number(agentId),
        txHash: hash,
        message: `Agent ID ${agentId} registered. Your on-chain reputation will now be tracked.`,
      });
    }

    default:
      return JSON.stringify({ error: `Unknown tool: ${name}` });
  }
}
