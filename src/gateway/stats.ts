import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AccountUsageStats, QuotaWindow } from './types.js';

export class GatewayStatsManager {
  private statsFile: string;
  private stats: Map<string, AccountUsageStats> = new Map();

  constructor(filePath?: string) {
    this.statsFile = filePath || path.join(os.homedir(), '.asx', 'gateway-stats.json');
    this.load();
  }

  private load(): void {
    if (fs.existsSync(this.statsFile)) {
      try {
        const raw = fs.readFileSync(this.statsFile, 'utf8');
        const data: AccountUsageStats[] = JSON.parse(raw);
        for (const item of data) {
          this.stats.set(item.accountName, item);
        }
      } catch {}
    }
  }

  save(): void {
    try {
      const dir = path.dirname(this.statsFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const data = Array.from(this.stats.values());
      fs.writeFileSync(this.statsFile, JSON.stringify(data, null, 2), 'utf8');
    } catch {}
  }

  recordUsage(accountName: string, provider: string, promptTokens = 0, completionTokens = 0): void {
    const current = this.stats.get(accountName) || {
      accountName,
      provider,
      requestCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      lastUsedAt: new Date().toISOString(),
    };

    current.requestCount += 1;
    current.promptTokens += promptTokens;
    current.completionTokens += completionTokens;
    current.totalTokens += promptTokens + completionTokens;
    current.lastUsedAt = new Date().toISOString();

    this.stats.set(accountName, current);
    this.save();
  }

  getAll(): AccountUsageStats[] {
    return Array.from(this.stats.values());
  }

  getForAccount(accountName: string): AccountUsageStats | undefined {
    return this.stats.get(accountName);
  }

  /** Attach a real quota window. Token counters from recordUsage are not a limit. */
  setQuota(accountName: string, provider: string, quota: QuotaWindow): void {
    const current = this.stats.get(accountName) || {
      accountName,
      provider,
      requestCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      lastUsedAt: new Date().toISOString(),
    };
    current.quota = quota;
    this.stats.set(accountName, current);
    this.save();
  }

  reset(): void {
    this.stats.clear();
    this.save();
  }
}

export const defaultStatsManager = new GatewayStatsManager();
