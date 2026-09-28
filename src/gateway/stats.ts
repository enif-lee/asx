// Gateway stats facade over the SQLite request log.
//
// Public API is unchanged (recordUsage / getAll / setQuotas / clearQuotas /
// reset) so callers keep working; per-request rows (with input/output/cached/
// reasoning tokens) accumulate in `requests` for the future stats page.
import type { AccountUsageStats, QuotaWindow } from './types.js';
import {
  defaultRequestLog,
  setDefaultRequestLog,
  RequestLog,
  type DailyTotals,
  type GroupedTotals,
  type RequestRecord,
  type RequestRow,
  type StatsFilter,
  type TokenTotals,
  type UsageHistoryFilter,
  type UsageHistoryRow,
} from './request-log.js';

export type { DailyTotals, GroupedTotals, RequestRecord, RequestRow, StatsFilter, TokenTotals, UsageHistoryFilter, UsageHistoryRow };
export { RequestLog, setDefaultRequestLog };

export class GatewayStatsManager {
  private explicit?: RequestLog;

  /** filePath is the sqlite DB path (default: <asx config>/stats.sqlite). */
  constructor(filePath?: string) {
    // Eager only when a path is given (tests). The shared log resolves lazily
    // so merely importing this module never touches node:sqlite — CLI
    // processes that never record stats stay warning-free on older Node.
    if (filePath) this.explicit = new RequestLog(filePath);
  }

  private get log(): RequestLog {
    return this.explicit ?? defaultRequestLog();
  }

  /** Full per-request record (tokens, model, agent, status, duration). */
  recordRequest(r: RequestRecord): void {
    this.log.recordRequest(r);
  }

  recordUsage(accountName: string, provider: string, promptTokens = 0, completionTokens = 0): void {
    this.log.recordRequest({
      account: accountName, provider, input: promptTokens, output: completionTokens,
    });
  }

  getAll(): AccountUsageStats[] {
    return this.log.getCounters();
  }

  getForAccount(accountName: string): AccountUsageStats | undefined {
    return this.log.getCounters().find((s) => s.accountName === accountName);
  }

  /** Attach real quota windows. Token counters from recordUsage are not a limit. */
  setQuotas(accountName: string, provider: string, quotas: QuotaWindow[]): void {
    this.log.setQuotas(accountName, provider, quotas);
  }

  /** Record a usage-history snapshot without touching the latest quotas row. */
  recordUsageSnapshot(accountName: string, provider: string, quotas: QuotaWindow[], now?: number): void {
    this.log.recordUsageSnapshot(accountName, provider, quotas, now);
  }

  /** Quota snapshots oldest-first, for `asx usage history/chart` and the API. */
  getUsageHistory(f: UsageHistoryFilter = {}): UsageHistoryRow[] {
    return this.log.getUsageHistory(f);
  }

  /** Raw usage-display text cache for `asx usage` (TTL checked by the caller). */
  setUsageText(accountName: string, provider: string, text: string, now?: number): void {
    this.log.setUsageText(accountName, provider, text, now);
  }

  getUsageText(accountName: string): { ts: number; text: string } | undefined {
    return this.log.getUsageText(accountName);
  }

  getQuotas(accountName: string): QuotaWindow[] | undefined {
    return this.log.getQuotas(accountName);
  }

  reset(): void {
    this.log.reset();
  }

  /** Drop quota windows (e.g. the account no longer has a readable credential) while keeping counters. */
  clearQuotas(accountName: string): void {
    this.log.clearQuotas(accountName);
  }

  getTotals(sinceMs?: number, f?: StatsFilter): TokenTotals {
    return this.log.getTotals(sinceMs, f);
  }

  getByAccount(sinceMs?: number, f?: StatsFilter): GroupedTotals[] {
    return this.log.getByAccount(sinceMs, f);
  }

  getByModel(sinceMs?: number, f?: StatsFilter): GroupedTotals[] {
    return this.log.getByModel(sinceMs, f);
  }

  getByProvider(sinceMs?: number, f?: StatsFilter): GroupedTotals[] {
    return this.log.getByProvider(sinceMs, f);
  }

  getDailySeries(days?: number, f?: StatsFilter): DailyTotals[] {
    return this.log.getDailySeries(days, f);
  }

  getRecent(limit?: number, f?: StatsFilter): RequestRow[] {
    return this.log.getRecent(limit, f);
  }

  getSummary(days?: number, f?: StatsFilter) {
    return this.log.getSummary(days, f);
  }

  getByKey(sinceMs?: number, f?: StatsFilter): GroupedTotals[] {
    return this.log.getByKey(sinceMs, f);
  }

  getByEndpoint(sinceMs?: number, f?: StatsFilter): GroupedTotals[] {
    return this.log.getByEndpoint(sinceMs, f);
  }

  getBySource(sinceMs?: number, f?: StatsFilter): GroupedTotals[] {
    return this.log.getBySource(sinceMs, f);
  }

  getDailyByKey(sinceMs: number, f?: StatsFilter) {
    return this.log.getDailyByKey(sinceMs, f);
  }

  /** The request log's DB also holds asx launch sessions (session-tokens.ts). */
  get sessions(): Pick<RequestLog, 'createSession' | 'sessionByTokenHash' | 'getSession' | 'touchSession' | 'endSession' | 'listSessions'> {
    return this.log;
  }
}

export const defaultStatsManager = new GatewayStatsManager();
