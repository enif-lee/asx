// Launch plan: the gateway-side facts `asx <harness>` injects into a harness
// (models, aliases, backend provider). Local launches build it in-process;
// remote clients fetch it from GET /api/launch-plan.
import { getAccountByName } from '../storage/account-store.js';
import { buildVirtualModels, visibleVirtualModels } from './models.js';

export interface LaunchPlan {
  backendProvider?: string;
  /** Backend account the launch pins (the gateway's default when none was named). */
  profile: string;
  launchModels: Array<{ id: string; model: string; effort?: string; efforts?: readonly string[]; contextWindow?: number }>;
  /** [virtual id, real model] pairs. */
  modelAliases: Array<[string, string]>;
  webSearchModel?: string;
}

/** What a harness launch needs from the gateway's account registry and model catalog. */
export function buildLaunchPlan(backendProfile: string): LaunchPlan {
  const acct = backendProfile ? getAccountByName(backendProfile) : undefined;
  const backendProvider = acct?.provider || (backendProfile.includes('codex') ? 'codex' : undefined);
  const virtuals = visibleVirtualModels(buildVirtualModels());
  const ordered = backendProfile
    ? [...virtuals.filter((m) => m.accountName === backendProfile), ...virtuals.filter((m) => m.accountName !== backendProfile)]
    : virtuals;
  // Keep effort/context-window metadata so injected harness configs (codex
  // models.json, grok config.toml, pi models.json) get per-model values
  // instead of flat fallbacks.
  const launchModels = ordered.map((m) => ({
    id: m.id,
    model: m.realModel,
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.efforts ? { efforts: m.efforts } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
  }));
  return {
    profile: backendProfile,
    backendProvider,
    launchModels,
    modelAliases: virtuals.map((m) => [m.id, m.realModel] as [string, string]),
    // Grok's web_search sub-requests need a backend that executes search
    // server-side; only grok accounts do, so pin the aux slot to one if present.
    webSearchModel: virtuals.find((m) => m.provider === 'grok')?.id,
  };
}

