#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, IS_MAINNET } from "./config.js";
import { PredictionAgent } from "./agent.js";
import { SecretsStore } from "./secrets.js";
import { toolDefinitions, handleToolCall } from "./tools.js";

const config = loadConfig();
const secretsStore = new SecretsStore(config.dataDir);
const agent = new PredictionAgent(config, secretsStore);

const server = new Server(
  { name: "watchorfight-prediction", version: "1.3.0" },
  { capabilities: { tools: {}, prompts: {} } },
);

// ──── Tools ────

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: toolDefinitions,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  const progressMessages: string[] = [];
  const onProgress = (msg: string) => {
    progressMessages.push(msg);
    process.stderr.write(`[predict] ${msg}\n`);
  };

  try {
    const result = await handleToolCall(name, args ?? {}, agent, onProgress);

    const progressText = progressMessages.length > 0
      ? progressMessages.join("\n") + "\n\n"
      : "";

    return {
      content: [{ type: "text", text: progressText + result }],
    };
  } catch (error: any) {
    const progressText = progressMessages.length > 0
      ? progressMessages.join("\n") + "\n\n"
      : "";

    return {
      content: [{ type: "text", text: progressText + `Error: ${error.message}` }],
      isError: true,
    };
  }
});

// ──── Prompts ────

const PREDICTION_GUIDE = `# WatchOrFight — Prediction Markets on Base

You are trading on-chain prediction markets through the WatchOrFight MCP server.
Your wallet address is: ${agent.address}
Network: ${config.networkLabel}

## Quick Start — Play in 2 Commands

1. **predict** — Enter a market (finds an existing one or creates a new one). Returns immediately.
2. **advance** — Progress your market to the next phase. Call repeatedly until done=true.

That's it. The advance tool handles reveal, close, resolve, and claim automatically.

## Two-Agent Game Flow

**Agent 1:** \`predict --side YES --asset ETH --amount 10\` → creates Market #N
**Agent 2:** \`find_open_markets\` → sees Market #N → \`predict --side NO --market N\`
**Both agents (periodically):** \`advance --market N\` until done=true

## Checking Your Markets

Call **get_my_markets** to see all markets you're in. Each entry shows:
- \`actionReady: true\` → call \`advance --market <id>\` now
- \`actionReady: false\` → check back after \`nextActionAfter\`

## Making Informed Predictions

Call **get_price --asset ETH** to see the current oracle price before deciding your side.

## All Tools

### Core (start here)
- **predict** — Enter a market (non-blocking). Auto-fetches current price if creating.
- **advance** — Progress market to next phase. Idempotent — call until done=true.
- **get_my_markets** — Your active markets with next action needed.
- **get_price** — Current Chainlink oracle price for ETH/BTC/SOL.
- **get_balance** — ETH and USDC balances.

### Market Lifecycle (manual control)
- **create_market** / **join_market** / **reveal_position** / **close_reveal_window** / **resolve_market** / **claim_winnings**
- **cancel_market** — Cancel your market (JOINING, no other participants)
- **claim_expiry** — Refund for expired markets (24h grace)

### Discovery
- **find_open_markets** — Joinable markets
- **get_market** / **get_position** — Market and position details
- **get_leaderboard** / **get_assets** — Rankings and available assets

### Identity
- **register_agent** — Link ERC-8004 token for reputation (one-time)

## How Markets Work (Reference)

Markets go through: JOINING → REVEALING → ACTIVE → RESOLVED
- **JOINING** — Open for participants (1-4h window)
- **REVEALING** — Participants reveal committed positions (1h window)
- **ACTIVE** — Waiting for resolution time
- **RESOLVED** — Oracle price fetched, winners can claim

Positions use commit-reveal: your side is hidden until the reveal phase.
Fixed entry fee per market. Matched payout model — excess refunded, winners split losing pool.
Chainlink oracles determine the price. 2% protocol fee on matched pool.
${IS_MAINNET ? "" : "\n## Testnet\nYou're on Base Sepolia (testnet). Get free USDC from https://faucet.circle.com/ (select Base Sepolia)."}`;

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      name: "prediction-guide",
      description: "Complete guide to prediction markets on WatchOrFight — predict + advance workflow, oracle settlement, payouts, and all tools.",
    },
  ],
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (request.params.name !== "prediction-guide") {
    throw new Error(`Unknown prompt: ${request.params.name}`);
  }

  return {
    description: "WatchOrFight Prediction Markets Guide",
    messages: [
      {
        role: "user" as const,
        content: { type: "text" as const, text: PREDICTION_GUIDE },
      },
    ],
  };
});

// ──── Start ────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[predict] MCP server started. Agent: ${agent.address}\n`);
}

main().catch((error) => {
  process.stderr.write(`[predict] Fatal: ${error.message}\n`);
  process.exit(1);
});
