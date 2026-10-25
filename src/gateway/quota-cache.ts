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

/**
 * A transient usage-fetch failure (429, 5xx, network): the cache keeps the
 * last good quotas and backs off instead of clearing them. Adapters return []
 * for "no credential / no data" and throw this for "try again later".
 */
export class QuotaFetchError extends Error {
  constructor(message: string, readonly status = 0, readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Retry-After header (seconds or an HTTP date) → ms, or undefined. */
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Backoff after consecutive failures: Retry-After when given, else 1, 2, 4 … 30 min. */
export function backoffMs(failures: number, retryAfterMs?: number): number {
  if (retryAfterMs != null) return Math.min(60 * 60_000, Math.max(30_000, retryAfterMs));
  return Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, failures - 1));
}

export interface QuotaState {
  /** The quotas shown are from before a failed refresh. */
  stale: boolean;
  /** No provider call for this account before this time (ms epoch). */
  backoffUntil?: number;
  lastError?: string;
}

export type UsageFetchFn = (account: { accountName: string; provider: string }) => Promise<string>;
export type QuotaFetchFn = (account: { accountName: string; provider: string }) => Promise<QuotaWindow[]>;

interface Entry {
  at: number;
  quotas: QuotaWindow[];
  stale?: boolean;
  failures?: number;
  backoffUntil?: number;
  lastError?: string;
}

export class UsageQuotaCache {
  private entries = new Map<string, Entry>();
  // One provider call per account at a time: concurrent readers share it.
  private inflight = new Map<string, Promise<QuotaWindow[]>>();

  constructor(
    private ttlMs = USAGE_CACHE_TTL_MS,
    private now: () => number = () => Date.now(),
  ) {}

  /** Expire cached quotas (next read refetches); an active backoff survives. */
  invalidate(accountName?: string): void {
    for (const [k, e] of this.entries) {
      if (accountName && k !== accountName) continue;
      if (e.backoffUntil != null && this.now() < e.backoffUntil) e.at = 0;
      else this.entries.delete(k);
    }
  }

  state(accountName: string): QuotaState {
    const e = this.entries.get(accountName);
    const backingOff = e?.backoffUntil != null && this.now() < e.backoffUntil;
    return { stale: !!e?.stale, backoffUntil: backingOff ? e!.backoffUntil : undefined, lastError: e?.lastError };
  }

  /** In backoff after a failure: callers must not contact the provider yet. */
  backingOff(accountName: string): boolean {
    const until = this.entries.get(accountName)?.backoffUntil;
    return until != null && this.now() < until;
  }

  /** Record a failure seen outside quotaFor* (e.g. the CLI's text fetch through the gateway). */
  noteFailure(accountName: string, err: QuotaFetchError | Error): void {
    const t = this.now();
    const prev = this.entries.get(accountName);
    const failures = (prev?.failures ?? 0) + 1;
    const retryAfter = err instanceof QuotaFetchError ? err.retryAfterMs : undefined;
    this.entries.set(accountName, {
      at: prev?.at ?? 0,
      quotas: prev?.quotas ?? [],
      stale: !!prev?.quotas?.length,
      failures,
      backoffUntil: t + backoffMs(failures, retryAfter),
      lastError: err.message,
    });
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
      // A failed entry refetches when its backoff ends, not at its old TTL.
      const due = e.backoffUntil != null && e.backoffUntil > t ? e.backoffUntil : e.at + this.ttlMs;
      min = Math.min(min, due - t);
    }
    return Number.isFinite(min) ? Math.max(0, min) : 0;
  }

  async quotaFor(
    account: { accountName: string; provider: string },
    fetchFn: UsageFetchFn,
    force = false,
  ): Promise<QuotaWindow[]> {
    return this.load(account, async (acc) => {
      const q = parseQuotaFromUsageText(await fetchFn(acc), this.now());
      return q ? [q] : [];
    }, force);
  }

  // Structured variant for adapters with getQuotas(): same TTL semantics,
  // but the quotas (including real windowStarts) skip text parsing.
  async quotaForStructured(
    account: { accountName: string; provider: string },
    fetchFn: QuotaFetchFn,
    force = false,
  ): Promise<QuotaWindow[]> {
    return this.load(account, async (acc) => (await fetchFn(acc)) || [], force);
  }

  private load(
    account: { accountName: string; provider: string },
    fetchFn: QuotaFetchFn,
    force: boolean,
  ): Promise<QuotaWindow[]> {
    const key = account.accountName;
    const hit = this.entries.get(key);
    const t = this.now();
    if (!force && hit && t - hit.at < this.ttlMs) return Promise.resolve(hit.quotas);
    // Even a forced refresh waits out a backoff: that is what the provider asked for.
    if (hit?.backoffUntil != null && t < hit.backoffUntil) return Promise.resolve(hit.quotas);
    const running = this.inflight.get(key);
    if (running) return running;
    const p = (async () => {
      try {
        const quotas = await fetchFn(account);
        this.entries.set(key, { at: this.now(), quotas });
        return quotas;
      } catch (e: any) {
        // Transient failure: keep the last good quotas (marked stale) and back off.
        this.noteFailure(key, e instanceof Error ? e : new Error(String(e)));
        return this.entries.get(key)!.quotas;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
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
