import type { UsageRow } from '../../../src/gateway/usage.js';
import type { DashboardModelGroup } from '../../../src/gateway/dashboard-models.js';
import type { RoutePriorityPolicy, RouteFamily } from '../../../src/gateway/route-priority.js';

export type { UsageRow, DashboardModelGroup, RoutePriorityPolicy, RouteFamily };

export interface ModelGroupsResponse {
  groups: DashboardModelGroup[];
  policy: RoutePriorityPolicy;
  families: Record<string, string>;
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

export async function fetchUsage(force = false): Promise<UsageRow[]> {
  const r = await fetch(force ? '/api/usage?refresh=1' : '/api/usage');
  const j = await r.json();
  const rows: UsageRow[] = Array.isArray(j) ? j : (j.rows || []);
  if (!rows.length || rows.every((row) => typeof row.totalTokens === 'number')) return rows;
  const stats = await fetchStats();
  const tokens = new Map(stats.map((s) => [s.accountName, s.totalTokens || 0]));
  return rows.map((row) => ({ ...row, totalTokens: tokens.get(row.accountName) ?? 0 }));
}

export interface StatsAccountRow {
  accountName: string;
  requestCount?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export async function fetchStats(): Promise<StatsAccountRow[]> {
  const r = await fetch('/api/stats');
  const j = await r.json();
  return Array.isArray(j) ? j : [];
}

export async function fetchModelGroups(force = false): Promise<ModelGroupsResponse> {
  const r = await fetch(force ? '/api/model-groups?refresh=1' : '/api/model-groups');
  const j = await r.json();
  return {
    groups: j.groups || [],
    policy: j.policy || { enabled: true, families: {}, models: {}, catalog: {} },
    families: j.families || {},
  };
}

export async function saveRoutePriority(policy: RoutePriorityPolicy): Promise<RoutePriorityPolicy> {
  const r = await fetch('/api/route-priority', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ policy }),
  });
  const j = await r.json();
  return j.policy || policy;
}

export async function preferBackend(modelId: string, provider: string): Promise<RoutePriorityPolicy | undefined> {
  const r = await fetch('/api/route-priority/prefer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelId, provider }),
  });
  const j = await r.json();
  return j.policy;
}
