#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { PredictionAgent } from "./agent.js";
import { SecretsStore } from "./secrets.js";
import { toolDefinitions, handleToolCall } from "./tools.js";

const FLAG_MAP: Record<string, string> = {
  "--side": "side",
  "--amount": "amount_usdc",
  "--market": "market_id",
  "--market-id": "market_id",
  "--asset": "asset",
  "--price": "target_price",
  "--target-price": "target_price",
  "--hours": "resolution_hours",
  "--agent-id": "agent_id",
  "--participant": "participant",
  "--name": "name",
  "--description": "description",
  "--image": "image",
};

function printUsage() {
  console.log(`WatchOrFight Prediction CLI — On-chain Prediction Markets

Usage:
  wof-predict <command> [flags]

Commands:`);

  for (const tool of toolDefinitions) {
    const params = Object.entries(tool.inputSchema.properties)
      .map(([k, v]: [string, any]) => {
        const flag = Object.entries(FLAG_MAP).find(([, val]) => val === k)?.[0] ?? `--${k.replace(/_/g, "-")}`;
        const req = tool.inputSchema.required?.includes(k) ? " (required)" : "";
        return `${flag} <${v.type}>${req}`;
      })
      .join("  ");
    console.log(`  ${tool.name.padEnd(24)} ${tool.description.split(".")[0]}.`);
    if (params) console.log(`${"".padEnd(26)} ${params}`);
  }

  console.log(`
Environment:
  PRIVATE_KEY          Your wallet private key (required)
  NETWORK              "testnet" or "mainnet" (default: mainnet)
  RPC_URL              RPC URL (auto-selected by NETWORK)

Examples:
  wof-predict get_balance
  wof-predict predict --side YES --amount 1.0 --asset ETH
  wof-predict advance --market 5
  wof-predict get_my_markets
  wof-predict get_price --asset ETH
  wof-predict find_open_markets
  wof-predict get_market --market 5
  wof-predict join_market --market 3 --side NO`);
}

function parseFlags(argv: string[]): Record<string, any> {
  const args: Record<string, any> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const mapped = FLAG_MAP[flag];
    if (mapped && i + 1 < argv.length) {
      const raw = argv[++i];
      const num = Number(raw);
      args[mapped] = Number.isNaN(num) ? raw : num;
    }
  }
  return args;
}

async function main() {
  const command = process.argv[2];

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    process.exit(0);
  }

  const validCommands = toolDefinitions.map((t) => t.name);
  if (!validCommands.includes(command)) {
    // Default to find_open_markets if no valid command given
    if (command.startsWith("-")) {
      process.stderr.write(`Error: Unknown flag "${command}". Specify a command first.\n\n`);
    } else {
      process.stderr.write(`Error: Unknown command "${command}"\n\n`);
    }
    process.stderr.write(`Valid commands: ${validCommands.join(", ")}\n`);
    process.stderr.write(`Run "wof-predict --help" for usage.\n`);
    process.exit(1);
  }

  const flags = parseFlags(process.argv.slice(3));
  const onProgress = (msg: string) => process.stderr.write(`[predict] ${msg}\n`);

  try {
    const config = loadConfig();
    const secretsStore = new SecretsStore(config.dataDir);
    const agent = new PredictionAgent(config, secretsStore);
    process.stderr.write(`[predict] Agent: ${agent.address}\n`);

    const result = await handleToolCall(command, flags, agent, onProgress);
    process.stdout.write(result + "\n");
    process.exit(0);
  } catch (error: any) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exit(1);
  }
}

main();
