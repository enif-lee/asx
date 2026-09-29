// Gateway API calls for commands that, in remote mode, can no longer read the
// local registry or docker exec into a vault.
import { gatewayTarget } from './target.js';
import { gatewayClientKey } from '../gateway/gateway-config.js';
import { renderUsageBar } from '../utils/bar.js';
import type { UsageRow } from '../gateway/usage.js';

export interface RemoteAccount {
  accountName: string;
  provider: string;
  vaultUser: string;
  hasToken: boolean;
  label?: string;
}

export async function gatewayApi(pathname: string, init: RequestInit = {}): Promise<any> {
  const t = gatewayTarget();
  const key = gatewayClientKey();
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (init.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${t.url}${pathname}`, { ...init, headers });
  const text = await res.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : {}; } catch {}
  if (!res.ok) {
    const msg = typeof body === 'object' && body ? body.error?.message || body.error || JSON.stringify(body) : text;
    throw new Error(`gateway ${init.method || 'GET'} ${pathname}: HTTP ${res.status} ${msg}`);
  }
  return body;
}

export function fetchRemoteAccounts(): Promise<RemoteAccount[]> {
  return gatewayApi('/api/accounts');
}

export async function fetchRemoteUsage(force = false): Promise<UsageRow[]> {
  const j = await gatewayApi(force ? '/api/usage?refresh=1' : '/api/usage');
  return Array.isArray(j) ? j : j.rows || [];
}

/**
 * `fetchRemoteUsage` plus the server's refresh clock: `nextRefreshAt` (absolute
 * epoch ms) comes from the `x-usage-next-refresh-at` header so callers (usage
 * live) follow the gateway's TTL instead of their own interval, and every
 * surface shows the same countdown no matter when its poll landed.
 */
export async function fetchRemoteUsageWithClock(clock: { nextRefreshAt?: number }): Promise<UsageRow[]> {
  const t = gatewayTarget();
  const key = gatewayClientKey();
  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${t.url}/api/usage`, { headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`gateway GET /api/usage: HTTP ${res.status} ${text}`);
  let body: any = text;
  try { body = text ? JSON.parse(text) : {}; } catch {}
  const v = Number(res.headers.get('x-usage-next-refresh-at'));
  if (Number.isFinite(v) && v > 0) clock.nextRefreshAt = v;
  return Array.isArray(body) ? body : body.rows || [];
}

/** One `label: bar used X% - reset` line per quota window, the adapters' text shape. */
export function usageTextFromRow(row: UsageRow): string {
  return row.windows.map((w) => {
    const bar = renderUsageBar(w.usedPct, w.elapsedPct == null ? null : w.elapsedPct / 100);
    return `${w.label || 'quota'}: ${bar} used ${w.usedPct.toFixed(1)}%${w.resetLabel ? ` - ${w.resetLabel}` : ''}`;
  }).join('\n');
}
