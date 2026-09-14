import type { DashboardModelGroup } from '../../../src/gateway/dashboard-models.js';
import type { RoutePriorityPolicy } from '../../../src/gateway/route-priority.js';
import type { UsageRow } from '../../../src/gateway/usage.js';

export const DASHBOARD_SNAPSHOT_KEY = 'asx.dashboard.v1';

export interface DashboardSnapshot {
  rows: UsageRow[];
  groups: DashboardModelGroup[];
  policy: RoutePriorityPolicy;
  familyLabels: Record<string, string>;
}

export function readSnapshot(raw: string | null): DashboardSnapshot | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as Partial<DashboardSnapshot>;
    if (!Array.isArray(j.rows) || !Array.isArray(j.groups)) return null;
    return {
      rows: j.rows,
      groups: j.groups,
      policy: j.policy || { enabled: true, families: {}, models: {}, catalog: {} },
      familyLabels: j.familyLabels || {},
    };
  } catch {
    return null;
  }
}

export function loadSnapshot(): DashboardSnapshot | null {
  try {
    return readSnapshot(localStorage.getItem(DASHBOARD_SNAPSHOT_KEY));
  } catch {
    return null;
  }
}

export function saveSnapshot(snap: DashboardSnapshot): void {
  try {
    localStorage.setItem(DASHBOARD_SNAPSHOT_KEY, JSON.stringify(snap));
  } catch {
    // quota / private mode
  }
}
