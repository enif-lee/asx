// Selectable backend models. Each choice is one entry in the agent's model picker;
// the agent sends the chosen `id` back, and the backend adapter maps it to the real
// upstream (model + reasoning effort).
//
// Resolution order (first hit wins):
//   1. env  ASX_<PROV>_MODELS="id:effort,id:effort"
//   2. file <asx config dir>/models.json
//   3. remote API (Grok CLI / Z.AI), cached after refreshBackendChoices()
//   4. built-in defaults
//
// Call refreshBackendChoices(provider, { credential }) once per proxy/exec session so
// GET /v1/models and resolveChoice see the live list. Without a refresh, remote is empty
// and defaults apply.

import fs from 'node:fs';
import path from 'node:path';
import { getAsxConfigDir, getGrokVersion } from '../utils/platform.js';
import { dlog } from '../utils/log.js';

export interface BackendChoice {
  id: string;        // shown to the agent / picker — unique base model, not an effort variant
  model: string;     // real upstream model id
  effort?: string;   // default effort when the request does not send one
}

/** Reasoning-effort tokens that used to be exploded into picker rows. Longest first. */
export const KNOWN_EFFORTS = ['xhigh', 'ultra', 'medium', 'high', 'low', 'max'] as const;

/** Split a legacy `model-effort` picker id. `glm-4.5-air` is not an effort variant. */
export function splitEffortSuffix(id: string): { model: string; effort?: string } {
  const lower = id.toLowerCase();
  for (const e of KNOWN_EFFORTS) {
    if (lower.endsWith(`-${e}`)) {
      return { model: id.slice(0, -(e.length + 1)), effort: e };
    }
  }
  return { model: id };
}

function isEffortAlias(c: BackendChoice): boolean {
  if (!c.effort) return false;
  return c.id === `${c.model}-${c.effort}` || c.id === `${c.model}_${c.effort}`;
}

/** One picker row per upstream model. Effort stays on the request, not the id. */
export function uniquePickerChoices(list: BackendChoice[]): BackendChoice[] {
  const seen = new Set<string>();
  const out: BackendChoice[] = [];
  for (const c of list) {
    if (seen.has(c.model)) continue;
    seen.add(c.model);
    if (isEffortAlias(c)) {
      out.push({ id: c.model, model: c.model });
    } else {
      out.push({ id: c.id, model: c.model, effort: c.effort });
    }
  }
  return out;
}

// In-process remote cache. Keyed by provider. TTL is soft — refreshBackendChoices always
// re-fetches when credential is provided; resolve/backendChoices only read the cache.
const remoteCache = new Map<string, BackendChoice[]>();

function defaults(provider: string): BackendChoice[] {
  const p = provider.toLowerCase();
  if (p === 'codex') {
    // Unique base models. Effort is a request field (Codex reasoning.effort, Grok
    // reasoning_effort, Claude output_config.effort), not a picker row.
    return [
      { id: 'gpt-5.6-sol', model: 'gpt-5.6-sol' },
      { id: 'gpt-5.6-terra', model: 'gpt-5.6-terra' },
      { id: 'gpt-5.6-luna', model: 'gpt-5.6-luna' },
      { id: 'gpt-5.5', model: 'gpt-5.5' },
    ];
  }
  if (p.includes('claude')) {
    return ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001'].map((m) => ({ id: m, model: m }));
  }
  if (p === 'grok' || p === 'xai') {
    // Fallback when the CLI models API is unreachable. Live accounts typically get a
    // richer list from https://cli-chat-proxy.grok.com/v1/models (see fetchGrokModels).
    return ['grok-build'].map((m) => ({ id: m, model: m }));
  }
  if (p === 'zai') {
    // Per z.ai docs: glm-5.2 (coding default), glm-5.2[1m] (1M context), glm-4.5-air (fast).
    // effort maps to GLM thinking: any effort -> thinking enabled (see zai backend). glm-4.5-air
    // stays non-thinking. Override with ASX_ZAI_MODELS / models.json.
    return [
      { id: 'glm-5.2', model: 'glm-5.2', effort: 'high' },
      { id: 'glm-5.2[1m]', model: 'glm-5.2[1m]', effort: 'high' },
      { id: 'glm-4.5-air', model: 'glm-4.5-air' },
    ];
  }
  if (p === 'agy' || p === 'gemini') {
    return [
      { id: 'gemini-2.5-pro', model: 'gemini-2.5-pro' },
      { id: 'gemini-2.5-flash', model: 'gemini-2.5-flash' },
      { id: 'gemini-2.0-flash', model: 'gemini-2.0-flash' },
      { id: 'gemini-1.5-pro', model: 'gemini-1.5-pro' },
    ];
  }
  return [{ id: 'asx-proxy', model: 'asx-proxy' }];
}

// "model" or "model:effort" -> a choice. Picker id is the base model; effort is a default.
function parseSpec(spec: string): BackendChoice {
  const [model, effort] = spec.split(':');
  return { id: model, model, effort: effort || undefined };
}

// A config entry may be a "model[:effort]" string or an object { id?, model, effort? }.
function normalizeEntry(e: any): BackendChoice | null {
  if (typeof e === 'string' && e.trim()) return parseSpec(e.trim());
  if (e && typeof e === 'object' && e.model) {
    return { id: e.id || e.model, model: e.model, effort: e.effort || undefined };
  }
  return null;
}

// Override via env: ASX_<PROV>_MODELS="model:effort,model:effort".
function fromEnv(provider: string): BackendChoice[] | undefined {
  const raw = process.env[`ASX_${provider.toUpperCase()}_MODELS`];
  if (!raw) return undefined;
  const choices = raw.split(',').map((s) => s.trim()).filter(Boolean).map(parseSpec);
  return choices.length ? choices : undefined;
}

// Override via config file: <asx config dir>/models.json, shaped as
//   { "codex": ["gpt-5.5:high", {"id":"gpt5","model":"gpt-5.5","effort":"low"}], "zai": ["glm-5.2"] }
// Lets users rename/collapse the models shown in each agent's /model picker without env vars.
function loadConfig(): Record<string, any> | null {
  // ASX_MODELS_CONFIG overrides the path (mainly for tests); default is the asx config dir.
  const file = process.env.ASX_MODELS_CONFIG || path.join(getAsxConfigDir(), 'models.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function fromConfigFile(provider: string): BackendChoice[] | undefined {
  const cfg = loadConfig();
  const list = cfg?.[provider.toLowerCase()];
  if (!Array.isArray(list)) return undefined;
  const choices = list.map(normalizeEntry).filter((c): c is BackendChoice => c != null);
  return choices.length ? choices : undefined;
}

function fromCache(provider: string): BackendChoice[] | undefined {
  const c = remoteCache.get(provider.toLowerCase());
  return c && c.length ? c : undefined;
}

/** Sync lookup used by adapters / inject. Prefer calling refreshBackendChoices first. */
export function backendChoices(provider: string): BackendChoice[] {
  const raw = fromEnv(provider) || fromConfigFile(provider) || fromCache(provider) || defaults(provider);
  return uniquePickerChoices(raw);
}

/** Claude-style agent tier aliases (Task/subagent `model: "haiku"` etc.). */
export type AgentTier = 'opus' | 'sonnet' | 'haiku' | 'fable';

/**
 * Detect a Claude (or generic) tier alias in a model id string.
 * Matches bare names (`haiku`), full Claude ids (`claude-haiku-4-5-…`), and
 * wrapped ASX ids (`claude-asx-…haiku…`).
 */
export function detectAgentTier(id?: string): AgentTier | undefined {
  if (!id) return undefined;
  const s = id.toLowerCase();
  // Order matters: check more specific / less ambiguous names first.
  if (/\bhaiku\b/.test(s)) return 'haiku';
  if (/\b(flash|lite)\b/.test(s)) return 'haiku';
  if (/\bfable\b/.test(s)) return 'fable';
  if (/\bsonnet\b/.test(s)) return 'sonnet';
  if (/\b(opus|pro)\b/.test(s)) return 'opus';
  return undefined;
}

/**
 * Pick a backend choice for an agent tier from the available list.
 * Prefers low-effort / fast variants for haiku so subagents stay on models the
 * account can actually call (same family as default when possible).
 */
export function pickTierChoice(list: BackendChoice[], tier: AgentTier): BackendChoice {
  if (!list.length) return { id: 'asx-proxy', model: 'asx-proxy' };
  const find = (pred: (c: BackendChoice) => boolean) => list.find(pred);
  const withEffort = (c: BackendChoice | undefined, effort: string): BackendChoice => {
    const base = c || list[0];
    return { ...base, effort };
  };

  if (tier === 'haiku') {
    // Same family as default (Sol), low effort — do not switch to preview-gated Luna.
    return withEffort(
      find((c) => /sol|gpt-5\.5|default/i.test(c.model + c.id))
        || find((c) => /(?:^|[-_.])(air|mini|fast|flash|haiku)(?:$|[-_.])/i.test(c.id))
        || list[Math.min(2, list.length - 1)],
      'low',
    );
  }
  if (tier === 'sonnet') {
    return withEffort(
      find((c) => /sol|gpt-5\.5/i.test(c.model))
        || find((c) => /terra|sonnet/i.test(c.id))
        || list[Math.min(1, list.length - 1)],
      'medium',
    );
  }
  if (tier === 'fable') {
    return withEffort(find((c) => /sol|opus/i.test(c.model)) || list[0], 'xhigh');
  }
  return withEffort(find((c) => /sol|opus|gpt-5\.5/i.test(c.model)) || list[0], 'high');
}

// Map an agent-requested id back to a concrete choice.
// Order: exact id/model match → Claude tier alias (haiku/sonnet/…) → default (first).
export function resolveChoice(provider: string, id?: string): BackendChoice {
  const list = backendChoices(provider);
  if (!list.length) return { id: 'asx-proxy', model: 'asx-proxy' };
  if (id) {
    const stripped = id.startsWith('claude-asx-') ? id.slice('claude-asx-'.length) : id;
    const exact = list.find((c) => c.id === stripped || c.model === stripped);
    if (exact) return { ...exact };

    const split = splitEffortSuffix(stripped);
    if (split.effort) {
      const base = list.find((c) => c.id === split.model || c.model === split.model);
      if (base) return { ...base, effort: split.effort };
      return { id: split.model, model: split.model, effort: split.effort };
    }

    const tier = detectAgentTier(id) || detectAgentTier(stripped);
    if (tier) {
      const picked = pickTierChoice(list, tier);
      dlog(`[asx-models] ${provider}: alias '${id}' → tier=${tier} → ${picked.id} (${picked.model}${picked.effort ? '/' + picked.effort : ''})`);
      return picked;
    }
    return { id: stripped, model: stripped };
  }
  return { ...list[0] };
}

export type RefreshModelsOpts = {
  /** Raw stored secret (Grok auth.json wrapper / bare JWT, or ZAI API key). */
  credential?: string;
  /** Optional fetch override (tests). */
  fetchImpl?: typeof fetch;
};

/**
 * Populate the remote model cache for a backend provider (when env/file do not pin the list).
 * Safe to call repeatedly; failures leave the previous cache / defaults intact.
 */
export async function refreshBackendChoices(
  provider: string,
  opts: RefreshModelsOpts = {},
): Promise<BackendChoice[]> {
  const p = provider.toLowerCase();
  // Explicit overrides always win — do not hit the network.
  const pinned = fromEnv(p) || fromConfigFile(p);
  if (pinned) {
    const uniq = uniquePickerChoices(pinned);
    remoteCache.set(p, uniq);
    return uniq;
  }

  try {
    const remote = await fetchRemoteChoices(p, opts);
    if (remote?.length) {
      const uniq = uniquePickerChoices(remote);
      remoteCache.set(p, uniq);
      dlog(`[asx-models] ${p}: loaded ${uniq.length} model(s) from API → ${uniq.map((c) => c.id).join(', ')}`);
      return uniq;
    }
  } catch (e: any) {
    dlog(`[asx-models] ${p}: remote fetch failed: ${e?.message || e}`);
  }
  return backendChoices(p);
}

/** Test helper: clear remote cache between cases. */
export function clearRemoteModelCache(): void {
  remoteCache.clear();
}

async function fetchRemoteChoices(
  provider: string,
  opts: RefreshModelsOpts,
): Promise<BackendChoice[] | undefined> {
  if (provider === 'grok' || provider === 'xai') return fetchGrokModels(opts);
  if (provider === 'zai') return fetchZaiModels(opts);
  if (provider === 'agy' || provider === 'gemini') return fetchAgyModels(opts);
  return undefined;
}

// --- Grok CLI cloud ----------------------------------------------------------
// GET https://cli-chat-proxy.grok.com/v1/models
// Auth: Bearer <OIDC access token> + X-XAI-Token-Auth / client version headers
// (same as chat). reasoning_efforts[] is not exploded into picker rows.

function grokTokenFromCred(cred: string | undefined): string | null {
  if (!cred) return null;
  try {
    const d = JSON.parse(cred);
    const e = d[Object.keys(d)[0]];
    const key = e?.key || d.key;
    if (typeof key === 'string' && key) return key;
  } catch { /* bare JWT */ }
  return cred || null;
}

function grokAuthHeaders(token: string): Record<string, string> {
  const version = getGrokVersion();
  return {
    Authorization: `Bearer ${token}`,
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-grok-client-version': version,
    'x-grok-client-identifier': 'grok-shell',
    'User-Agent': `grok-shell/${version} (macos; aarch64)`,
  };
}

/** One BackendChoice per Grok model. Do not explode reasoning_efforts[] into picker rows. */
export function grokModelsToChoices(data: any[]): BackendChoice[] {
  const out: BackendChoice[] = [];
  for (const m of data || []) {
    if (!m) continue;
    const model = typeof m.model === 'string' && m.model ? m.model
      : typeof m.id === 'string' && m.id ? m.id
      : null;
    if (!model) continue;
    const baseId = typeof m.id === 'string' && m.id ? m.id : model;
    out.push({ id: baseId, model });
  }
  return uniquePickerChoices(out);
}

async function fetchGrokModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const token = grokTokenFromCred(opts.credential);
  if (!token) {
    dlog('[asx-models] grok: no credential, skip remote models');
    return undefined;
  }
  const fetchImpl = opts.fetchImpl || fetch;
  const res = await fetchImpl('https://cli-chat-proxy.grok.com/v1/models', {
    headers: grokAuthHeaders(token),
  });
  if (!res.ok) {
    dlog(`[asx-models] grok: /v1/models -> ${res.status}`);
    return undefined;
  }
  const body: any = await res.json().catch(() => null);
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : null;
  if (!list?.length) return undefined;
  const choices = grokModelsToChoices(list);
  return choices.length ? choices : undefined;
}

// --- Z.AI coding API ---------------------------------------------------------
// GET https://api.z.ai/api/coding/paas/v4/models  Authorization: Bearer <key>
//
// The API returns models oldest-first (glm-4.5 … glm-5.2). Claude Code only has
// 4 picker slots and takes the first N choices, so without reordering flagship
// models (5.2 / 5.1) never appear. Rank newest/base first after fetch.

/**
 * Higher score = better / newer. Used so Claude's first 4 slots get flagship GLM
 * models instead of the oldest ids the Z.AI API lists first.
 */
export function rankZaiModelId(id: string): number {
  const s = id.toLowerCase();
  // glm-5.2, glm-5.2[1m], glm-5-turbo, glm-4.5-air, glm-5.2-max, …
  const m = s.match(/^glm-(\d+)(?:\.(\d+))?(?:\[([^\]]+)\])?(?:-(.+))?$/i);
  if (!m) return 0;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2] || '0', 10);
  const bracket = m[3] || '';
  const suffix = (m[4] || '').toLowerCase();
  let score = major * 10_000 + minor * 100;
  // Same version: prefer the plain base model over turbo/air/effort tags.
  if (suffix.includes('turbo')) score -= 5;
  else if (/air|fast|mini|flash/.test(suffix)) score -= 10;
  else if (suffix) score -= 3; // max / other tags
  if (bracket) score -= 1; // e.g. [1m] just under plain base
  return score;
}

/** Newest / flagship first. Stable tie-break by id. */
export function sortZaiChoices(choices: BackendChoice[]): BackendChoice[] {
  return [...choices].sort((a, b) => {
    const d = rankZaiModelId(b.id) - rankZaiModelId(a.id);
    return d !== 0 ? d : a.id.localeCompare(b.id);
  });
}

async function fetchZaiModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const key = opts.credential?.trim();
  if (!key) return undefined;
  const fetchImpl = opts.fetchImpl || fetch;
  const res = await fetchImpl('https://api.z.ai/api/coding/paas/v4/models', {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    dlog(`[asx-models] zai: /models -> ${res.status}`);
    return undefined;
  }
  const body: any = await res.json().catch(() => null);
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : null;
  if (!list?.length) return undefined;
  const out: BackendChoice[] = [];
  for (const m of list) {
    const id = m?.id || m?.model;
    if (typeof id !== 'string' || !id) continue;
    // Keep thinking models as effort-tagged defaults when the name looks like glm-5.x
    if (/^glm-5/i.test(id) && !/air/i.test(id)) {
      out.push({ id, model: id, effort: 'high' });
    } else {
      out.push({ id, model: id });
    }
  }
  if (!out.length) return undefined;
  // Flagship first so Claude's 4 slots (and agent defaults) land on 5.2/5.1/…
  return sortZaiChoices(out);
}

// --- Antigravity (agy) / Google Gemini API -----------------------------------
// GET https://generativelanguage.googleapis.com/v1beta/models?key=<key>
// or Authorization: Bearer <token>
async function fetchAgyModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const cred = opts.credential?.trim();
  if (!cred) return undefined;

  let url = 'https://generativelanguage.googleapis.com/v1beta/models';
  const headers: Record<string, string> = {};

  try {
    const json = JSON.parse(cred);
    if (json.access_token) {
      headers.Authorization = `Bearer ${json.access_token}`;
    } else if (json.key) {
      url += `?key=${encodeURIComponent(json.key)}`;
    } else {
      url += `?key=${encodeURIComponent(cred)}`;
    }
  } catch {
    url += `?key=${encodeURIComponent(cred)}`;
  }

  const fetchImpl = opts.fetchImpl || fetch;
  const res = await fetchImpl(url, { headers });
  if (!res.ok) {
    dlog(`[asx-models] gemini: /models -> ${res.status}`);
    return undefined;
  }
  const body: any = await res.json().catch(() => null);
  const list = Array.isArray(body?.models) ? body.models : null;
  if (!list?.length) return undefined;

  const out: BackendChoice[] = [];
  for (const m of list) {
    let name = m?.name;
    if (typeof name !== 'string' || !name) continue;
    if (name.startsWith('models/')) name = name.slice('models/'.length);
    // Only include generative models
    const methods = m?.supportedGenerationMethods;
    if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
    out.push({ id: name, model: name });
  }
  return out.length ? out : undefined;
}

export { fetchAgyModels, fetchAgyModels as fetchGeminiModels };

