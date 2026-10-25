import type { AccountUsageStats, QuotaWindow } from './types.js';
import { projectPace } from './pace.js';
import { formatReset } from '../utils/bar.js';

export interface UsageAccount {
  accountName: string;
  provider: string;
  vaultUser?: string;
  hasToken?: boolean;
  label?: string;
}

export interface UsageWindowView {
  label: string;
  usedPct: number;
  elapsedPct: number | null;
  resetLabel: string;
  note: string;
}

export interface UsageRow {
  accountName: string;
  provider: string;
  vaultUser?: string;
  hasToken?: boolean;
  label?: string;
  requestCount: number;
  /** All-time input+output tokens from the request log (not a quota). */
  totalTokens: number;
  windows: UsageWindowView[];
  na: boolean;
  /** The last refresh failed (rate limit, server, network): windows are from before it. */
  stale?: boolean;
  /** No provider call before this time (ms epoch) — backing off after a failure. */
  retryAt?: number;
}

/**
 * Build per-account usage rows with one view per quota window.
 * Token/request counters are never treated as a quota limit.
 */
export function buildUsageRows(
  accounts: UsageAccount[],
  stats: AccountUsageStats[],
  now?: number,
): UsageRow[] {
  const byName = new Map(stats.map((s) => [s.accountName, s]));
  return accounts.map((a) => {
    const s = byName.get(a.accountName);
    const quotas: QuotaWindow[] = (s?.quotas || []).filter((q) => q && q.limit > 0);
    const windows: UsageWindowView[] = quotas.map((q) => {
      const pace = projectPace({
        used: q.used,
        limit: q.limit,
        resetsAt: q.resetsAt,
        windowStart: q.windowStart,
        now,
      });
      return {
        label: q.label || '',
        usedPct: Math.min(100, pace.utilization * 100),
        elapsedPct: pace.evenPacePct ?? null,
        resetLabel: q.resetsAt ? formatReset(q.resetsAt, now ?? Date.now()) : '',
        note: pace.note,
      };
    });
    return {
      accountName: a.accountName,
      provider: a.provider,
      vaultUser: a.vaultUser,
      hasToken: a.hasToken,
      label: a.label,
      requestCount: s?.requestCount ?? 0,
      totalTokens: s?.totalTokens ?? 0,
      windows,
      na: windows.length === 0,
    };
  });
}
