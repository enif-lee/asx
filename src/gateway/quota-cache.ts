import type { QuotaWindow } from './types.js';

export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;

export function parseQuotaFromUsageText(text: string, now = Date.now()): QuotaWindow | null {
  if (!text) return null;
  const abs = text.match(/\((\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\)/);
  const pct = text.match(/(\d+(?:\.\d+)?)\s*%\s*\/\s*(\d+(?:\.\d+)?)\s*%/);
  const usedOnly = text.match(/used (\d+(?:\.\d+)?)\s*%/);
  let used: number | undefined;
  let limit: number | undefined;
  if (abs) {
    used = Number(abs[1]);
    limit = Number(abs[2]);
  } else if (pct) {
    used = Number(pct[2]);
    limit = 100;
  } else if (usedOnly) {
    used = Number(usedOnly[1]);
    limit = 100;
  }
  if (used == null || limit == null || !(limit > 0) || !Number.isFinite(used) || !Number.isFinite(limit)) {
    return null;
  }
  // Legacy `billingPeriodEnd=` (ISO) or the human `resets yyyy-MM-dd HH:mm`
  // (local time) that formatReset() emits on the same quota line.
  const iso = text.match(/billingPeriodEnd=(\d{4}-\d{2}-\d{2}(?:[T\s][\d:.+-Z]*)?)/);
  const plain = !iso ? text.match(/resets (\d{4}-\d{2}-\d{2} \d{2}:\d{2})/) : null;
  const raw = iso?.[1] ?? plain?.[1];
  let resetsAt: string | undefined;
  if (raw) {
    const t = new Date(raw).getTime();
    if (!Number.isNaN(t)) resetsAt = new Date(t).toISOString();
  }
  return {
    used,
    limit,
    resetsAt,
    windowStart: new Date(now).toISOString(),
    label: labelFromUsageText(text),
  };
}

// Window label from the first quota line's `xxx:` prefix (e.g. `5h:`, `gemini (7d):`, `total:`).
function labelFromUsageText(text: string): string {
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([^:]+?)\s*:/);
    if (m && /used\s+\d|%\s*\/\s*\d|\(\d+(?:\.\d+)?\/\d+(?:\.\d+)?\)/.test(line)) return m[1].trim();
    const fallback = line.match(/^\s*([^:\s]+):/);
    if (fallback && /used\s+\d|%\s*\/\s*\d|\(\d+(?:\.\d+)?\/\d+(?:\.\d+)?\)/.test(line)) return fallback[1];
  }
  return '';
}

export type UsageFetchFn = (account: { accountName: string; provider: string }) => Promise<string>;
export type QuotaFetchFn = (account: { accountName: string; provider: string }) => Promise<QuotaWindow[]>;

export class UsageQuotaCache {
  private entries = new Map<string, { at: number; quotas: QuotaWindow[] }>();

  constructor(
    private ttlMs = USAGE_CACHE_TTL_MS,
    private now: () => number = () => Date.now(),
  ) {}

  invalidate(accountName?: string): void {
    if (!accountName) this.entries.clear();
    else this.entries.delete(accountName);
  }

  peek(accountName: string): QuotaWindow[] | undefined {
    const hit = this.entries.get(accountName);
    if (!hit) return undefined;
    if (this.now() - hit.at >= this.ttlMs) return undefined;
    return hit.quotas;
  }

  /** Ms until the earliest cached entry expires — the next moment a plain (non-forced) read refetches. */
  nextRefreshIn(): number {
    const t = this.now();
    let min = Infinity;
    for (const e of this.entries.values()) {
      min = Math.min(min, e.at + this.ttlMs - t);
    }
    return Number.isFinite(min) ? Math.max(0, min) : 0;
  }

  async quotaFor(
    account: { accountName: string; provider: string },
    fetchFn: UsageFetchFn,
    force = false,
  ): Promise<QuotaWindow[]> {
    const key = account.accountName;
    const hit = this.entries.get(key);
    const t = this.now();
    if (!force && hit && t - hit.at < this.ttlMs) return hit.quotas;
    let quotas: QuotaWindow[] = [];
    try {
      const text = await fetchFn(account);
      const q = parseQuotaFromUsageText(text, t);
      quotas = q ? [q] : [];
    } catch {
      quotas = hit?.quotas ?? [];
    }
    this.entries.set(key, { at: t, quotas });
    return quotas;
  }

  // Structured variant for adapters with getQuotas(): same TTL semantics,
  // but the quotas (including real windowStarts) skip text parsing.
  async quotaForStructured(
    account: { accountName: string; provider: string },
    fetchFn: QuotaFetchFn,
    force = false,
  ): Promise<QuotaWindow[]> {
    const key = account.accountName;
    const hit = this.entries.get(key);
    const t = this.now();
    if (!force && hit && t - hit.at < this.ttlMs) return hit.quotas;
    let quotas: QuotaWindow[] = [];
    try {
      quotas = (await fetchFn(account)) || [];
    } catch {
      quotas = hit?.quotas ?? [];
    }
    this.entries.set(key, { at: t, quotas });
    return quotas;
  }
}

/** Menubar icon reads `?cached=1` so its 30s poll does not refresh provider quotas. */
export function isCachedUsageRequest(url: string | undefined): boolean {
  try {
    return new URL(url || '/', 'http://127.0.0.1').searchParams.get('cached') === '1';
  } catch {
    return false;
  }
}

export const defaultUsageQuotaCache = new UsageQuotaCache();
