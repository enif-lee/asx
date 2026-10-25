import type { UsageRow } from '../../../src/gateway/usage.js';
import type { DashboardModelGroup } from '../../../src/gateway/dashboard-models.js';
import type { RoutePriorityPolicy, RouteFamily } from '../../../src/gateway/route-priority.js';
import type { GatewaySettings } from '../../../src/gateway/gateway-config.js';

export type { UsageRow, DashboardModelGroup, RoutePriorityPolicy, RouteFamily, GatewaySettings };

export interface ModelGroupsResponse {
  groups: DashboardModelGroup[];
  policy: RoutePriorityPolicy;
  families: Record<string, string>;
}

// Inbound API key (gateway.json apiKeys). `/dashboard?key=…` (the menubar opens
// it that way) stores it; a 401 asks once. Without keys configured nothing changes.
const KEY_STORAGE = 'asx-gateway-key';

function storedKey(): string | null {
  try { return localStorage.getItem(KEY_STORAGE); } catch { return null; }
}

function storeKey(key: string | null): void {
  try {
    if (key) localStorage.setItem(KEY_STORAGE, key);
    else localStorage.removeItem(KEY_STORAGE);
  } catch {}
}

(() => {
  try {
    const url = new URL(window.location.href);
    const key = url.searchParams.get('key');
    if (key) {
      storeKey(key);
      url.searchParams.delete('key');
      window.history.replaceState(null, '', url.toString());
    }
  } catch {}
})();

let prompting: Promise<string | null> | null = null;

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const withKey = (key: string | null): RequestInit => (key
    ? { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${key}` } }
    : init);
  let r = await fetch(input, withKey(storedKey()));
  if (r.status !== 401) return r;
  prompting ??= Promise.resolve(window.prompt('asx gateway API key (gateway.json apiKeys)'))
    .finally(() => { setTimeout(() => { prompting = null; }, 0); });
  const key = await prompting;
  if (!key) return r;
  storeKey(key);
  r = await fetch(input, withKey(key));
  if (r.status === 401) storeKey(null);
  return r;
}

export async function fetchHealth(): Promise<boolean> {
  try {
    const r = await fetch('/healthz');
    const j = await r.json();
    return j?.status === 'ok';
  } catch {
    return false;
  }
}

/** Accounts with a request in flight right now (the menubar icon's source). */
export async function fetchActiveAccounts(): Promise<Set<string>> {
  try {
    const j = await (await fetch('/healthz')).json();
    return new Set((j?.activity?.activeAccounts || []).map((a: { account: string }) => a.account));
  } catch {
    return new Set();
  }
}

export interface UsageResponse {
  rows: UsageRow[];
  /** Absolute epoch ms of the gateway's next quota refresh (null when unknown). */
  usageRefreshAt: number | null;
}

export async function fetchUsage(force = false): Promise<UsageResponse> {
  const r = await apiFetch(force ? '/api/usage?refresh=1' : '/api/usage');
  const refreshAt = Number(r.headers.get('x-usage-next-refresh-at'));
  const j = await r.json();
  let rows: UsageRow[] = Array.isArray(j) ? j : (j.rows || []);
  if (rows.length && !rows.every((row) => typeof row.totalTokens === 'number')) {
    const stats = await fetchStats();
    const tokens = new Map(stats.map((s) => [s.accountName, s.totalTokens || 0]));
    rows = rows.map((row) => ({ ...row, totalTokens: tokens.get(row.accountName) ?? 0 }));
  }
  return { rows, usageRefreshAt: Number.isFinite(refreshAt) && refreshAt > 0 ? refreshAt : null };
}

export interface StatsSummaryDay {
  day: string;
  requests: number;
  input: number;
  output: number;
}

export interface StatsSummary {
  days: number;
  totals: { requests?: number; input?: number; output?: number };
  daily: StatsSummaryDay[];
}

export async function fetchStatsSummary(days = 30): Promise<StatsSummary | null> {
  try {
    const r = await apiFetch(`/api/stats/summary?days=${days}`);
    const j = await r.json();
    return j && Array.isArray(j.daily) ? j : null;
  } catch {
    return null;
  }
}

export interface StatsAccountRow {
  accountName: string;
  requestCount?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export async function fetchStats(): Promise<StatsAccountRow[]> {
  const r = await apiFetch('/api/stats');
  const j = await r.json();
  return Array.isArray(j) ? j : [];
}

export interface TokenWindow {
  requests: number;
  input: number;
  output: number;
  cached: number;
}

export interface AccountTokens {
  now: number;
  windows: { '5h': Record<string, TokenWindow>; daily: Record<string, TokenWindow>; weekly: Record<string, TokenWindow> };
}

export async function fetchAccountTokens(): Promise<AccountTokens | null> {
  try {
    const r = await apiFetch('/api/stats/tokens');
    const j = await r.json();
    return j && j.windows ? j : null;
  } catch {
    return null;
  }
}

export async function fetchModelGroups(force = false): Promise<ModelGroupsResponse> {
  const r = await apiFetch(force ? '/api/model-groups?refresh=1' : '/api/model-groups');
  const j = await r.json();
  return {
    groups: j.groups || [],
    policy: j.policy || { enabled: true, families: {}, models: {}, catalog: {} },
    families: j.families || {},
  };
}

export async function saveRoutePriority(policy: RoutePriorityPolicy): Promise<RoutePriorityPolicy> {
  const r = await apiFetch('/api/route-priority', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ policy }),
  });
  const j = await r.json();
  return j.policy || policy;
}

export async function preferBackend(modelId: string, provider: string): Promise<RoutePriorityPolicy | undefined> {
  const r = await apiFetch('/api/route-priority/prefer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelId, provider }),
  });
  const j = await r.json();
  return j.policy;
}

export async function fetchSettings(): Promise<GatewaySettings | null> {
  try {
    const j = await (await apiFetch('/api/settings')).json();
    return j.settings || null;
  } catch {
    return null;
  }
}

/** Partial update of the dashboard-editable gateway.json keys; throws the gateway's error. */
export async function saveSettings(patch: unknown): Promise<GatewaySettings> {
  const r = await apiFetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: patch }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.settings;
}
