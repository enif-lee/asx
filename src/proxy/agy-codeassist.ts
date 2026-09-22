// Antigravity (agy) OAuth backend — the Code Assist v1internal API.
//
// agy OAuth credentials (vault `.gemini/antigravity-cli/antigravity-oauth-token`)
// do NOT talk to the public Gemini API (generativelanguage.googleapis.com) —
// they hit the Code Assist internal surface instead:
//
//   POST https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse
//   Authorization: Bearer <access_token>
//   User-Agent: antigravity/<ver> <platform>     (requests 403 without it)
//
//   {project, model, userAgent, requestId, request: {<GenerateContentRequest>}}
//
// Every SSE chunk arrives wrapped: data: {"response": {<GenerateContentResponse>}, "traceId": ...}
// Model catalog: POST /v1internal:fetchAvailableModels {project} → {models: {id: meta}}
// Quota:         POST /v1internal:retrieveUserQuota   {project} → {buckets: [...]}
// Project id:    POST /v1internal:loadCodeAssist {metadata:{ideType:"ANTIGRAVITY",...}}
//                → cloudaicompanionProject (consumer tier reports "aicode-consumers";
//                "default-cli-project" also works for consumer accounts).
import { randomUUID } from 'node:crypto';
import { providerFetch } from './http-transport.js';
import { dlog } from '../utils/log.js';

export const AGY_CODEASSIST_BASE = 'https://daily-cloudcode-pa.googleapis.com';
export const AGY_USER_AGENT = 'antigravity/1.104.0 linux/arm64';
export const AGY_DEFAULT_PROJECT = 'default-cli-project';

export interface AgyOAuth {
  accessToken: string;
  refreshToken?: string;
  expiry?: string;
  project?: string;
}

/** Extract the OAuth token set from a stored agy credential, or null for API keys. */
export function agyOAuthFromCred(cred: string | undefined): AgyOAuth | null {
  if (!cred) return null;
  try {
    const j = JSON.parse(cred);
    const t = j?.token && typeof j.token === 'object' ? j.token : j;
    const accessToken = t?.access_token || t?.accessToken;
    if (typeof accessToken !== 'string' || !accessToken) return null;
    const refreshToken = t?.refresh_token || t?.refreshToken;
    const expiry = t?.expiry || t?.expires_at || t?.expiresAt;
    const project = j?.project || t?.project;
    return {
      accessToken,
      ...(typeof refreshToken === 'string' && refreshToken ? { refreshToken } : {}),
      ...(typeof expiry === 'string' || typeof expiry === 'number' ? { expiry: String(expiry) } : {}),
      ...(typeof project === 'string' && project ? { project } : {}),
    };
  } catch {
    return null;
  }
}

export function agyCodeAssistHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': AGY_USER_AGENT,
  };
}

// loadCodeAssist is async but BackendAdapter.buildRequest is sync, so the project
// id is cached per access token: any async caller (model catalog, quota, refresh)
// warms the cache and buildRequest picks it up. First-call fallback is the
// consumer default, which daily-cloudcode-pa accepts for free-tier accounts.
const projectByToken = new Map<string, string>();

export function agyProjectForCred(cred: string | undefined): string {
  const oauth = agyOAuthFromCred(cred);
  if (!oauth) return AGY_DEFAULT_PROJECT;
  return oauth.project || projectByToken.get(oauth.accessToken) || AGY_DEFAULT_PROJECT;
}

export async function resolveAgyProject(
  token: string,
  fetchImpl: typeof fetch = providerFetch,
): Promise<string> {
  const cached = projectByToken.get(token);
  if (cached) return cached;
  try {
    const res = await fetchImpl(`${AGY_CODEASSIST_BASE}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: agyCodeAssistHeaders(token),
      body: JSON.stringify({
        metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' },
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      const j: any = await res.json().catch(() => null);
      const project = typeof j?.cloudaicompanionProject === 'string' && j.cloudaicompanionProject
        ? j.cloudaicompanionProject
        : AGY_DEFAULT_PROJECT;
      projectByToken.set(token, project);
      return project;
    }
    dlog(`[agy-codeassist] loadCodeAssist -> ${res.status}`);
  } catch (e: any) {
    dlog(`[agy-codeassist] loadCodeAssist failed: ${e?.message || e}`);
  }
  return AGY_DEFAULT_PROJECT;
}

/** Wrap a GenerateContentRequest in the v1internal inference envelope. */
export function wrapCodeAssistRequest(model: string, requestBody: any, project: string): any {
  return {
    project,
    model,
    userAgent: 'antigravity',
    requestId: `agent-${randomUUID()}`,
    request: requestBody,
  };
}

/** POST /v1internal:fetchAvailableModels → the raw {id: meta} map, or null. */
export async function fetchCodeAssistModels(
  token: string,
  project: string,
  fetchImpl: typeof fetch = providerFetch,
): Promise<Record<string, any> | null> {
  try {
    const res = await fetchImpl(`${AGY_CODEASSIST_BASE}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      headers: agyCodeAssistHeaders(token),
      body: JSON.stringify({ project }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      dlog(`[agy-codeassist] fetchAvailableModels -> ${res.status}`);
      return null;
    }
    const j: any = await res.json().catch(() => null);
    return j?.models && typeof j.models === 'object' ? j.models : null;
  } catch (e: any) {
    dlog(`[agy-codeassist] fetchAvailableModels failed: ${e?.message || e}`);
    return null;
  }
}

// --- thoughtSignature preservation -------------------------------------------
// gemini-3+ returns a 400 when a replayed `functionCall` part in the current
// turn lacks `thoughtSignature`. Foreign-family agents (Responses function_call,
// Messages tool_use) cannot carry a Gemini signature field, so the gateway keeps
// a call-id → signature stash: parseStreamChunk records what upstream minted,
// buildRequest restores it when the echoed call comes back unsigned. Calls with
// no known signature get Google's documented bypass sentinel instead of a 400.
export const AGY_SIG_PREFIX = 'agy1.';
export const AGY_SIG_BYPASS = 'skip_thought_signature_validator';

const sigByCallId = new Map<string, string>();
const sigByCallKey = new Map<string, string>();
const SIG_CACHE_CAP = 5000;

export function recordAgyCallSignature(id: string | undefined, sig: string | undefined, nameArgsKey?: string): void {
  if (!sig) return;
  if (id) {
    if (sigByCallId.size >= SIG_CACHE_CAP) sigByCallId.delete(sigByCallId.keys().next().value!);
    sigByCallId.set(id, sig);
  }
  if (nameArgsKey) {
    if (sigByCallKey.size >= SIG_CACHE_CAP) sigByCallKey.delete(sigByCallKey.keys().next().value!);
    // Do not overwrite an existing callKey signature: preserve the historical turn's signature
    // so prefix cache stays stable across subsequent turns!
    if (!sigByCallKey.has(nameArgsKey)) {
      sigByCallKey.set(nameArgsKey, sig);
    }
  }
}

export function agySignatureForCall(id: string | undefined, nameArgsKey?: string): string | undefined {
  // Prefer the specific name:args key when available: a repeated or generic
  // id (e.g. bare tool name "exec_command") will have been overwritten by
  // later turns, whereas nameArgsKey is unique to the exact invocation!
  if (nameArgsKey && sigByCallKey.has(nameArgsKey)) return sigByCallKey.get(nameArgsKey);
  if (id && sigByCallId.has(id)) return sigByCallId.get(id);
  return undefined;
}

/** Tag a signature minted by the agy upstream so it survives foreign carriers. */
export function tagAgySignature(sig: string): string {
  return sig.startsWith(AGY_SIG_PREFIX) ? sig : AGY_SIG_PREFIX + sig;
}

/**
 * Resolve a COMMON-carried signature back to a raw Gemini thoughtSignature.
 * Tagged signatures are accepted on any path (the tag proves provenance); raw
 * signatures only when the source is the same family (`keepSigs`).
 */
export function resolveAgySignature(sig: string | undefined, keepSigs: boolean): string | undefined {
  if (!sig) return undefined;
  if (sig.startsWith(AGY_SIG_PREFIX)) return sig.slice(AGY_SIG_PREFIX.length);
  return keepSigs ? sig : undefined;
}

export interface AgyQuotaBucket {
  modelId: string;
  tokenType?: string;
  remainingFraction?: number;
  remainingAmount?: number;
  resetTime?: string;
}

/** POST /v1internal:retrieveUserQuota → quota buckets, or null. */
export async function retrieveAgyUserQuota(
  token: string,
  project: string,
  fetchImpl: typeof fetch = providerFetch,
): Promise<AgyQuotaBucket[] | null> {
  try {
    const res = await fetchImpl(`${AGY_CODEASSIST_BASE}/v1internal:retrieveUserQuota`, {
      method: 'POST',
      headers: agyCodeAssistHeaders(token),
      body: JSON.stringify({ project }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      dlog(`[agy-codeassist] retrieveUserQuota -> ${res.status}`);
      return null;
    }
    const j: any = await res.json().catch(() => null);
    return Array.isArray(j?.buckets) ? j.buckets : null;
  } catch (e: any) {
    dlog(`[agy-codeassist] retrieveUserQuota failed: ${e?.message || e}`);
    return null;
  }
}

export interface AgyQuotaSummaryBucket {
  bucketId?: string;
  displayName?: string;
  description?: string;
  window?: string;
  remainingFraction?: number;
  remainingAmount?: number;
  resetTime?: string;
}

export interface AgyQuotaSummaryGroup {
  displayName?: string;
  description?: string;
  buckets?: AgyQuotaSummaryBucket[];
}

export interface AgyQuotaSummaryResponse {
  groups?: AgyQuotaSummaryGroup[];
  buckets?: AgyQuotaSummaryBucket[];
  description?: string;
}

/** POST /v1internal:retrieveUserQuotaSummary → quota summary with group/window breakdown, or null. */
export async function retrieveAgyUserQuotaSummary(
  token: string,
  project: string,
  fetchImpl: typeof fetch = providerFetch,
): Promise<AgyQuotaSummaryResponse | null> {
  try {
    const res = await fetchImpl(`${AGY_CODEASSIST_BASE}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: agyCodeAssistHeaders(token),
      body: JSON.stringify({ project }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      dlog(`[agy-codeassist] retrieveUserQuotaSummary -> ${res.status}`);
      return null;
    }
    const j: any = await res.json().catch(() => null);
    return j && typeof j === "object" ? j : null;
  } catch (e: any) {
    dlog(`[agy-codeassist] retrieveUserQuotaSummary failed: ${e?.message || e}`);
    return null;
  }
}
