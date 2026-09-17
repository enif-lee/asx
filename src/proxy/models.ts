// Selectable backend models. Each choice is one entry in the agent's model picker;
// the agent sends the chosen `id` back, and the backend adapter maps it to the real
// upstream (model + reasoning effort).
//
// Resolution order (first hit wins):
//   1. env  ASX_<PROV>_MODELS="id:effort,id:effort"
//   2. file <asx config dir>/models.json
//   3. in-memory remote cache
//   4. disk cache (<asx config dir>/model-cache.json, override ASX_MODEL_CACHE)
//   5. remote API (claude / codex / grok / zai), persisted after refreshBackendChoices()
//   6. built-in defaults
//
// Call refreshBackendChoices(provider, { credential }) so GET /v1/models and
// resolveChoice see the live list. A failed fetch keeps the previous cache or defaults.

import fs from 'node:fs';
import path from 'node:path';
import { getAsxConfigDir, getGrokVersion } from '../utils/platform.js';
import { devinApiKeyFromCred, devinServerUrlFromCred, fetchDevinModels as fetchDevinModelsPublic } from '../providers/devin.js';
import { splitCursorVariant } from './adapters/cursor-proto.js';
import { providerFetch } from './http-transport.js';
import { dlog } from '../utils/log.js';
import { decodeJwtClaims } from '../utils/jwt.js';
import { canonicalizeModelId, KNOWN_EFFORTS, splitEffortSuffix, stripEffortRouting, devinWireModelId, restoreDevinWireModel, normalizeDevinEffort, peelModelEffort, slugPresentedModelId, devinEffortVariants, contextWindowForModelId, KNOWN_MODEL_CONTEXT_WINDOWS } from './model-id.js';
import { agyOAuthFromCred, resolveAgyProject, fetchCodeAssistModels } from './agy-codeassist.js';

export { canonicalizeModelId, KNOWN_EFFORTS, splitEffortSuffix, stripEffortRouting, devinWireModelId, restoreDevinWireModel, normalizeDevinEffort, peelModelEffort, slugPresentedModelId, devinEffortVariants, contextWindowForModelId, KNOWN_MODEL_CONTEXT_WINDOWS };

export interface BackendChoice {
  id: string;        // shown to the agent / picker — unique base model, not an effort variant
  model: string;     // real upstream model id
  effort?: string;   // default effort when the request does not send one
  name?: string;     // optional human label from the provider catalog
  efforts?: readonly string[]; // effort levels the model actually accepts (picker gating)
  contextWindow?: number;      // catalog-provided token window when known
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
    const raw = c.model || c.id;
    const base = stripEffortRouting(raw);
    if (seen.has(base)) continue;
    seen.add(base);
    if (isEffortAlias(c) || base !== raw) {
      // Keep a more-specific upstream id (Devin `grok-4-6-high`). Effort-alias
      // rows already store the base in `model` — do not promote `id` there.
      const candidates = isEffortAlias(c) ? [c.model] : [c.model, raw, c.id];
      const upstream = candidates.find((x) => x && x !== base && stripEffortRouting(x) === base)
        || c.model || base;
      out.push({
        id: base,
        model: upstream,
        ...(c.name ? { name: c.name } : {}),
        ...(c.efforts ? { efforts: c.efforts } : {}),
        ...(c.contextWindow ? { contextWindow: c.contextWindow } : {}),
      });
    } else {
      out.push({
        id: c.id,
        model: c.model,
        ...(c.effort ? { effort: c.effort } : {}),
        ...(c.name ? { name: c.name } : {}),
        ...(c.efforts ? { efforts: c.efforts } : {}),
        ...(c.contextWindow ? { contextWindow: c.contextWindow } : {}),
      });
    }
  }
  return out;
}

// In-process remote cache. Keyed by canonical provider. refreshBackendChoices always
// re-fetches when not pinned; resolve/backendChoices read memory then disk.
const remoteCache = new Map<string, BackendChoice[]>();

export function canonicalModelProvider(provider: string): string {
  const p = provider.toLowerCase();
  if (p === 'glm') return 'zai';
  if (p === 'xai') return 'grok';
  if (p === 'claude-code') return 'claude';
  if (p === 'openai') return 'codex';
  return p;
}

export function modelCacheFilePath(): string {
  return process.env.ASX_MODEL_CACHE || path.join(getAsxConfigDir(), 'model-cache.json');
}

interface DiskModelCache {
  [provider: string]: { fetchedAt: number; choices: BackendChoice[] };
}

function readDiskCacheFile(): DiskModelCache {
  try {
    const raw = JSON.parse(fs.readFileSync(modelCacheFilePath(), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeDiskProvider(provider: string, choices: BackendChoice[]): void {
  try {
    const file = modelCacheFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const all = readDiskCacheFile();
    all[provider] = { fetchedAt: Date.now(), choices };
    fs.writeFileSync(file, JSON.stringify(all, null, 2), { mode: 0o600 });
  } catch (e: any) {
    dlog(`[asx-models] disk cache write failed: ${e?.message || e}`);
  }
}

function fromDisk(provider: string): BackendChoice[] | undefined {
  const entry = readDiskCacheFile()[provider];
  const choices = entry?.choices;
  return Array.isArray(choices) && choices.length ? choices : undefined;
}

function defaults(provider: string): BackendChoice[] {
  const p = canonicalModelProvider(provider);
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
  if (p === 'devin') {
    // Devin's account model catalog is fetched from its Connect-RPC endpoint.
    return [
      { id: 'swe-2-high', model: 'swe-2-high', efforts: devinEffortVariants('swe-2') },
      { id: 'swe-1.7-lightning', model: 'swe-1.7-lightning', efforts: devinEffortVariants('swe-1-7-lightning') },
      { id: 'claude-sonnet-5-medium', model: 'claude-sonnet-5-medium', efforts: devinEffortVariants('claude-sonnet-5') },
      { id: 'gpt-5-6-sol-medium', model: 'gpt-5-6-sol-medium', efforts: devinEffortVariants('gpt-5-6-sol') },
    ];
  }
  if (p === 'cursor') {
    // Static fallback (base ids; effort/thinking ride RequestedModel params, not
    // the id). Live accounts get the real list from AiService/AvailableModels.
    return [
      { id: 'composer-2.5', model: 'composer-2.5' },
      { id: 'claude-opus-4-8', model: 'claude-opus-4-8' },
      { id: 'claude-sonnet-4-6', model: 'claude-sonnet-4-6' },
      { id: 'gpt-5-mini', model: 'gpt-5-mini' },
    ];
  }
  // Pi is a frontend-only container of other providers' keys — no upstream.
  if (p === 'pi') return [];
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
  const p = canonicalModelProvider(provider);
  const mem = remoteCache.get(p);
  if (mem && mem.length) return mem;
  const disk = fromDisk(p);
  if (disk?.length) {
    remoteCache.set(p, disk);
    return disk;
  }
  return undefined;
}

/** Sync lookup used by adapters / inject. Prefer calling refreshBackendChoices first. */
export function backendChoices(provider: string): BackendChoice[] {
  const p = canonicalModelProvider(provider);
  const raw = fromEnv(p) || fromConfigFile(p) || fromCache(p) || defaults(p);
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
    // Bracket overrides (`base[effort=high]`, cursor syntax) match their base
    // choice and copy `effort`. Only `k=v` brackets peel — bare tags like
    // zai's `glm-5.2[1m]` stay literal model ids.
    const peeled = peelModelEffort(stripped);
    const lookup = peeled.base;
    const exact = list.find((c) => c.id === stripped || c.model === stripped)
      || (lookup !== stripped ? list.find((c) => c.id === lookup || c.model === lookup) : undefined);
    if (exact) return { ...exact, ...(peeled.effort ? { effort: peeled.effort } : {}) };

    const split = splitEffortSuffix(lookup);
    if (split.effort) {
      const base = list.find((c) => c.id === split.model || c.model === split.model);
      if (base) return { ...base, effort: split.effort };
      return { id: split.model, model: split.model, effort: split.effort };
    }

    const tier = detectAgentTier(id) || detectAgentTier(stripped) || detectAgentTier(lookup);
    if (tier) {
      const picked = pickTierChoice(list, tier);
      dlog(`[asx-models] ${provider}: alias '${id}' → tier=${tier} → ${picked.id} (${picked.model}${picked.effort ? '/' + picked.effort : ''})`);
      return peeled.effort ? { ...picked, effort: peeled.effort } : picked;
    }
    return { id: lookup, model: lookup, ...(peeled.effort ? { effort: peeled.effort } : {}) };
  }
  return { ...list[0] };
}

export type RefreshModelsOpts = {
  /** Raw stored secret (Grok auth.json wrapper / bare JWT, or ZAI API key). */
  credential?: string;
  /** Optional fetch override (tests). */
  fetchImpl?: typeof fetch;
  /** Optional Devin team-settings reader (tests isolate the host cache). */
  readTeamSettings?: () => any | null;
};

/**
 * Populate the remote model cache for a backend provider (when env/file do not pin the list).
 * Safe to call repeatedly; failures leave the previous cache / defaults intact.
 */
export async function refreshBackendChoices(
  provider: string,
  opts: RefreshModelsOpts = {},
): Promise<BackendChoice[]> {
  const p = canonicalModelProvider(provider);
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
      writeDiskProvider(p, uniq);
      dlog(`[asx-models] ${p}: loaded ${uniq.length} model(s) from API → ${uniq.map((c) => c.id).join(', ')}`);
      return uniq;
    }
  } catch (e: any) {
    dlog(`[asx-models] ${p}: remote fetch failed: ${e?.message || e}`);
  }
  return backendChoices(p);
}

/** Test helper: clear in-memory remote cache between cases. Disk file is left in place. */
export function clearRemoteModelCache(): void {
  remoteCache.clear();
}

async function fetchRemoteChoices(
  provider: string,
  opts: RefreshModelsOpts,
): Promise<BackendChoice[] | undefined> {
  const p = canonicalModelProvider(provider);
  if (p === 'grok') return fetchGrokModels(opts);
  if (p === 'zai') return fetchZaiModels(opts);
  if (p === 'claude') return fetchClaudeModels(opts);
  if (p === 'codex') return fetchCodexModels(opts);
  if (p === 'agy' || p === 'gemini') return fetchAgyModels(opts);
  if (p === 'cursor') return fetchCursorModels(opts);
  if (p === 'devin') return fetchDevinModels(opts);
  return undefined;
}

function withFetchTimeout(init: RequestInit = {}, ms = 8_000): RequestInit {
  const signal = init.signal ?? AbortSignal.timeout(ms);
  return { ...init, signal };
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

function grokDisplayName(m: any, model: string, baseId: string): string | undefined {
  for (const key of ['display_name', 'displayName', 'name']) {
    const v = m?.[key];
    if (typeof v === 'string' && v.trim() && v !== model && v !== baseId) return v.trim();
  }
  return undefined;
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
    const name = grokDisplayName(m, model, baseId);
    out.push(name ? { id: baseId, model, name } : { id: baseId, model });
  }
  return uniquePickerChoices(out);
}

function grokIsOidcToken(token: string): boolean {
  return token.startsWith('ey');
}

async function fetchGrokModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const token = grokTokenFromCred(opts.credential);
  if (!token) {
    dlog('[asx-models] grok: no credential, skip remote models');
    return undefined;
  }
  const fetchImpl = opts.fetchImpl || providerFetch;
  const oidc = grokIsOidcToken(token);
  const url = oidc
    ? 'https://cli-chat-proxy.grok.com/v1/models'
    : 'https://api.x.ai/v1/models';
  const headers = oidc
    ? grokAuthHeaders(token)
    : { Authorization: `Bearer ${token}` };
  const res = await fetchImpl(url, withFetchTimeout({ headers }));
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

// --- Devin CLI ---------------------------------------------------------------
// POST Connect-RPC /exa.api_server_pb.ApiServerService/GetCliModelConfigs
// This endpoint returns account-enabled model configs. Devin CLI additionally
// merges internal team settings; those IDs are not available through a stable
// public HTTP endpoint, so API configs are authoritative where present.

async function fetchDevinModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const cred = opts.credential;
  const apiKey = devinApiKeyFromCred(cred);
  if (!apiKey) {
    dlog('[asx-models] devin: no credential, skip remote models');
    return undefined;
  }
  try {
    const models = await fetchDevinModelsPublic(
      apiKey,
      devinServerUrlFromCred(cred),
      opts.fetchImpl || fetch,
      opts.readTeamSettings ?? (opts.fetchImpl ? () => null : undefined),
    );
    const choices = models.map((m) => {
      const efforts = devinEffortVariants(m.id);
      return {
        id: m.id,
        model: m.id,
        ...(m.label && m.label !== m.id ? { name: m.label } : {}),
        ...(efforts ? { efforts } : {}),
      };
    });
    return choices.length ? choices : undefined;
  } catch (e: any) {
    dlog(`[asx-models] devin: remote fetch failed: ${e?.message || e}`);
    return undefined;
  }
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
  const fetchImpl = opts.fetchImpl || providerFetch;
  const res = await fetchImpl('https://api.z.ai/api/coding/paas/v4/models', withFetchTimeout({
    headers: { Authorization: `Bearer ${key}` },
  }));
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

// --- Claude / Anthropic ------------------------------------------------------
// GET https://api.anthropic.com/v1/models
// Auth: Bearer <Claude Code OAuth access token> + anthropic-version / oauth beta.

function claudeTokenFromCred(cred: string | undefined): string | null {
  if (!cred) return null;
  try {
    const parsed = JSON.parse(cred);
    if (parsed?.type === 'claude-code-oauth-token' && typeof parsed.token === 'string') {
      return parsed.token.trim() || null;
    }
    const tok = parsed?.claudeAiOauth?.accessToken || parsed?.accessToken;
    return typeof tok === 'string' && tok ? tok : null;
  } catch {
    return cred.trim() || null;
  }
}

/** One BackendChoice per Anthropic model id. */
export function claudeModelsToChoices(data: any): BackendChoice[] {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  const out: BackendChoice[] = [];
  for (const m of list) {
    const id = typeof m?.id === 'string' && m.id ? m.id
      : typeof m?.model === 'string' && m.model ? m.model
      : null;
    if (!id) continue;
    out.push({ id, model: id });
  }
  return uniquePickerChoices(out);
}

async function fetchClaudeModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const token = claudeTokenFromCred(opts.credential);
  if (!token) {
    dlog('[asx-models] claude: no credential, skip remote models');
    return undefined;
  }
  const fetchImpl = opts.fetchImpl || providerFetch;
  const res = await fetchImpl('https://api.anthropic.com/v1/models', withFetchTimeout({
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20',
    },
  }));
  if (!res.ok) {
    dlog(`[asx-models] claude: /v1/models -> ${res.status}`);
    return undefined;
  }
  const body: any = await res.json().catch(() => null);
  const choices = claudeModelsToChoices(body);
  return choices.length ? choices : undefined;
}

// --- Codex / ChatGPT ---------------------------------------------------------
// GET https://chatgpt.com/backend-api/codex/models
// Auth: Bearer <codex access_token> + optional ChatGPT-Account-Id.

function codexAuthFromCred(cred: string | undefined): { token: string; account?: string } | null {
  if (!cred) return null;
  try {
    const d = JSON.parse(cred);
    const t = d.tokens || d;
    const token = t.access_token || t.id_token;
    if (typeof token !== 'string' || !token) return null;
    let account = t.account_id || d.account_id;
    if (typeof account !== 'string' || !account) {
      // Fall back to the JWT claim — mirrors adapters/codex.ts codexAuthFromCred.
      const claims = decodeJwtClaims(t.id_token);
      account = claims?.['https://api.openai.com/auth']?.chatgpt_account_id;
    }
    return { token, account: typeof account === 'string' && account ? account : undefined };
  } catch {
    return cred.trim() ? { token: cred.trim() } : null;
  }
}

/** One BackendChoice per Codex/ChatGPT model id. Effort is not exploded. */
export function codexModelsToChoices(data: any): BackendChoice[] {
  let list: any[] = [];
  if (Array.isArray(data?.data)) list = data.data;
  else if (Array.isArray(data?.models)) list = data.models;
  else if (Array.isArray(data)) list = data;
  else if (data?.models && typeof data.models === 'object' && !Array.isArray(data.models)) {
    list = Object.entries(data.models).map(([id, v]) => (
      v && typeof v === 'object' ? { id, ...(v as object) } : { id }
    ));
  }
  const out: BackendChoice[] = [];
  for (const m of list) {
    if (typeof m === 'string' && m) {
      out.push({ id: m, model: m });
      continue;
    }
    const id = typeof m?.slug === 'string' && m.slug ? m.slug
      : typeof m?.id === 'string' && m.id ? m.id
      : typeof m?.model === 'string' && m.model ? m.model
      : null;
    if (!id) continue;
    const cw = typeof m?.context_window === 'number' && m.context_window > 0 ? m.context_window : undefined;
    out.push(cw ? { id, model: id, contextWindow: cw } : { id, model: id });
  }
  return uniquePickerChoices(out);
}

async function fetchCodexModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const auth = codexAuthFromCred(opts.credential);
  if (!auth) {
    dlog('[asx-models] codex: no credential, skip remote models');
    return undefined;
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
    Accept: 'application/json',
    'OpenAI-Beta': 'responses=experimental',
    originator: 'codex_cli_rs',
    'User-Agent': 'codex-cli',
  };
  if (auth.account) headers['ChatGPT-Account-Id'] = auth.account;
  const fetchImpl = opts.fetchImpl || providerFetch;
  const res = await fetchImpl('https://chatgpt.com/backend-api/codex/models', withFetchTimeout({ headers }));
  if (!res.ok) {
    dlog(`[asx-models] codex: /codex/models -> ${res.status}`);
    return undefined;
  }
  const body: any = await res.json().catch(() => null);
  const choices = codexModelsToChoices(body);
  return choices.length ? choices : undefined;
}

// --- Antigravity (agy) / Google Gemini API -----------------------------------
// OAuth creds → POST daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels
//   {project} → {models: {<id>: {displayName, maxTokens, quotaInfo, isInternal, recommended}}}
// API keys   → GET generativelanguage.googleapis.com/v1beta/models?key=<key>
async function fetchAgyModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const cred = opts.credential?.trim();
  if (!cred) return undefined;

  const fetchImpl = opts.fetchImpl || providerFetch;
  const oauth = agyOAuthFromCred(cred);
  if (oauth) {
    const project = await resolveAgyProject(oauth.accessToken, fetchImpl);
    const models = await fetchCodeAssistModels(oauth.accessToken, project, fetchImpl);
    if (!models) return undefined;
    const out: BackendChoice[] = [];
    for (const [id, m] of Object.entries<any>(models)) {
      if (!m || m.isInternal === true) continue;
      // chat_* = internal chat variants, tab_* = editor autocomplete — neither is
      // a selectable inference model.
      if (/^(chat_|tab_)/.test(id)) continue;
      out.push({
        id,
        model: id,
        ...(typeof m.displayName === 'string' && m.displayName && m.displayName !== id ? { name: m.displayName } : {}),
        ...(typeof m.maxTokens === 'number' && m.maxTokens > 0 ? { contextWindow: m.maxTokens } : {}),
      });
    }
    if (!out.length) return undefined;
    // Recommended first — pickers (Claude's 4 slots) take the head of the list.
    // uniquePickerChoices collapses `-low`/`-high` variants onto one row per base
    // keeping the first seen, so rank stronger variants first within a tier.
    const variantRank = (id: string) =>
      /-high$/i.test(id) ? 0
      : /-medium$/i.test(id) ? 1
      : /-tiered$/i.test(id) ? 2
      : /-low$/i.test(id) ? 3
      : /-extra-low$/i.test(id) ? 4
      : /-lite$/i.test(id) ? 5
      : 6;
    out.sort((a, b) => {
      const rec = Number(!!models[b.id]?.recommended) - Number(!!models[a.id]?.recommended);
      if (rec) return rec;
      const r = variantRank(a.id) - variantRank(b.id);
      return r !== 0 ? r : a.id.localeCompare(b.id);
    });
    return out;
  }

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

  const res = await fetchImpl(url, withFetchTimeout({ headers }));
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

// --- Cursor (Connect-RPC) ----------------------------------------------------
// POST https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels
// Auth: Bearer <WorkOS JWT>. The CLI sends proto {use_model_parameters, do_not_use_markdown};
// the response carries per-model parameter definitions + variant strings, parsed exactly.

/** Variant/legacy slug -> base model (refreshed by fetchCursorModels). */
const cursorVariantToBase = new Map<string, string>();

/** Base model for a known legacy slug (`base-high`) or variant string (`base[k=v]`). */
export function cursorBaseForVariant(slug: string): string | undefined {
  return cursorVariantToBase.get(slug);
}

function rememberCursorVariants(metas: Array<{ name: string; variants: string[]; legacySlugs: string[] }>): void {
  cursorVariantToBase.clear();
  for (const m of metas) {
    for (const v of [...m.variants, ...m.legacySlugs]) {
      if (v && v !== m.name) cursorVariantToBase.set(v, m.name);
    }
  }
}

/** Collect model-id-looking strings from arbitrary JSON. */
export function cursorModelsToChoices(data: any): BackendChoice[] {
  const found = new Map<string, string>();
  const visit = (v: any) => {
    if (typeof v === 'string') {
      const s = v.trim();
      if (/^(composer|gpt|claude|o1|o3|gemini|grok|deepseek|qwen)[\w.+[\]-]*$/i.test(s) && s.length >= 3 && s.length <= 80) {
        found.set(s.toLowerCase(), s);
      }
      return;
    }
    if (Array.isArray(v)) { for (const x of v) visit(x); return; }
    if (v && typeof v === 'object') {
      // Prefer explicit id/model/name fields, then walk everything.
      for (const k of ['id', 'model', 'name', 'slug', 'modelName']) {
        const cand = (v as any)[k];
        if (typeof cand === 'string') visit(cand);
      }
      for (const x of Object.values(v)) visit(x);
    }
  };
  visit(data);
  // Collapse legacy variant slugs to base ids (effort rides the request), but
  // remember which effort tokens each base's variants used — pickers gate on it.
  const bases = new Map<string, string>();
  const effortsByBase = new Map<string, Set<string>>();
  for (const s of found.values()) {
    const split = splitCursorVariant(s.replace(/\[.*\]$/, ''));
    const key = split.base.toLowerCase();
    if (!bases.has(key)) bases.set(key, split.base);
    if (split.effort) {
      const norm = normalizeDevinEffort(split.effort) || split.effort;
      let set = effortsByBase.get(key);
      if (!set) effortsByBase.set(key, (set = new Set()));
      set.add(norm);
    }
  }
  return [...bases.values()].map((m) => {
    const efforts = effortsByBase.get(m.toLowerCase());
    return efforts?.size ? { id: m, model: m, efforts: [...efforts] } : { id: m, model: m };
  });
}

async function fetchCursorModels(opts: RefreshModelsOpts): Promise<BackendChoice[] | undefined> {
  const { cursorTokenFromCred } = await import('../providers/cursor.js');
  const token = cursorTokenFromCred(opts.credential);
  if (!token) {
    dlog('[asx-models] cursor: no credential, skip remote models');
    return undefined;
  }
  const fetchImpl = opts.fetchImpl || providerFetch;
  // Exact proto path first (same request the CLI sends).
  try {
    const { buildAvailableModelsRequest, parseAvailableModels } = await import('./adapters/cursor-proto.js');
    const res = await fetchImpl('https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels', withFetchTimeout({
      method: 'POST',
      headers: {
        'Content-Type': 'application/proto',
        'Connect-Protocol-Version': '1',
        'User-Agent': 'connect-es/1.6.1',
        Authorization: `Bearer ${token}`,
      },
      body: buildAvailableModelsRequest() as any,
    }));
    if (res.ok) {
      const metas = parseAvailableModels(new Uint8Array(await res.arrayBuffer()));
      if (metas.length) {
        rememberCursorVariants(metas);
        // One picker row per base model; effort rides the request, not the id.
        // The variant slugs also tell us which efforts the base accepts — pickers
        // gate their level list on it and resolveCursorModel snaps to it.
        const choices = metas
          .filter((m) => m.supportsAgent)
          .map((m) => {
            const efforts = new Set<string>();
            for (const v of [...m.variants, ...m.legacySlugs]) {
              const e = v.match(/\[([^\]]+)\]$/)
                ? v.slice(v.indexOf('[') + 1, -1).split(',').map((p) => p.split('=')).find(([k]) => k.trim() === 'effort')?.[1]?.trim()
                : splitCursorVariant(v).effort;
              if (e) efforts.add(normalizeDevinEffort(e) || e);
            }
            return efforts.size ? { id: m.name, model: m.name, efforts: [...efforts] } : { id: m.name, model: m.name };
          });
        if (choices.length) return choices;
      }
    } else {
      dlog(`[asx-models] cursor: /AvailableModels proto -> ${res.status}`);
    }
  } catch (e: any) {
    dlog(`[asx-models] cursor: /AvailableModels proto error: ${e?.message}`);
  }
  // Fallback: Connect-JSON harvest (tolerant to shape changes).
  let res: Response;
  try {
    res = await fetchImpl('https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels', withFetchTimeout({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        Authorization: `Bearer ${token}`,
      },
      body: '{}',
    }));
  } catch (e: any) {
    dlog(`[asx-models] cursor: /AvailableModels network error: ${e?.message}`);
    return undefined;
  }
  if (!res.ok) {
    dlog(`[asx-models] cursor: /AvailableModels -> ${res.status}`);
    return undefined;
  }
  const body: any = await res.json().catch(() => null);
  const choices = cursorModelsToChoices(body);
  return choices.length ? choices : undefined;
}

export { fetchCursorModels };

