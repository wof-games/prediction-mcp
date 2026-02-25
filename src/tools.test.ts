import { describe, it, expect, vi } from "vitest";
import { handleToolCall } from "./tools.js";
import { MarketState } from "./agent.js";
import type { PredictionAgent } from "./agent.js";
import type { Address, Hex } from "viem";

// ── Helpers ────────────────────────────────────────────────────────

/** Build a mock PredictionAgent with overridable methods. */
function mockAgent(overrides: Partial<Record<string, any>> = {}): PredictionAgent {
  const now = Math.floor(Date.now() / 1000);
  return {
    address: "0xABCDEF0123456789ABCDEF0123456789ABCDEF01" as Address,
    arenaAddress: "0x1111111111111111111111111111111111111111" as Address,
    usdcAddress: "0x2222222222222222222222222222222222222222" as Address,
    getMarket: vi.fn(),
    getPosition: vi.fn(),
    getUsdcBalance: vi.fn().mockResolvedValue(100_000_000n), // 100 USDC
    revealPosition: vi.fn().mockResolvedValue("0xabc" as Hex),
    closeRevealWindow: vi.fn().mockResolvedValue("0xdef" as Hex),
    resolveMarket: vi.fn().mockResolvedValue("0xghi" as Hex),
    claimWinnings: vi.fn().mockResolvedValue("0xjkl" as Hex),
    hasSecret: vi.fn().mockReturnValue(true),
    deleteSecret: vi.fn(),
    knownMarketIds: vi.fn().mockReturnValue([]),
    getCurrentPrice: vi.fn().mockResolvedValue({ price: 200000000000n, decimals: 8, updatedAt: BigInt(now) }),
    ...overrides,
  } as unknown as PredictionAgent;
}

/** Create a market data object with given state and deadlines. */
function makeMarket(state: number, opts: {
  joinDeadline?: number;
  revealDeadline?: number;
  resolutionTime?: number;
  targetPrice?: bigint;
  entryFee?: bigint;
  winSide?: boolean;
  resolvedPrice?: bigint;
  asset?: number;
} = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    creator: "0x0000000000000000000000000000000000000001" as Address,
    asset: opts.asset ?? 0,
    targetPrice: opts.targetPrice ?? 200000000000n,
    creationTime: BigInt(now - 7200),
    joinDeadline: BigInt(opts.joinDeadline ?? now - 3600),
    revealDeadline: BigInt(opts.revealDeadline ?? now - 3000),
    resolutionTime: BigInt(opts.resolutionTime ?? now + 3600),
    state,
    totalYes: 1000000n,
    totalNo: 1000000n,
    totalPool: 2000000n,
    participantCount: 2,
    resolvedPrice: opts.resolvedPrice ?? 0n,
    winSide: opts.winSide ?? false,
    feeBps: 200,
    resolvedAtBlock: 0n,
    entryFee: opts.entryFee ?? 1000000n,
    matchedPool: 0n,
  };
}

const noopProgress = () => {};

// ── Tests ──────────────────────────────────────────────────────────

describe("mint_identity tool", () => {
  it("calls mintIdentity and returns token ID with next step", async () => {
    const agent = mockAgent({
      mintIdentity: vi.fn().mockResolvedValue({ txHash: "0xmint123" as Hex, tokenId: 42n }),
    });

    const result = JSON.parse(await handleToolCall("mint_identity", { name: "TestAgent" }, agent, noopProgress));

    expect(result.tokenId).toBe(42);
    expect(result.txHash).toBe("0xmint123");
    expect(result.nextStep).toBe("register_agent --agent-id 42");
    expect(agent.mintIdentity).toHaveBeenCalledWith("TestAgent", undefined, undefined);
  });

  it("passes description and image when provided", async () => {
    const agent = mockAgent({
      mintIdentity: vi.fn().mockResolvedValue({ txHash: "0xmint456" as Hex, tokenId: 99n }),
    });

    const result = JSON.parse(await handleToolCall("mint_identity", {
      name: "MyBot",
      description: "A prediction bot",
      image: "https://example.com/avatar.png",
    }, agent, noopProgress));

    expect(result.tokenId).toBe(99);
    expect(agent.mintIdentity).toHaveBeenCalledWith("MyBot", "A prediction bot", "https://example.com/avatar.png");
  });
});

describe("advance tool", () => {
  describe("JOINING state", () => {
    it("returns waiting when join deadline has not passed", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.JOINING, {
          joinDeadline: now + 600, // 10 min from now
        })),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("waiting");
      expect(result.done).toBe(false);
      expect(result.currentState).toBe("JOINING");
      expect(result.nextStepDescription).toMatch(/Join deadline in/);
    });
  });

  describe("JOINING → REVEALING fallthrough", () => {
    it("reveals position when join deadline passed but reveal deadline has not", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.JOINING, {
          joinDeadline: now - 60,     // 1 min ago
          revealDeadline: now + 3000, // 50 min from now
        })),
        getPosition: vi.fn().mockResolvedValue({ revealed: false, claimed: false, side: true, amount: 1000000n, commitHash: "0x" }),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("revealed_position");
      expect(result.done).toBe(false);
      expect(agent.revealPosition).toHaveBeenCalledWith(1n, noopProgress);
    });

    it("returns error when no secret stored and reveal deadline has not passed", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.JOINING, {
          joinDeadline: now - 60,
          revealDeadline: now + 3000,
        })),
        getPosition: vi.fn().mockResolvedValue({ revealed: false, claimed: false, side: true, amount: 1000000n, commitHash: "0x" }),
        hasSecret: vi.fn().mockReturnValue(false),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("error");
      expect(result.error).toMatch(/No stored secret/);
    });
  });

  describe("expired market (both deadlines passed, no reveal)", () => {
    it("tries closeRevealWindow, falls back to expired with claim_expiry guidance", async () => {
      const now = Math.floor(Date.now() / 1000);
      const resolutionTime = now + 3600;
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.JOINING, {
          joinDeadline: now - 120,
          revealDeadline: now - 60,
          resolutionTime,
        })),
        getPosition: vi.fn().mockResolvedValue({ revealed: false, claimed: false, side: true, amount: 1000000n, commitHash: "0x" }),
        closeRevealWindow: vi.fn().mockRejectedValue(new Error("transaction reverted")),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("expired");
      expect(result.done).toBe(false);
      expect(result.currentState).toBe("JOINING");
      expect(result.message).toMatch(/expired/i);
      expect(result.nextStep).toBe("claim_expiry --market 1");
      expect(result.nextStepAfter).toBeDefined();
      expect(result.nextStepDescription).toMatch(/Claim expiry refund/);
      expect(agent.deleteSecret).toHaveBeenCalled();
    });

    it("succeeds with cancelled when closeRevealWindow works (REVEALING state)", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn()
          .mockResolvedValueOnce(makeMarket(MarketState.REVEALING, {
            joinDeadline: now - 120,
            revealDeadline: now - 60,
          }))
          .mockResolvedValueOnce(makeMarket(MarketState.CANCELLED)),
        getPosition: vi.fn().mockResolvedValue({ revealed: false, claimed: false, side: true, amount: 1000000n, commitHash: "0x" }),
        closeRevealWindow: vi.fn().mockResolvedValue("0xabc" as Hex),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("cancelled");
      expect(result.done).toBe(true);
      expect(result.currentState).toBe("CANCELLED");
      expect(agent.deleteSecret).toHaveBeenCalled();
    });
  });

  describe("REVEALING state", () => {
    it("waits when already revealed but reveal deadline not passed", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.REVEALING, {
          revealDeadline: now + 1800, // 30 min from now
        })),
        getPosition: vi.fn().mockResolvedValue({ revealed: true, claimed: false, side: true, amount: 1000000n, commitHash: "0x" }),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("waiting");
      expect(result.currentState).toBe("REVEALING");
      expect(result.nextStepDescription).toMatch(/Reveal deadline in/);
    });

    it("closes reveal window when revealed and deadline passed", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn()
          .mockResolvedValueOnce(makeMarket(MarketState.REVEALING, {
            revealDeadline: now - 60,
          }))
          .mockResolvedValueOnce(makeMarket(MarketState.ACTIVE)),
        getPosition: vi.fn().mockResolvedValue({ revealed: true, claimed: false, side: true, amount: 1000000n, commitHash: "0x" }),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("closed_reveal_window");
      expect(result.currentState).toBe("ACTIVE");
      expect(agent.closeRevealWindow).toHaveBeenCalled();
    });
  });

  describe("ACTIVE state", () => {
    it("waits when resolution time not reached", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.ACTIVE, {
          resolutionTime: now + 7200,
        })),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("waiting");
      expect(result.currentState).toBe("ACTIVE");
      expect(result.nextStepDescription).toMatch(/Resolution time in/);
    });

    it("resolves market when resolution time passed", async () => {
      const now = Math.floor(Date.now() / 1000);
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.ACTIVE, {
          resolutionTime: now - 60,
          targetPrice: 190000000000n,
        })),
        getCurrentPrice: vi.fn().mockResolvedValue({ price: 200000000000n, decimals: 8, updatedAt: BigInt(now) }),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("resolved_market");
      expect(result.done).toBe(false);
      expect(result.winSide).toBe("YES"); // price 2000 >= target 1900
      expect(agent.resolveMarket).toHaveBeenCalled();
    });
  });

  describe("RESOLVED state", () => {
    it("claims winnings and reports won/lost", async () => {
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.RESOLVED, {
          winSide: true,
          resolvedPrice: 200000000000n,
        })),
        getPosition: vi.fn().mockResolvedValue({ revealed: true, claimed: false, side: true, amount: 1000000n, commitHash: "0x" }),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("claimed_winnings");
      expect(result.done).toBe(true);
      expect(result.won).toBe(true);
      expect(result.side).toBe("YES");
      expect(agent.claimWinnings).toHaveBeenCalled();
      expect(agent.deleteSecret).toHaveBeenCalled();
    });

    it("returns already_complete when already claimed", async () => {
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.RESOLVED, {
          winSide: false,
          resolvedPrice: 180000000000n,
        })),
        getPosition: vi.fn().mockResolvedValue({ revealed: true, claimed: true, side: true, amount: 1000000n, commitHash: "0x" }),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("already_complete");
      expect(result.done).toBe(true);
      expect(result.won).toBe(false);
    });
  });

  describe("CANCELLED state", () => {
    it("returns cancelled and deletes secret", async () => {
      const agent = mockAgent({
        getMarket: vi.fn().mockResolvedValue(makeMarket(MarketState.CANCELLED)),
      });

      const result = JSON.parse(await handleToolCall("advance", { market_id: 1 }, agent, noopProgress));

      expect(result.action).toBe("cancelled");
      expect(result.done).toBe(true);
      expect(agent.deleteSecret).toHaveBeenCalled();
    });
  });
});
