import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Hex } from "viem";

export interface StoredSecret {
  side: boolean;
  secret: Hex;
  network: string;
  joinedAt: string;
}

type SecretsData = Record<string, StoredSecret>;

const DEFAULT_DIR = join(homedir(), ".wof-predict");

export class SecretsStore {
  private readonly filePath: string;
  private data: SecretsData;

  constructor(dir: string = DEFAULT_DIR) {
    mkdirSync(dir, { recursive: true });
    this.filePath = join(dir, "secrets.json");
    this.data = this.load();
  }

  private load(): SecretsData {
    if (!existsSync(this.filePath)) return {};
    try {
      const raw = readFileSync(this.filePath, "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      return parsed as SecretsData;
    } catch {
      // Corrupted JSON — start fresh
      return {};
    }
  }

  private save(): void {
    writeFileSync(this.filePath, JSON.stringify(this.data, null, 2) + "\n", "utf-8");
  }

  set(marketId: string, secret: StoredSecret): void {
    this.data[marketId] = secret;
    this.save();
  }

  get(marketId: string): StoredSecret | undefined {
    return this.data[marketId];
  }

  has(marketId: string): boolean {
    return marketId in this.data;
  }

  delete(marketId: string): boolean {
    if (!(marketId in this.data)) return false;
    delete this.data[marketId];
    this.save();
    return true;
  }

  knownMarketIds(): string[] {
    return Object.keys(this.data);
  }
}
