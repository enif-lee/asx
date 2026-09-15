import fs from 'node:fs';
import path from 'node:path';
import { getAsxConfigDir, ensureDirFor } from '../utils/platform.js';

export const ROUTE_FAMILIES = ['gpt', 'claude', 'grok', 'swe', 'cursor', 'glm', 'kimi', 'gemini', 'other'] as const;
export type RouteFamily = (typeof ROUTE_FAMILIES)[number];

export interface RouteBackendPref {
  id: string;
  enabled: boolean;
}

export interface RouteFamilyPref {
  enabled: boolean;
  backends: RouteBackendPref[];
}

export interface RoutePriorityPolicy {
  enabled: boolean;
  families: Record<RouteFamily, RouteFamilyPref>;
  /** Per-model overrides, keyed by lowercase real_model. */
  models: Record<string, RouteFamilyPref>;
}

export const FAMILY_LABELS: Record<RouteFamily, string> = {
  gpt: 'GPT',
  claude: 'Claude',
  grok: 'Grok',
  swe: 'SWE',
  cursor: 'Cursor',
  glm: 'GLM',
  kimi: 'Kimi',
  gemini: 'Gemini',
  other: 'Other',
};

const DEFAULT_BACKENDS: Record<RouteFamily, string[]> = {
  gpt: ['codex', 'cursor', 'devin', 'agy'],
  claude: ['claude', 'cursor', 'devin'],
  grok: ['grok', 'cursor', 'devin'],
  swe: ['devin', 'cursor'],
  cursor: ['cursor', 'devin'],
  glm: ['zai', 'cursor', 'devin'],
  kimi: ['kimi', 'cursor', 'devin'],
  gemini: ['agy', 'cursor', 'devin'],
  other: [],
};

function prefsFromIds(ids: string[]): RouteBackendPref[] {
  return ids.map((id) => ({ id, enabled: true }));
}

export function defaultFamilyPref(family: RouteFamily): RouteFamilyPref {
  return { enabled: true, backends: prefsFromIds(DEFAULT_BACKENDS[family]) };
}

export function defaultRoutePriority(): RoutePriorityPolicy {
  const families = {} as Record<RouteFamily, RouteFamilyPref>;
  for (const f of ROUTE_FAMILIES) families[f] = defaultFamilyPref(f);
  return { enabled: true, families, models: {} };
}

export function detectFamily(modelId: string): RouteFamily {
  const id = (modelId || '').toLowerCase();
  if (/^(gpt-|o1\b|o3\b|o4\b|chatgpt)/.test(id) || id.includes('gpt-')) return 'gpt';
  if (/^(claude|anthropic)/.test(id) || /\b(sonnet|opus|haiku|fable)\b/.test(id)) return 'claude';
  if (/^grok/.test(id) || id.includes('grok-')) return 'grok';
  if (/^swe[-_]?/.test(id) || id.includes('swe-') || id === 'adaptive') return 'swe';
  if (/^(composer|muse|cursor)/.test(id)) return 'cursor';
  if (/kimi/.test(id) || /^k[2-9]([.-]|\d)/.test(id)) return 'kimi';
  if (/^(glm|zai)/.test(id) || id.includes('glm-') || id.includes('glm')) return 'glm';
  if (/^gemini/.test(id)) return 'gemini';
  return 'other';
}

function mergeFamily(base: RouteFamilyPref, raw: any): RouteFamilyPref {
  const enabled = raw && typeof raw === 'object' && 'enabled' in raw ? !!raw.enabled : base.enabled;
  const seen = new Set<string>();
  const backends: RouteBackendPref[] = [];
  const src = Array.isArray(raw?.backends) ? raw.backends : [];
  for (const item of src) {
    const id = typeof item === 'string' ? item : item?.id;
    if (!id || typeof id !== 'string') continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const on = typeof item === 'string' ? true : item.enabled !== false;
    backends.push({ id: key, enabled: on });
  }
  for (const b of base.backends) {
    if (seen.has(b.id)) continue;
    backends.push({ ...b });
  }
  return { enabled, backends };
}

export function normalizeRoutePriority(raw: any): RoutePriorityPolicy {
  const defaults = defaultRoutePriority();
  if (!raw || typeof raw !== 'object') return defaults;
  const families = {} as Record<RouteFamily, RouteFamilyPref>;
  for (const f of ROUTE_FAMILIES) {
    families[f] = mergeFamily(defaults.families[f], raw.families?.[f]);
  }
  const models: Record<string, RouteFamilyPref> = {};
  if (raw.models && typeof raw.models === 'object') {
    for (const [id, v] of Object.entries(raw.models)) {
      const key = String(id).toLowerCase();
      const family = detectFamily(key);
      models[key] = mergeFamily(defaults.families[family], v);
    }
  }
  return { enabled: raw.enabled !== false, families, models };
}

export function routePriorityPath(): string {
  return path.join(getAsxConfigDir(), 'route-priority.json');
}

export function loadRoutePriority(file = routePriorityPath()): RoutePriorityPolicy {
  try {
    if (!fs.existsSync(file)) return defaultRoutePriority();
    return normalizeRoutePriority(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return defaultRoutePriority();
  }
}

export function saveRoutePriority(policy: RoutePriorityPolicy, file = routePriorityPath()): RoutePriorityPolicy {
  const normalized = normalizeRoutePriority(policy);
  ensureDirFor(file);
  fs.writeFileSync(file, JSON.stringify(normalized, null, 2));
  try { fs.chmodSync(file, 0o600); } catch {}
  return normalized;
}

export function prefForModel(policy: RoutePriorityPolicy, modelId: string): RouteFamilyPref {
  const id = modelId.toLowerCase();
  const family = detectFamily(id);
  return policy.models[id] || policy.families[family];
}

/** Move `provider` to the front of this model's override (copying family defaults if needed). */
export function preferProvider(policy: RoutePriorityPolicy, modelId: string, provider: string): RoutePriorityPolicy {
  const id = modelId.toLowerCase();
  const prov = provider.toLowerCase();
  const current = prefForModel(policy, id);
  const backends = [
    { id: prov, enabled: true },
    ...current.backends.filter((b) => b.id !== prov).map((b) => ({ ...b })),
  ];
  return {
    ...policy,
    models: {
      ...policy.models,
      [id]: { enabled: true, backends },
    },
  };
}

export function backendRank(pref: RouteFamilyPref, provider: string): number {
  const i = pref.backends.findIndex((b) => b.id === provider);
  if (i < 0) return 1000 + provider.charCodeAt(0);
  if (!pref.backends[i].enabled) return 500 + i;
  return i;
}

export function isBackendEnabled(pref: RouteFamilyPref, provider: string): boolean {
  const hit = pref.backends.find((b) => b.id === provider);
  if (!hit) return true;
  return hit.enabled;
}
