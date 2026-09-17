import { listAccounts, getActive } from '../storage/account-store.js';
import { readVaultCredential } from '../docker/credentials.js';
import { backendChoices, refreshBackendChoices, canonicalModelProvider, canonicalizeModelId, splitEffortSuffix, slugPresentedModelId, type BackendChoice } from '../proxy/models.js';
import { dlog } from '../utils/log.js';
import type { VirtualModelInfo } from './types.js';
import { isModelEnabled } from './model-catalog.js';
import { loadRoutePriority, prefForModel, backendRank, isBackendEnabled, type RoutePriorityPolicy } from './route-priority.js';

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
  return models.filter((m) => isModelEnabled(policy, m.realModel));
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
export async function refreshAndBuildVirtualModels(
  accounts: Array<{ name: string; provider: string; vaultUser?: string }> = listAccounts(),
  opts: {
    getCredential?: (provider: string, name: string, vaultUser?: string) => Promise<string | null>;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<VirtualModelInfo[]> {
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
  return buildVirtualModelsFrom(accounts);
}

export interface ParsedModelRoute {
  accountName?: string;
  realModel: string;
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

export function parseModelRoute(
  requestedModel: string,
  headerProfile?: string,
  catalog: VirtualModelInfo[] = buildVirtualModels(),
): ParsedModelRoute {
  if (!requestedModel) {
    return { accountName: headerProfile, realModel: 'default' };
  }

  // Claude Code gateway discovery wraps non-claude ids; unwrap before routing.
  if (requestedModel.startsWith('claude-asx-')) {
    requestedModel = requestedModel.slice('claude-asx-'.length);
  }

  const deco = splitModelDecoration(requestedModel);
  const presented = catalog.find((m) => m.id === requestedModel || m.displayName === requestedModel)
    || (deco.decoration
      ? catalog.find((m) => m.id === deco.base || m.displayName === deco.base)
      : undefined);
  if (presented) {
    return { accountName: presented.accountName, realModel: withDecoration(presented.realModel, deco.decoration) };
  }

  // Devin CLI lowercases and turns spaces into hyphens before matching.
  const requestedSlug = slugPresentedModelId(requestedModel);
  const baseSlug = slugPresentedModelId(deco.base);
  const slugged = catalog.find((m) => {
    const s = slugPresentedModelId(m.id);
    return s === requestedSlug || s === baseSlug || slugPresentedModelId(m.displayName) === requestedSlug;
  });
  if (slugged) {
    return { accountName: slugged.accountName, realModel: withDecoration(slugged.realModel, deco.decoration) };
  }

  const byReal = catalog.filter((m) => (
    m.realModel === requestedModel
    || m.realModel === deco.base
    || canonicalizeModelId(m.realModel) === canonicalizeModelId(requestedModel)
    || canonicalizeModelId(m.realModel) === canonicalizeModelId(deco.base)
  ));
  let realHit: VirtualModelInfo | undefined;
  if (headerProfile) {
    realHit = byReal.find((m) => m.accountName === headerProfile);
  } else {
    realHit = byReal[0];
    // A bare model id that several accounts offer routes by the user's route
    // priority (native provider first, disabled backends last) instead of raw
    // account order — the catalog order previously sent e.g. `glm-5.3` to the
    // first listed account even when it was a devin alias.
    const policy = loadRoutePriority();
    if (policy.enabled && byReal.length > 1) {
      const pref = prefForModel(policy, requestedModel);
      if (pref.enabled) {
        const ranked = [...byReal].sort(
          (a, b) => backendRank(pref, a.provider) - backendRank(pref, b.provider),
        );
        realHit = ranked.find((m) => isBackendEnabled(pref, m.provider)) ?? ranked[0];
      }
    }
  }
  if (realHit) {
    return { accountName: realHit.accountName, realModel: withDecoration(realHit.realModel, deco.decoration) };
  }

  // Legacy composite syntax: account--model
  if (requestedModel.includes('--')) {
    const parts = requestedModel.split('--');
    const accountName = parts[0];
    const realModel = parts.slice(1).join('--');
    return { accountName, realModel };
  }

  // Check for account:model syntax
  if (requestedModel.includes(':') && !requestedModel.startsWith('http')) {
    const parts = requestedModel.split(':');
    const accountName = parts[0];
    const realModel = parts.slice(1).join(':');
    return { accountName, realModel };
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
      };
    }
    if (headerProfile === accountName || !headerProfile) {
      // Last resort: keep the profile, leave pretty text as model (resolveChoice will map).
      return { accountName, realModel: pretty };
    }
  }

  // Fallback to header or default
  return {
    accountName: headerProfile,
    realModel: requestedModel,
  };
}
