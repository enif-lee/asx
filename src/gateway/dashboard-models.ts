/** Group GET /v1/models entries by upstream model id for the dashboard list. */

import { canonicalizeModelId } from '../proxy/models.js';
import { humanModelName } from './models.js';
import {
  backendRank,
  detectFamily,
  isBackendEnabled,
  prefForModel,
  type RouteFamily,
  type RoutePriorityPolicy,
} from './route-priority.js';
import { isModelEnabled, latestPerFamily } from './model-catalog.js';

export interface DashboardModelEntry {
  id: string;
  owned_by?: string;
  accountName?: string;
  real_model?: string;
  realModel?: string;
  display_name?: string;
  provider?: string;
}

export interface DashboardModelAccount {
  accountName: string;
  virtualId: string;
  provider: string;
  chipLabel: string;
  preferred?: boolean;
  enabled?: boolean;
}

export interface DashboardModelGroup {
  modelId: string;
  label: string;
  family: RouteFamily;
  enabled: boolean;
  accounts: DashboardModelAccount[];
}

function cmp(a: string, b: string): number {
  return a.localeCompare(b, 'en-US', { numeric: true, sensitivity: 'base' });
}

export function providerFromAccount(accountName: string, fallback = ''): string {
  const m = accountName.match(/\.([a-z0-9-]+)$/i);
  return (m?.[1] || fallback).toLowerCase();
}

export function shortAccountName(accountName: string, provider: string): string {
  const suffix = `.${provider}`;
  if (provider && accountName.toLowerCase().endsWith(suffix)) {
    return accountName.slice(0, -suffix.length);
  }
  return accountName;
}

function prettyLabel(entry: DashboardModelEntry, accountName: string, modelId: string): string {
  let label = (entry.display_name || entry.id || '').trim();
  if (accountName && label.startsWith(`${accountName} `)) label = label.slice(accountName.length + 1);
  return label || modelId;
}

export function assignChipLabels(accounts: Array<Omit<DashboardModelAccount, 'chipLabel'> & { chipLabel?: string }>): DashboardModelAccount[] {
  const seen = new Map<string, number>();
  return accounts.map((a) => {
    const prov = a.provider || 'account';
    const n = (seen.get(prov) || 0) + 1;
    seen.set(prov, n);
    const chipLabel = n === 1 ? prov : `${prov}: ${shortAccountName(a.accountName, prov)}`;
    return {
      accountName: a.accountName,
      virtualId: a.virtualId,
      provider: prov,
      chipLabel,
      preferred: a.preferred,
      enabled: a.enabled,
    };
  });
}

export function groupModelsByRealId(
  models: DashboardModelEntry[],
  policy?: RoutePriorityPolicy,
): DashboardModelGroup[] {
  const groups = new Map<string, DashboardModelGroup>();
  const latest = latestPerFamily(models.map((m) => m.real_model || m.realModel || m.id));
  for (const m of models) {
    const accountName = m.owned_by || m.accountName || '';
    const rawId = m.real_model || m.realModel || m.id;
    const modelId = canonicalizeModelId(rawId);
    let g = groups.get(modelId);
    if (!g) {
      g = {
        modelId,
        label: humanModelName(modelId) || prettyLabel(m, accountName, rawId),
        family: detectFamily(modelId),
        enabled: isModelEnabled(policy, modelId, undefined, latest),
        accounts: [],
      };
      groups.set(modelId, g);
    }
    const provider = (m.provider || providerFromAccount(accountName)).toLowerCase();
    if (g.accounts.some((a) => a.provider === provider && a.accountName === accountName)) continue;
    g.accounts.push({
      accountName,
      virtualId: m.id,
      provider,
      chipLabel: provider,
    });
  }
  const out = [...groups.values()];
  for (const g of out) {
    const usePriority = !!policy?.enabled && prefForModel(policy, g.modelId).enabled;
    if (usePriority && policy) {
      const pref = prefForModel(policy, g.modelId);
      g.accounts.sort((a, b) =>
        backendRank(pref, a.provider) - backendRank(pref, b.provider)
        || cmp(a.accountName, b.accountName),
      );
      g.accounts = assignChipLabels(g.accounts);
      const firstOn = g.accounts.find((a) => isBackendEnabled(pref, a.provider));
      for (const a of g.accounts) {
        a.enabled = isBackendEnabled(pref, a.provider);
        a.preferred = !!firstOn && a.accountName === firstOn.accountName && a.provider === firstOn.provider;
      }
    } else {
      g.accounts.sort((a, b) => cmp(a.provider, b.provider) || cmp(a.accountName, b.accountName));
      g.accounts = assignChipLabels(g.accounts);
      for (const a of g.accounts) {
        a.enabled = true;
        a.preferred = false;
      }
    }
  }
  out.sort((a, b) => cmp(a.label, b.label) || cmp(a.modelId, b.modelId));
  return out;
}

export function compactSearchText(s: string): string {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function modelGroupSearchHaystack(g: DashboardModelGroup): string {
  return [
    g.label,
    g.modelId,
    g.family,
    ...(g.accounts || []).flatMap((a) => [a.chipLabel, a.accountName, a.provider, a.virtualId]),
  ].filter(Boolean).join(' ');
}

/** Token match: `glm 5.3` hits `GLM5.3` / `glm-5.3`; every whitespace token must match. */
export function modelGroupMatchesQuery(g: DashboardModelGroup, query: string): boolean {
  const raw = (query || '').trim().toLowerCase();
  if (!raw) return true;
  const hay = modelGroupSearchHaystack(g).toLowerCase();
  const compactHay = compactSearchText(hay);
  return raw.split(/\s+/).every((tok) => {
    if (hay.includes(tok)) return true;
    const compact = compactSearchText(tok);
    return compact.length > 0 && compactHay.includes(compact);
  });
}

export function filterModelGroups(groups: DashboardModelGroup[], query: string): DashboardModelGroup[] {
  if (!(query || '').trim()) return groups;
  return groups.filter((g) => modelGroupMatchesQuery(g, query));
}
