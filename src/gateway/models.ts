import { listAccounts, getActive } from '../storage/account-store.js';
import { readVaultCredential } from '../docker/credentials.js';
import { backendChoices, refreshBackendChoices, canonicalModelProvider, canonicalizeModelId, splitEffortSuffix, slugPresentedModelId, type BackendChoice } from '../proxy/models.js';
import { dlog } from '../utils/log.js';
import type { VirtualModelInfo } from './types.js';
import { isModelEnabled, latestPerFamily } from './model-catalog.js';
import { loadRoutePriority, prefForModel, backendRank, isBackendEnabled, type RoutePriorityPolicy } from './route-priority.js';
import { getGatewayConfig, type GatewayConfig } from './gateway-config.js';
import { anyGlobMatch } from './glob.js';
import { splitThinkingSuffix, type ThinkingOverride } from './model-suffix.js';
import { CLAUDE_MODEL_SLOTS, parseSlotMarker, pickRoleSlots } from '../proxy/claude-slots.js';

const ACRONYMS = new Set(['gpt', 'glm', 'o1', 'o3', 'o4', 'swe', 'tpu', 'api']);

function titleToken(tok: string): string {
  if (/^\d+(\.\d+)*$/.test(tok)) return tok;
  const lower = tok.toLowerCase();
  if (ACRONYMS.has(lower)) return tok.toUpperCase();
  return tok.charAt(0).toUpperCase() + tok.slice(1);
}

function mergeNumericTokens(tokens: string[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    if (/^\d+(\.\d+)*$/.test(t) && out.length && /^\d+(\.\d+)*$/.test(out[out.length - 1])) {
      out[out.length - 1] = `${out[out.length - 1]}.${t}`;
    } else {
      out.push(t);
    }
  }
  return out;
}

/** Short human name: `glm-5.3` → `GLM5.3`, `gpt-5.6-sol` → `GPT 5.6 Sol`. */
export function humanModelName(modelId: string, displayName?: string): string {
  const given = displayName?.trim();
  if (given && given !== modelId && canonicalizeModelId(given) !== canonicalizeModelId(modelId)) {
    return given.replace(/\s+/g, ' ');
  }
  let id = canonicalizeModelId(modelId);
  let bracket = '';
  const bm = id.match(/^(.*)\[([^\]]+)\]$/);
  if (bm) {
    id = bm[1];
    bracket = bm[2];
  }
  const glm = id.match(/^glm-(\d+(?:\.\d+)?)(?:-(.*))?$/i);
  if (glm) {
    const rest = [glm[2] ? mergeNumericTokens(glm[2].split(/[-_]+/).filter(Boolean)).map(titleToken).join(' ') : '', bracket ? bracket.toUpperCase() : '']
      .filter(Boolean)
      .join(' ');
    return `GLM${glm[1]}${rest ? ` ${rest}` : ''}`;
  }
  const tokens = mergeNumericTokens(id.split(/[-_]+/).filter(Boolean)).map(titleToken);
  if (bracket) tokens.push(bracket.toUpperCase());
  return tokens.join(' ');
}

export function presentedModelLabel(accountName: string, modelId: string, displayName?: string): string {
  return `${accountName} ${humanModelName(modelId, displayName)}`;
}

export function comparePresentedLabel(a: string, b: string): number {
  return a.localeCompare(b, 'en-US', { numeric: true, sensitivity: 'base' });
}

export function sortVirtualModelsByLabel(models: VirtualModelInfo[]): VirtualModelInfo[] {
  return [...models].sort((a, b) => comparePresentedLabel(a.id, b.id) || a.realModel.localeCompare(b.realModel, 'en-US'));
}

export function getProviderChoices(provider: string): BackendChoice[] {
  const choices = backendChoices(provider);
  return choices.map((c) => ({
    ...c,
    name: c.name && c.name !== c.id ? c.name : humanModelName(c.model || c.id, c.name),
  }));
}

export function visibleVirtualModels(
  models: VirtualModelInfo[],
  policy: RoutePriorityPolicy = loadRoutePriority(),
): VirtualModelInfo[] {
  const latest = latestPerFamily(models.map((m) => m.realModel));
  return models.filter((m) => isModelEnabled(policy, m.realModel, undefined, latest));
}

/** Virtual model ids to inject into a harness picker. Union of every stored account; named account first. */
export function virtualModelIdsForLaunch(accountName?: string): string[] {
  const all = visibleVirtualModels(buildVirtualModels());
  if (!accountName) return all.map((m) => m.id);
  const mine = all.filter((m) => m.accountName === accountName);
  const rest = all.filter((m) => m.accountName !== accountName);
  return [...mine, ...rest].map((m) => m.id);
}

export function defaultHarnessProfile(): string {
  const accounts = listAccounts();
  return accounts.find((a) => a.name === 'personal.codex')?.name
    || accounts[0]?.name
    || '';
}

export function buildVirtualModelsFrom(
  accounts: Array<{ name: string; provider: string }>,
  choicesFor: (provider: string) => Array<Pick<BackendChoice, 'id'> & Partial<BackendChoice>> = getProviderChoices,
): VirtualModelInfo[] {
  const models: VirtualModelInfo[] = [];
  const used = new Set<string>();
  for (const acct of accounts) {
    // Pi (and any other frontend-only account) has no inference upstream.
    if (acct.provider.toLowerCase() === 'pi') continue;
    const choices = choicesFor(acct.provider);
    for (const c of choices) {
      const realModel = c.id;
      const pretty = humanModelName(realModel, c.name);
      let id = presentedModelLabel(acct.name, realModel, pretty);
      if (used.has(id)) id = `${acct.name} ${pretty} (${realModel})`;
      used.add(id);
      models.push({
        id,
        accountName: acct.name,
        provider: acct.provider,
        realModel,
        displayName: id,
        ...(c.effort ? { effort: c.effort } : {}),
        ...(c.efforts ? { efforts: c.efforts } : {}),
        ...(c.contextWindow ? { contextWindow: c.contextWindow } : {}),
      });
    }
  }
  return models;
}

export function buildVirtualModels(): VirtualModelInfo[] {
  return buildVirtualModelsFrom(listAccounts());
}

/**
 * Refresh live backend model lists for every stored account's provider, then
 * build virtual models. Failures leave cache/defaults in place.
 */
// Remote model lists change rarely, but harnesses hit /v1/models on every
// launch (Claude Code discovery, each Codex subagent). A synchronous refresh per
// call cost up to one provider timeout (8s) every time; refresh at most every
// 10 minutes per account and serve the cache meanwhile (stale-while-revalidate).
const MODEL_REFRESH_TTL_MS = 10 * 60_000;
const FIRST_REFRESH_BUDGET_MS = 3_000;
const refreshedAt = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();

/** Test hook: forget refresh timestamps. */
export function resetModelRefreshState(): void {
  refreshedAt.clear();
  inflight.clear();
}

export async function refreshAndBuildVirtualModels(
  accounts: Array<{ name: string; provider: string; vaultUser?: string }> = listAccounts(),
  opts: {
    getCredential?: (provider: string, name: string, vaultUser?: string) => Promise<string | null>;
    fetchImpl?: typeof fetch;
    /** Refresh now regardless of the TTL (dashboard ?refresh=1, explicit callers). */
    force?: boolean;
  } = {},
): Promise<VirtualModelInfo[]> {
  // Explicit fetch/credential injection (tests, CLI) keeps the old synchronous path.
  if (opts.force || opts.fetchImpl || opts.getCredential) {
    await refreshAccounts(accounts, opts);
    for (const a of accounts) refreshedAt.set(a.name, Date.now());
    return buildVirtualModelsFrom(accounts);
  }
  const now = Date.now();
  const waitFor: Promise<void>[] = [];
  for (const a of accounts) {
    const neverLoaded = !refreshedAt.has(a.name);
    let job = inflight.get(a.name);
    if (!job && (neverLoaded || now - refreshedAt.get(a.name)! > MODEL_REFRESH_TTL_MS)) {
      // Timestamp on completion, so a concurrent first-load caller waits too.
      job = refreshAccounts([a], opts).finally(() => { refreshedAt.set(a.name, Date.now()); inflight.delete(a.name); });
      inflight.set(a.name, job);
    }
    // First load: a short budget so the picker isn't empty; afterwards the
    // cached list is served and the refresh finishes in the background.
    if (job && neverLoaded) waitFor.push(job);
  }
  if (waitFor.length) {
    await Promise.race([Promise.all(waitFor), new Promise((r) => setTimeout(r, FIRST_REFRESH_BUDGET_MS).unref?.())]);
  }
  return buildVirtualModelsFrom(accounts);
}

async function refreshAccounts(
  accounts: Array<{ name: string; provider: string; vaultUser?: string }>,
  opts: {
    getCredential?: (provider: string, name: string, vaultUser?: string) => Promise<string | null>;
    fetchImpl?: typeof fetch;
  },
): Promise<void> {
  const jobs = accounts.map(async (acct) => {
    const p = canonicalModelProvider(acct.provider);
    try {
      const cred = opts.getCredential
        ? await opts.getCredential(acct.provider, acct.name, acct.vaultUser)
        : acct.vaultUser
          ? await readVaultCredential(acct.vaultUser, acct.provider).catch(() => null)
          : null;
      await refreshBackendChoices(p, {
        credential: cred || undefined,
        fetchImpl: opts.fetchImpl,
      });
    } catch (e: any) {
      dlog(`[asx-gateway] model refresh ${p}/${acct.name}: ${e?.message || e}`);
    }
  });
  await Promise.all(jobs);
}

export interface ParsedModelRoute {
  accountName?: string;
  realModel: string;
  /** CLIProxyAPI `model(high)` / `model(8192)` suffix; wins over the body. */
  thinking?: ThinkingOverride;
  /** False when neither the catalog nor an account syntax identified the model. */
  resolved?: boolean;
  /** The request named its account (virtual id, account syntax, profile header). */
  pinned?: boolean;
  /** Every catalog entry serving a bare / aliased model, in route-priority order. */
  candidates?: VirtualModelInfo[];
  /** The id names a model gateway.json excludes — rejected even when profile-pinned. */
  excluded?: boolean;
}

/** Cursor brackets or a trailing effort token on a presented / real id. */
export function splitModelDecoration(id: string): { base: string; decoration: string } {
  const br = (id || '').match(/^(.*)(\[[^\]]+\])$/);
  if (br) return { base: br[1], decoration: br[2] };
  const split = splitEffortSuffix(id || '');
  if (split.effort) return { base: split.model, decoration: `-${split.effort}` };
  return { base: id || '', decoration: '' };
}

function withDecoration(realModel: string, decoration: string): string {
  if (!decoration) return realModel;
  if (realModel.endsWith(decoration)) return realModel;
  return `${realModel}${decoration}`;
}

/** Account-level and global `excludedModels` globs from gateway.json. */
export function isExcludedModel(accountName: string, realModel: string, cfg: GatewayConfig = getGatewayConfig()): boolean {
  const ex = cfg.excludedModels;
  if (!ex) return false;
  return anyGlobMatch(ex['*'], realModel) || anyGlobMatch(ex[accountName], realModel);
}

export function withoutExcluded(models: VirtualModelInfo[], cfg: GatewayConfig = getGatewayConfig()): VirtualModelInfo[] {
  if (!Object.keys(cfg.excludedModels || {}).length) return models;
  return models.filter((m) => !isExcludedModel(m.accountName, m.realModel, cfg));
}

function aliasTargets(cfg: GatewayConfig, name: string): string[] | undefined {
  const aliases = cfg.aliases || {};
  const hit = aliases[name] ?? Object.entries(aliases).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  if (hit == null) return undefined;
  return Array.isArray(hit) ? hit : [hit];
}

function rankByPriority(requestedModel: string, hits: VirtualModelInfo[]): VirtualModelInfo[] {
  const policy = loadRoutePriority();
  if (!policy.enabled || hits.length < 2) return hits;
  const pref = prefForModel(policy, requestedModel);
  if (!pref.enabled) return hits;
  const ranked = [...hits].sort((a, b) => backendRank(pref, a.provider) - backendRank(pref, b.provider));
  return [...ranked.filter((m) => isBackendEnabled(pref, m.provider)), ...ranked.filter((m) => !isBackendEnabled(pref, m.provider))];
}

function catalogByReal(catalog: VirtualModelInfo[], id: string, base: string): VirtualModelInfo[] {
  return catalog.filter((m) => (
    m.realModel === id
    || m.realModel === base
    || canonicalizeModelId(m.realModel) === canonicalizeModelId(id)
    || canonicalizeModelId(m.realModel) === canonicalizeModelId(base)
  ));
}

function knownAccountNames(catalog: VirtualModelInfo[]): Set<string> {
  const names = new Set(catalog.map((m) => m.accountName));
  try { for (const a of listAccounts()) names.add(a.name); } catch {}
  return names;
}

/** The harness session a request belongs to (see session-account.ts). */
export interface RouteSession {
  /** Account the main conversation is on; a subagent's bare models and slots prefer it. */
  account?: string;
  subagent?: boolean;
}

/** A Claude slot on the session's account (`pickRoleSlots` over its enabled models). */
function sessionSlotModel(slot: string, account: string, catalog: VirtualModelInfo[], cfg: GatewayConfig): string | undefined {
  const ids = visibleVirtualModels(withoutExcluded(catalog.filter((m) => m.accountName === account), cfg)).map((m) => m.id);
  return ids.length ? pickRoleSlots(ids)[CLAUDE_MODEL_SLOTS.indexOf(slot)] : undefined;
}

export function parseModelRoute(
  requestedModel: string,
  headerProfile?: string,
  catalog: VirtualModelInfo[] = buildVirtualModels(),
  cfg: GatewayConfig = getGatewayConfig(),
  session?: RouteSession,
): ParsedModelRoute {
  // Slot marker: a subagent's alias follows the session's account; everything
  // else (main-session slot picks, background calls) keeps the launch-time pick.
  const slot = parseSlotMarker(requestedModel);
  if (slot) {
    requestedModel = (session?.subagent && session.account && sessionSlotModel(slot.slot, session.account, catalog, cfg))
      || slot.fallback;
  }
  if (!requestedModel) {
    return { accountName: headerProfile, realModel: 'default', resolved: true, pinned: !!headerProfile };
  }
  const full = withoutExcluded(catalog, cfg);
  if (full.length !== catalog.length) {
    const hit = catalog.find((m) => m.id === requestedModel || m.displayName === requestedModel
      || m.id === splitThinkingSuffix(requestedModel).model);
    if (hit && !full.includes(hit)) return { realModel: hit.realModel, resolved: false, pinned: false, excluded: true };
  }
  catalog = full;

  // Claude Code gateway discovery wraps non-claude ids; unwrap before routing.
  if (requestedModel.startsWith('claude-asx-')) {
    requestedModel = requestedModel.slice('claude-asx-'.length);
  }

  // `model(high)` — unless the full string is itself a presented id
  // (`pae Gemini 3.6 Flash (High)` is a real catalog label).
  let thinking: ThinkingOverride | undefined;
  if (!catalog.some((m) => m.id === requestedModel || m.displayName === requestedModel)) {
    const split = splitThinkingSuffix(requestedModel);
    if (split.thinking) {
      requestedModel = split.model;
      thinking = split.thinking;
    }
  }
  const route = parseModelRouteInner(requestedModel, headerProfile, catalog, cfg, session?.subagent ? session.account : undefined);
  return thinking ? { ...route, thinking } : route;
}

function parseModelRouteInner(
  requestedModel: string,
  headerProfile: string | undefined,
  catalog: VirtualModelInfo[],
  cfg: GatewayConfig,
  sessionAccount: string | undefined,
): ParsedModelRoute {
  const deco = splitModelDecoration(requestedModel);
  const presented = catalog.find((m) => m.id === requestedModel || m.displayName === requestedModel)
    || (deco.decoration
      ? catalog.find((m) => m.id === deco.base || m.displayName === deco.base)
      : undefined);
  if (presented) {
    return { accountName: presented.accountName, realModel: withDecoration(presented.realModel, deco.decoration), resolved: true, pinned: true };
  }

  // Devin CLI lowercases and turns spaces into hyphens before matching.
  const requestedSlug = slugPresentedModelId(requestedModel);
  const baseSlug = slugPresentedModelId(deco.base);
  const slugged = catalog.find((m) => {
    const s = slugPresentedModelId(m.id);
    return s === requestedSlug || s === baseSlug || slugPresentedModelId(m.displayName) === requestedSlug;
  });
  if (slugged) {
    return { accountName: slugged.accountName, realModel: withDecoration(slugged.realModel, deco.decoration), resolved: true, pinned: true };
  }

  // A bare model id that several accounts offer routes by the user's route
  // priority (native provider first, disabled backends last) instead of raw
  // account order — the catalog order previously sent e.g. `glm-5.3` to the
  // first listed account even when it was a devin alias.
  // The session's current account wins over the launch-time profile header.
  const own = (pool: VirtualModelInfo[]) => (sessionAccount && pool.find((m) => m.accountName === sessionAccount))
    || (headerProfile ? pool.find((m) => m.accountName === headerProfile) : undefined);
  const byReal = catalogByReal(catalog, requestedModel, deco.base);
  if (byReal.length) {
    const mine = own(byReal);
    if (mine) return { accountName: mine.accountName, realModel: withDecoration(mine.realModel, deco.decoration), resolved: true, pinned: true };
    if (!headerProfile) {
      const ranked = rankByPriority(requestedModel, byReal);
      const hit = ranked[0];
      return {
        accountName: hit.accountName,
        realModel: withDecoration(hit.realModel, deco.decoration),
        resolved: true,
        pinned: false,
        candidates: ranked,
      };
    }
  }

  // gateway.json aliases: one name → one or more real ids, pooled in order.
  const targets = aliasTargets(cfg, deco.base) ?? aliasTargets(cfg, requestedModel);
  if (targets) {
    const pool: VirtualModelInfo[] = [];
    for (const t of targets) {
      for (const m of rankByPriority(t, catalogByReal(catalog, t, splitModelDecoration(t).base))) {
        if (!pool.includes(m)) pool.push(m);
      }
    }
    const mine = own(pool);
    const hit = mine ?? pool[0];
    if (hit) {
      return {
        accountName: hit.accountName,
        realModel: withDecoration(hit.realModel, deco.decoration),
        resolved: true,
        pinned: !!mine,
        ...(mine ? {} : { candidates: pool }),
      };
    }
  }

  // Legacy composite syntax: account--model
  if (requestedModel.includes('--')) {
    const parts = requestedModel.split('--');
    const accountName = parts[0];
    const realModel = parts.slice(1).join('--');
    return { accountName, realModel, resolved: true, pinned: true };
  }

  // Check for account:model syntax
  if (requestedModel.includes(':') && !requestedModel.startsWith('http')) {
    const parts = requestedModel.split(':');
    const accountName = parts[0];
    const realModel = parts.slice(1).join(':');
    return { accountName, realModel, resolved: true, pinned: true };
  }

  const accounts = knownAccountNames(catalog);

  // CLIProxyAPI prefix syntax: account/model — only when the prefix is a real
  // account, so `models/gemini-…` or `xai/grok-…` stay model names.
  const slash = requestedModel.indexOf('/');
  if (slash > 0 && accounts.has(requestedModel.slice(0, slash))) {
    const accountName = requestedModel.slice(0, slash);
    const rest = requestedModel.slice(slash + 1);
    const restDeco = splitModelDecoration(rest);
    const own = catalogByReal(catalog.filter((m) => m.accountName === accountName), rest, restDeco.base)[0]
      || catalog.find((m) => m.accountName === accountName && (m.id === `${accountName} ${rest}` || humanModelName(m.realModel) === restDeco.base));
    return {
      accountName,
      realModel: own ? withDecoration(own.realModel, restDeco.decoration) : rest,
      resolved: true,
      pinned: true,
    };
  }

  // `$profile $name` even when the catalog is empty (tests / stale caches).
  const space = requestedModel.indexOf(' ');
  if (space > 0) {
    const accountName = requestedModel.slice(0, space);
    const pretty = requestedModel.slice(space + 1);
    const prettyDeco = splitModelDecoration(pretty);
    const fromPretty = catalog.find((m) => m.accountName === accountName && (
      humanModelName(m.realModel) === pretty || humanModelName(m.realModel) === prettyDeco.base
    ));
    if (fromPretty) {
      return {
        accountName: fromPretty.accountName,
        realModel: withDecoration(fromPretty.realModel, prettyDeco.decoration),
        resolved: true,
        pinned: true,
      };
    }
    if (headerProfile === accountName || !headerProfile) {
      // Last resort: keep the profile, leave pretty text as model (resolveChoice will map).
      return { accountName, realModel: pretty, resolved: accounts.has(accountName), pinned: true };
    }
  }

  // Unknown model: the caller decides (header-pinned harnesses pass through to
  // their account; anonymous requests get model_not_found).
  return {
    accountName: headerProfile,
    realModel: requestedModel,
    resolved: false,
    pinned: !!headerProfile,
  };
}
