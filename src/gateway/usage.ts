import type { AccountUsageStats, QuotaWindow } from './types.js';
import { formatResetRemaining, projectPace, type PaceProjection } from './pace.js';

export interface UsageAccount {
  accountName: string;
  provider: string;
  vaultUser?: string;
  hasToken?: boolean;
  label?: string;
}

export interface UsageRow {
  accountName: string;
  provider: string;
  vaultUser?: string;
  hasToken?: boolean;
  label?: string;
  requestCount: number;
  quota: QuotaWindow | null;
  pace: PaceProjection | null;
  resetLabel: string;
  barPct: number;
  na: boolean;
}

/**
 * Build per-account usage rows. Token/request counters are never treated as a quota limit.
 */
export function buildUsageRows(
  accounts: UsageAccount[],
  stats: AccountUsageStats[],
  now?: number,
): UsageRow[] {
  const byName = new Map(stats.map((s) => [s.accountName, s]));
  return accounts.map((a) => {
    const s = byName.get(a.accountName);
    const quota = s?.quota && s.quota.limit > 0 ? s.quota : null;
    const pace = quota
      ? projectPace({
          used: quota.used,
          limit: quota.limit,
          resetsAt: quota.resetsAt,
          windowStart: quota.windowStart,
          now,
        })
      : null;
    return {
      accountName: a.accountName,
      provider: a.provider,
      vaultUser: a.vaultUser,
      hasToken: a.hasToken,
      label: a.label,
      requestCount: s?.requestCount ?? 0,
      quota,
      pace,
      resetLabel: quota?.resetsAt ? formatResetRemaining(quota.resetsAt, now) : '',
      barPct: pace ? Math.min(100, pace.utilization * 100) : 0,
      na: !quota,
    };
  });
}
