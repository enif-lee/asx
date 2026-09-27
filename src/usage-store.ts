// Storage for `asx usage`: the 5-minute usage-text cache and quota history.
//
// stats.sqlite has one writer at a time: the gateway, whenever it runs. The
// vault container sees the file through a bind mount that does not share
// file locks with the host, so a host process opening it concurrently tears
// pages (and once split the DB in two). The CLI therefore goes through the
// gateway API and opens the file itself only when no gateway is listening.
import type { QuotaWindow } from './gateway/types.js';
import { gatewayClientKey } from './gateway/gateway-config.js';
import { gatewayTarget } from './client/target.js';
import type { RequestLog, UsageHistoryFilter, UsageHistoryRow } from './gateway/request-log.js';

export interface CachedUsageText { ts: number; text: string }

export interface UsageStore {
  getUsageText(account: string): Promise<CachedUsageText | undefined>;
  saveUsage(account: string, provider: string, text: string, quotas: QuotaWindow[], now: number): Promise<void>;
  getUsageHistory(f: UsageHistoryFilter): Promise<UsageHistoryRow[]>;
}

/** The gateway is up but refused or failed the request; the local DB must not be touched. */
export class GatewayStoreError extends Error {}

const NO_GATEWAY = Symbol('no-gateway');

function isConnRefused(e: any): boolean {
  return (e?.cause?.code ?? e?.code) === 'ECONNREFUSED';
}

async function isAsxGateway(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2000) });
    return r.ok && (await r.json())?.service === 'asx-gateway';
  } catch {
    return false;
  }
}

export function createUsageStore(opts: {
  baseUrl?: string;
  openLocal?: () => Promise<RequestLog>;
} = {}): UsageStore {
  const base = opts.baseUrl ?? gatewayTarget().url;
  const openLocal = opts.openLocal ?? (async () => new (await import('./gateway/request-log.js')).RequestLog());

  /** Gateway response, or NO_GATEWAY when nothing (or not asx) listens on the port. */
  const call = async (path: string, init?: RequestInit): Promise<Response | typeof NO_GATEWAY> => {
    let res: Response;
    try {
      const key = gatewayClientKey();
      const headers = key ? { ...(init?.headers as Record<string, string> | undefined), authorization: `Bearer ${key}` } : init?.headers;
      res = await fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      // The local request log only describes a local gateway, never a remote one.
      if (isConnRefused(e) && !gatewayTarget().remote) return NO_GATEWAY;
      throw new GatewayStoreError(`gateway ${path}: ${(e as Error)?.message || e}`);
    }
    if (res.status === 404 && !(await isAsxGateway(base))) return NO_GATEWAY;
    if (!res.ok) throw new GatewayStoreError(`gateway ${path}: HTTP ${res.status} (restart the gateway if it predates this CLI)`);
    return res;
  };

  const withLocal = async <T>(fn: (log: RequestLog) => T): Promise<T> => {
    const log = await openLocal();
    try { return fn(log); } finally { log.close(); }
  };

  return {
    async getUsageText(account) {
      try {
        const res = await call(`/api/usage/cache?account=${encodeURIComponent(account)}`);
        if (res === NO_GATEWAY) return withLocal((log) => log.getUsageText(account));
        return ((await res.json()) as CachedUsageText | null) ?? undefined;
      } catch {
        return undefined; // a cache miss just refetches
      }
    },

    async saveUsage(account, provider, text, quotas, now) {
      const res = await call('/api/usage/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account, provider, text, quotas, ts: now }),
      });
      if (res !== NO_GATEWAY) return;
      await withLocal((log) => {
        if (quotas.length) log.recordUsageSnapshot(account, provider, quotas, now);
        if (text) log.setUsageText(account, provider, text, now);
      });
    },

    async getUsageHistory(f) {
      const q = new URLSearchParams();
      if (f.account) q.set('account', f.account);
      if (f.provider) q.set('provider', f.provider);
      if (f.label) q.set('window', f.label);
      if (f.sinceMs != null) q.set('from', String(f.sinceMs));
      if (f.untilMs != null) q.set('to', String(f.untilMs));
      if (f.limit) q.set('limit', String(f.limit));
      const res = await call(`/api/usage/history?${q}`);
      if (res === NO_GATEWAY) return withLocal((log) => log.getUsageHistory(f));
      return (await res.json()) as UsageHistoryRow[];
    },
  };
}

export const defaultUsageStore = createUsageStore();
