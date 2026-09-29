import http from 'node:http';
import { randomUUID } from 'node:crypto';

import { pickAgent, pickBackend } from '../proxy/adapters/index.js';
import {
  estimateAnthropicInputTokens,
  fetchUpstreamWithRetry,
  forEachUpstreamEvent,
  toolAccumulator,
} from '../proxy/server.js';
import { wireFamilyForPath, wireFamilyForProvider, sameWireFamily, providerServesFamily, secondarySurfaceAccepts } from '../proxy/wire-family.js';
import { rewritePassthrough, pipeUpstreamResponse, createSseToJsonArray } from '../proxy/passthrough.js';
import { agyOAuthFromCred } from '../proxy/agy-codeassist.js';
import { CODEX_URL, codexAuthFromCred } from '../proxy/adapters/codex.js';
import { prewarmProviderOrigins } from '../proxy/http-transport.js';
import { isContextOverflowMessage, type CommonUsage, type StreamCtx } from '../proxy/types.js';
import { mergeUsage, newUsageAcc } from '../proxy/usage-events.js';
import { defaultTokenManager } from './token-manager.js';
import { claudeAccountCooledUntil } from './claude-ratelimit.js';
import { noteUpstreamResult } from './cooldown.js';
import { bindAffinity, orderCandidates, sessionAffinityKey } from './account-selector.js';
import { isSubagentRequest, noteSessionAccount, sessionAccount } from './session-account.js';
import { parseSlotMarker } from '../proxy/claude-slots.js';
import { finishVaultRegistration, removeAccountByName, renameAccountByName, resolveLoginTarget, storeAccountCredential } from './account-admin.js';
import { ensureVaultUser } from '../docker/users.js';
import { registerLoginSocket } from './login-socket.js';
import { buildLaunchPlan } from './launch-plan.js';
import { contextHeaders, ENDPOINT_HEADER, KEY_ID_HEADER, normalizeEndpoint, requestContext, SESSION_ID_HEADER, type RequestContext } from './request-context.js';
import { handleAdminApi } from './admin-api.js';
import { QuotaFetchError } from './quota-cache.js';
import { exposureError, gatewaySettings, getGatewayConfig, inboundKeys, isExposed, isLoopbackHost, saveGatewaySettings } from './gateway-config.js';
import { authErrorBody, checkInboundAuth, derivedKeyId, INTERNAL_HEADER, INTERNAL_TOKEN, isAuthExemptPath, isCrossOrigin, isInternalRequest, isManagementPath, requiredScope, scopeAllows } from './inbound-auth.js';
import { SessionTokens } from './session-tokens.js';

const FAIL_FAST_HEADER = 'x-asx-fail-fast';
import { findModelForLookup, formatModelsList, geminiModelObject, selectModelsFormat } from './models-format.js';
import { applyThinkingOverride } from './model-suffix.js';
import { applyPayloadRules } from '../proxy/payload-rules.js';
import {
  buildSummaryRequest,
  compactionResponse,
  compactionStreamFrames,
  expandCompactionCapsules,
  extractSummaryText,
  hasCompactionTrigger,
  sealCapsule,
} from '../proxy/compaction.js';
import { sseHeaders } from '../proxy/adapters/util.js';
import { AGY_API_BASE, agyAuthHeaders } from '../proxy/adapters/agy.js';
import { grokToken } from '../proxy/adapters/grok.js';
import { CLAUDE_NO_FORCED_TOOL_CHOICE, isForcedToolChoiceUnsupported } from '../proxy/adapters/claude.js';
import { resolveChoice } from '../proxy/models.js';
import { isImageOnlyModel, realtimeSecretAccount, tryHandleMedia } from './media.js';
import { attachWebsocketHandlers, websocketStats } from './responses-ws.js';
import { splitRoutePrefix } from './paths.js';
export { normalizeInferencePath } from './paths.js';
import { defaultStatsManager, type GatewayStatsManager } from './stats.js';
import { buildVirtualModels, defaultHarnessProfile, parseModelRoute, type ParsedModelRoute, type RouteSession, refreshAndBuildVirtualModels, sortVirtualModelsByLabel, splitModelDecoration, visibleVirtualModels, withoutExcluded } from './models.js';
import { getActive, listAccounts } from '../storage/account-store.js';
import { dlog } from '../utils/log.js';
import { buildUsageRows } from './usage.js';
import { defaultUsageQuotaCache, isCachedUsageRequest, USAGE_CACHE_TTL_MS } from './quota-cache.js';
import { getAdapter, normalizeProvider } from '../providers/index.js';
import { groupModelsByRealId } from './dashboard-models.js';
import { tryServeDashboard } from './dashboard-static.js';
import {
  FAMILY_LABELS,
  loadRoutePriority,
  preferProvider,
  saveRoutePriority,
} from './route-priority.js';
import { devinRequestApiKey, devinRpcMethod, handleDevinRpc, isDevinRpcPath } from './devin-rpc.js';
export { tryServeDashboard } from './dashboard-static.js';

export interface GatewayCredential {
  token: string;
  provider: string;
}

export interface GatewayServerOptions {
  port?: number;
  host?: string;
  defaultProfile?: string;
  getCredential?: (accountName: string) => Promise<GatewayCredential | null>;
  /** Stats backend override (tests). Defaults to the shared sqlite manager. */
  stats?: GatewayStatsManager;
  /** Account list override for provider-scoped surfaces (media, alpha search). */
  listAccounts?: () => Array<{ name: string; provider: string }>;
}

export interface GatewayHandle {
  port: number;
  url: string;
  server: http.Server;
  stop: () => Promise<void>;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

async function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function detectSourceProvider(urlPath: string, req: { headers: http.IncomingHttpHeaders }): string {
  if (urlPath.includes('/messages')) return 'claude';
  if (urlPath.includes('/responses')) return 'codex';
  if (/generatecontent/i.test(urlPath)) return 'gemini'; // :generateContent / :streamGenerateContent
  if (urlPath.includes('/chat/completions') || urlPath.includes('/completions')) {
    const ua = String(req.headers['user-agent'] || '');
    if (/\bcodex\b/i.test(ua)) return 'codex';
    return 'grok';
  }
  return 'codex';
}

// Credential lookup honoring the test-injected getCredential; forceRefresh only
// reaches the real token manager (an injected callback decides its own policy).
function getGatewayCredential(opts: GatewayServerOptions, accountName: string, forceRefresh = false): Promise<GatewayCredential | null> {
  return opts.getCredential
    ? opts.getCredential(accountName)
    : defaultTokenManager.getCredential(accountName, forceRefresh);
}

// Account + credential resolution shared by inference and count_tokens (which needs
// the backend family to decide between upstream passthrough and local estimate).
export async function resolveTarget(
  opts: GatewayServerOptions,
  requestedModel: string,
  headerProfile?: string,
  session?: RouteSession,
): Promise<{ route: ReturnType<typeof parseModelRoute>; targetAccount: string; cred: GatewayCredential | null; unknown: boolean }> {
  const route = parseModelRoute(requestedModel, headerProfile, undefined, undefined, session);
  const stored = listAccounts();
  let targetAccount = route.accountName
    || opts.defaultProfile
    || stored.find((a) => a.name === 'personal.codex')?.name
    || getActive('codex')
    || getActive('claude')
    || stored[0]?.name
    || 'default';
  let cred = await getGatewayCredential(opts, targetAccount);
  // Unified rate-limit cooldown (L2): when the routed claude account is cooled,
  // hand the request to another enabled claude account rather than retrying a
  // credential the API just rejected.
  if (cred && wireFamilyForProvider(cred.provider) === 'messages' && claudeAccountCooledUntil(targetAccount)) {
    const alt = stored.find((a) => a.name !== targetAccount
      && wireFamilyForProvider(a.provider) === 'messages'
      && !claudeAccountCooledUntil(a.name));
    if (alt) {
      const altCred = await getGatewayCredential(opts, alt.name);
      if (altCred) {
        dlog(`[asx-gateway] claude account ${targetAccount} is rate-limit cooled — failing over to ${alt.name}`);
        targetAccount = alt.name;
        cred = altCred;
      }
    }
  }
  return { route, targetAccount, cred, unknown: route.resolved === false };
}

/** Session key + the account its main conversation is on (subagents follow it). */
function routeSession(req: http.IncomingMessage, body: any): { key?: string; session: RouteSession } {
  const key = sessionAffinityKey(req.headers, body);
  return { key, session: { account: key ? sessionAccount(key) : undefined, subagent: isSubagentRequest(req.headers) } };
}

// One usage-text fetch per account at a time (`asx usage` from several shells).
const usageTextInflight = new Map<string, Promise<string>>();
function usageTextOnce(account: string, fn: () => Promise<string>): Promise<string> {
  const running = usageTextInflight.get(account);
  if (running) return running;
  const p = fn().finally(() => usageTextInflight.delete(account));
  usageTextInflight.set(account, p);
  return p;
}

/**
 * Server-side refresh gate for `/api/usage`: dashboard, `asx usage`, menubar
 * and remote CLIs all poll this endpoint, so the *server* owns the refresh
 * clock. A non-forced poll inside the TTL serves stored rows without touching
 * providers, and a refresh already in flight is shared rather than restarted —
 * however many clients ask, each TTL window produces one provider call set.
 */
const usageRefreshGate = { inflight: null as Promise<void> | null, lastDoneAt: 0 };
/** Test seam: reset the gate between tests. */
export function resetUsageRefreshGate(): void {
  usageRefreshGate.inflight = null;
  usageRefreshGate.lastDoneAt = 0;
}
/** Test seam: TTL elapsed (or forced) → the next poll should refresh. */
export function usageRefreshDueForTest(force: boolean, now = Date.now()): boolean {
  return force || now - usageRefreshGate.lastDoneAt >= USAGE_CACHE_TTL_MS;
}
function usageRefreshDue(force: boolean): boolean {
  return usageRefreshDueForTest(force);
}
/**
 * The canonical next-refresh instant (absolute epoch ms): one clock shared by
 * /api/usage and /api/usage/text, so the dashboard, `asx usage` and `asx usage
 * live` all count down to the same moment.
 */
function usageNextRefreshAt(cachedOnly = false): number {
  const nextRefreshIn = Math.max(
    cachedOnly ? 0 : Math.max(0, usageRefreshGate.lastDoneAt + USAGE_CACHE_TTL_MS - Date.now()),
    defaultUsageQuotaCache.nextRefreshIn(),
  );
  return Date.now() + nextRefreshIn;
}
export function runUsageRefresh(refresh: () => Promise<void>): Promise<void> {
  if (usageRefreshGate.inflight) return usageRefreshGate.inflight;
  const p = refresh()
    .then(() => { usageRefreshGate.lastDoneAt = Date.now(); })
    .finally(() => {
      if (usageRefreshGate.inflight === p) usageRefreshGate.inflight = null;
      // On failure lastDoneAt stays untouched: the next non-forced poll may
      // retry — the per-account quota-cache backoff still keeps providers safe.
    });
  usageRefreshGate.inflight = p;
  return p;
}

/**
 * Anonymous request for a model nothing resolves: answer model_not_found instead
 * of silently routing to a default account. Profile-pinned harnesses (and
 * embedders that set defaultProfile) still pass unknown ids through.
 */
function isUnknownTarget(t: { unknown: boolean; route: ParsedModelRoute }, headerProfile: string | undefined, opts: GatewayServerOptions): boolean {
  return t.unknown && (!!t.route.excluded || (!headerProfile && !opts.defaultProfile));
}

type Attempt = { account: string; realModel: string; cred?: GatewayCredential | null };
type CompactResult = { ok: true; body: any } | { ok: false; status: number; errText: string };

/**
 * Accounts to try for one request. Pinned requests get their one account; a bare /
 * aliased model walks every serving account in selector order (CLIProxyAPI:
 * one round covers all credentials, capped by maxRetryAccounts; requestRetry
 * adds whole rounds).
 */
function planAttempts(
  first: { route: ParsedModelRoute; targetAccount: string; cred: GatewayCredential | null },
  requestedModel: string,
  headerProfile: string | undefined,
  headers: http.IncomingHttpHeaders,
  body: any,
): Attempt[] {
  const { route } = first;
  if (route.pinned || headerProfile || (route.candidates?.length ?? 0) < 2) {
    return [{ account: first.targetAccount, realModel: route.realModel, cred: first.cred }];
  }
  const gcfg = getGatewayConfig();
  const affinityKey = gcfg.routing.sessionAffinity.enabled ? sessionAffinityKey(headers, body) : undefined;
  const decoration = route.realModel.startsWith(route.candidates![0].realModel)
    ? route.realModel.slice(route.candidates![0].realModel.length) : '';
  const ordered = orderCandidates(route.candidates!, { cfg: gcfg, key: requestedModel, affinityKey });
  const perRound = ordered.slice(0, gcfg.retry.maxRetryAccounts || ordered.length);
  const attempts: Attempt[] = [];
  for (let r = 0; r < 1 + gcfg.retry.requestRetry; r++) {
    for (const c of perRound) {
      attempts.push({
        account: c.accountName,
        realModel: `${c.realModel}${decoration}`,
        ...(r === 0 && c.accountName === first.targetAccount ? { cred: first.cred } : {}),
      });
    }
  }
  return attempts;
}

/**
 * Upstream failure → the client's own wire error, with a status its harness
 * retries on (429 / 5xx) instead of a 200 whose assistant text says "error".
 * Upstream 401/403 are the gateway's stored credential failing — never the
 * harness's key — so they surface as 502 (a 401 makes Claude Code ask for /login).
 */
export function upstreamErrorResponse(family: string | undefined, upstreamStatus: number, message: string): { status: number; body: unknown } {
  if ((upstreamStatus === 400 || upstreamStatus === 413) && isContextOverflowMessage(message)) {
    // Say it the way the harness recognizes, so it compacts and continues.
    if (family === 'messages') return { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: ${message}` } } };
    if (family === 'generateContent') return { status: 400, body: { error: { code: 400, message: `The input token count exceeds the maximum number of tokens allowed. ${message}`, status: 'INVALID_ARGUMENT' } } };
    return { status: 400, body: { error: { message, type: 'invalid_request_error', code: 'context_length_exceeded' } } };
  }
  const status = upstreamStatus === 401 || upstreamStatus === 403 ? 502
    : upstreamStatus >= 400 ? upstreamStatus : 502;
  if (family === 'messages') {
    const type = status === 400 ? 'invalid_request_error'
      : status === 404 ? 'not_found_error'
        : status === 413 ? 'request_too_large'
          : status === 429 ? 'rate_limit_error'
            : status === 503 || status === 529 ? 'overloaded_error' : 'api_error';
    return { status, body: { type: 'error', error: { type, message } } };
  }
  if (family === 'generateContent') {
    const gstatus = status === 429 ? 'RESOURCE_EXHAUSTED' : status === 400 ? 'INVALID_ARGUMENT' : status === 404 ? 'NOT_FOUND' : status === 503 ? 'UNAVAILABLE' : 'INTERNAL';
    return { status, body: { error: { code: status, message, status: gstatus } } };
  }
  const type = status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'server_error' : 'invalid_request_error';
  return { status, body: { error: { message, type, code: status === 429 ? 'rate_limit_exceeded' : null } } };
}

function sendUpstreamError(res: http.ServerResponse, family: string | undefined, upstream: Response | undefined, status: number, message: string): void {
  const { status: out, body } = upstreamErrorResponse(family, status, message);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const ra = upstream?.headers.get('retry-after');
  if (ra) headers['retry-after'] = ra;
  res.writeHead(out, headers);
  res.end(JSON.stringify(body));
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** model_not_found in the caller's wire (CLIProxyAPI handlers_routing.go shape for OpenAI). */
export function unknownModelBody(urlPath: string, model: string, status: number): unknown {
  const message = `unknown provider for model ${model}`;
  if (/\/messages/.test(urlPath)) return { type: 'error', error: { type: 'not_found_error', message } };
  if (/:(stream)?generateContent|:countTokens/i.test(urlPath)) {
    return { error: { code: status, message, status: status === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT' } };
  }
  return { error: { message, type: 'invalid_request_error', code: 'model_not_found', param: 'model' } };
}

function sendUnknownModel(res: http.ServerResponse, urlPath: string, model: string): void {
  const status = getGatewayConfig().routing.unknownModelStatus;
  sendJson(res, status, unknownModelBody(urlPath, model || '', status));
}

const CODEX_BASE_URL = CODEX_URL.replace(/\/responses$/, '');

function codexForwardHeaders(token: string, agentHeaders: http.IncomingHttpHeaders): Record<string, string> {
  const { token: bearer, account } = codexAuthFromCred(token);
  const fwd: Record<string, string> = {
    Authorization: `Bearer ${bearer}`,
    'OpenAI-Beta': 'responses=experimental',
    originator: String(agentHeaders['originator'] || 'codex_cli_rs'),
    'content-type': 'application/json',
    accept: String(agentHeaders['accept'] || 'application/json'),
  };
  if (account) fwd['chatgpt-account-id'] = account;
  for (const h of ['session_id', 'conversation_id', 'x-codex-turn-state', 'x-codex-beta-features', 'version', 'x-client-request-id'] as const) {
    const v = agentHeaders[h];
    if (typeof v === 'string' && v) fwd[h] = v;
  }
  return fwd;
}

/** Profile header when it names an account of that provider, else the first such account. */
export function pickProviderAccount(provider: string, headerProfile?: string, list: () => Array<{ name: string; provider: string }> = listAccounts): string | undefined {
  const accounts = list().filter((a) => normalizeProvider(a.provider) === provider);
  return accounts.find((a) => a.name === headerProfile)?.name ?? accounts[0]?.name;
}

function isXaiApiKeyCred(cred: string): boolean {
  try { return !grokToken(cred).startsWith('ey'); } catch { return false; }
}

// api.x.ai /responses/compact rejects tools, sampling knobs and trigger items
// (CLIProxyAPI xai_executor_execute.go executeCompactRequest).
function xaiCompactBody(body: any, model: string): any {
  const next: any = { ...body, model };
  for (const f of ['tools', 'tool_choice', 'temperature', 'top_p', 'stream', 'parallel_tool_calls']) delete next[f];
  if (Array.isArray(next.input)) next.input = next.input.filter((it: any) => it?.type !== 'compaction_trigger');
  return next;
}

/**
 * History hygiene before a cross-wire build: a tool call without a name (e.g. a
 * provider's server-side tool fragment an older gateway leaked into history)
 * is rejected by every backend, and so is its orphaned result.
 */
export function dropNamelessToolCalls<T extends { messages: Array<{ role: string; toolCalls?: Array<{ id: string; name: string }>; toolCallId?: string; content?: string; parts?: unknown[] }> }>(req: T): T {
  const dropped = new Set<string>();
  let dropIdless = false; // a nameless call had no id: its result carries none either
  let changed = false;
  const messages = [];
  for (const m of req.messages) {
    if (m.role !== 'tool') dropIdless = false;
    if (m.toolCalls?.some((tc) => !tc.name)) {
      changed = true;
      for (const tc of m.toolCalls) {
        if (tc.name) continue;
        if (tc.id) dropped.add(tc.id);
        else dropIdless = true;
      }
      const keep = m.toolCalls.filter((tc) => tc.name);
      if (keep.length || m.content || m.parts?.length) messages.push({ ...m, toolCalls: keep.length ? keep : undefined });
      continue;
    }
    if (m.role === 'tool' && ((m.toolCallId && dropped.has(m.toolCallId)) || (!m.toolCallId && dropIdless))) { changed = true; continue; }
    messages.push(m);
  }
  return changed ? { ...req, messages } : req;
}

/** `anthropic-beta` header → trimmed list. */
export function splitBetaHeader(v: string | string[] | undefined): string[] {
  return (Array.isArray(v) ? v.join(',') : String(v || '')).split(',').map((s) => s.trim()).filter(Boolean);
}

/** errText when it is an Anthropic error object (`{type:'error', error:{…}}`). */
export function anthropicErrorBody(errText: string | undefined): unknown {
  if (!errText) return undefined;
  try {
    const j = JSON.parse(errText);
    return j && j.type === 'error' && j.error && typeof j.error === 'object' ? j : undefined;
  } catch { return undefined; }
}

/** The human message inside a provider error body (Anthropic / OpenAI / Gemini / ChatGPT shapes). */
export function upstreamErrorMessage(errText: string | undefined): string {
  if (!errText) return '';
  try {
    const j = JSON.parse(errText);
    const e = Array.isArray(j) ? j[0]?.error : j?.error ?? j;
    const m = e?.message ?? j?.detail ?? j?.message;
    if (typeof m === 'string' && m) return m.slice(0, 500);
  } catch {}
  return errText.replace(/\s+/g, ' ').slice(0, 300);
}

/** Gemini generateContent body → rough token estimate (chars / 4). */
export function estimateGeminiInputTokens(body: any): number {
  let chars = 0;
  const walk = (parts: any[]) => { for (const p of parts || []) if (typeof p?.text === 'string') chars += p.text.length; };
  for (const c of body?.contents || []) walk(c?.parts);
  walk(body?.systemInstruction?.parts);
  if (!chars) chars = JSON.stringify(body || {}).length;
  return Math.max(1, Math.ceil(chars / 4));
}


export async function startGatewayServer(opts: GatewayServerOptions = {}): Promise<GatewayHandle> {
  const port = opts.port ?? (Number(process.env.ASX_GATEWAY_PORT) || 8080);
  const host = opts.host || '127.0.0.1';
  const stats = opts.stats ?? defaultStatsManager;
  const sessionTokens = new SessionTokens(stats);
  // A token is only as live as the key that issued it: deleting that key (or
  // turning auth on over a keyless-issued token) ends its reach.
  const verifySession = (token: string) => {
    const s = sessionTokens.verify(token);
    if (!s) return null;
    const cfg = getGatewayConfig();
    if (cfg.apiKeys.length && !inboundKeys(cfg).some((k) => (k.id || derivedKeyId(k.key)) === s.keyId)) return null;
    return s;
  };
  const sessionAlive = (id: string) => {
    const s = stats.sessions.getSession(id);
    return !!s && s.endedAt == null;
  };
  const activeReqs = new Map<http.ServerResponse, { account: string; provider: string }>();
  // Set in stop(): new requests get 503 while in-flight streams drain.
  let draining = false;
  // Latest terminal result per account — drives the menubar's per-bar error flash.
  const accountResults = new Map<string, { at: number; status: 'ok' | 'error' | 'cancelled'; httpStatus: number; provider: string | null }>();
  const activity = {
    activeRequests: 0,
    lastResult: null as { at: number; status: 'ok' | 'error' | 'cancelled'; httpStatus: number; provider: string | null } | null,
  };
  const trackInference = (res: http.ServerResponse) => {
    activity.activeRequests++;
    let finished = false;
    let failureStatus = 0;
    let account: string | null = null;
    let provider: string | null = null;
    const finish = (cancelled = false) => {
      if (finished) return;
      finished = true;
      activity.activeRequests--;
      activeReqs.delete(res);
      const httpStatus = failureStatus || res.statusCode;
      const result = {
        at: Date.now(), httpStatus, provider,
        status: (cancelled ? 'cancelled' : httpStatus >= 400 ? 'error' : 'ok') as 'ok' | 'error' | 'cancelled',
      };
      activity.lastResult = result;
      if (account) accountResults.set(account, { ...result });
    };
    res.once('close', () => { if (!res.writableFinished) finish(true); });
    return {
      finish,
      fail: (status = 500) => { failureStatus = status >= 400 ? status : 500; },
      // A null provider records the account for the terminal result without
      // marking it active (used for pre-dispatch credential failures).
      setRequester: (accountName: string, value: string | null) => {
        if (finished) return;
        account = accountName;
        provider = value == null ? null : normalizeProvider(value) ?? value.toLowerCase();
        if (provider) activeReqs.set(res, { account, provider });
      },
    };
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse, ctx: RequestContext) => {
    const reqId = randomUUID().slice(0, 8);
    const rawUrl = req.url || '';
    // `/asx-model/<id>/` and `/asx-profile/<name>/` base-URL prefixes (agy) + Codex aliases.
    const pathRoute = splitRoutePrefix(rawUrl.split('?')[0]);
    const urlPath = pathRoute.path;

    // CORS: any origin on loopback (browser tools, the dev dashboard); an
    // exposed gateway answers same-origin only, so other sites can't drive it.
    const gcfgHead = getGatewayConfig();
    const adminPath = urlPath === '/api/login' || urlPath.startsWith('/api/admin/');
    if (!isExposed(gcfgHead) && !adminPath) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', '*');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Admin writes never come from another site's page, key or no key.
    const keyed = gcfgHead.apiKeys.length > 0;
    if (isManagementPath(req.method, urlPath) && isCrossOrigin(req, keyed)) {
      sendJson(res, 403, { error: 'cross-origin admin request refused' });
      return;
    }
    // Keyless trust is for this machine only: a rebound DNS name must not reach admin paths.
    if (!keyed && isManagementPath(req.method, urlPath) && !isLoopbackHost(String(req.headers.host || '').replace(/:\d+$/, ''))) {
      sendJson(res, 403, { error: 'admin paths without apiKeys answer only a loopback Host' });
      return;
    }

    // Exposed with no key: fail closed (health stays open for probes).
    const exposure = exposureError(gcfgHead);
    if (exposure && !isAuthExemptPath(req.method, urlPath)) {
      sendJson(res, 503, { error: exposure });
      return;
    }

    // Inbound API keys (gateway.json apiKeys; empty = localhost trust as before).
    const inboundKeys = gcfgHead.apiKeys;
    // Devin RPC carries its key in the request body metadata — checked after the read below.
    // Keyless mode still runs this: it accepts every caller as admin but a
    // session token keeps naming its session, so its requests stay attributable.
    if (!isAuthExemptPath(req.method, urlPath) && !realtimeSecretAccount(req, urlPath)
      && !(req.method === 'POST' && isDevinRpcPath(urlPath))) {
      const auth = checkInboundAuth(req, inboundKeys, verifySession);
      if (!auth.ok) {
        dlog(`[gateway:${reqId}] ${auth.message} for ${req.method} ${urlPath}`);
        sendJson(res, 401, authErrorBody(urlPath, auth.message));
        return;
      }
      const need = requiredScope(req.method, urlPath);
      if (!scopeAllows(auth.scope, need)) {
        sendJson(res, 403, { error: need === 'admin' ? 'admin API key required' : 'an admin or manager API key is required (session tokens reach the model APIs only)' });
        return;
      }
      ctx.keyId = auth.keyId || '';
      ctx.sessionId = auth.sessionId || '';
      ctx.scope = auth.scope;
    }
    ctx.endpoint = normalizeEndpoint(req.method, urlPath);
    // The gateway's own loopback replays carry the key, endpoint and session that caused them.
    if (isInternalRequest(req)) {
      const kid = req.headers[KEY_ID_HEADER];
      const ep = req.headers[ENDPOINT_HEADER];
      const sid = req.headers[SESSION_ID_HEADER];
      if (typeof kid === 'string') ctx.keyId = kid;
      if (typeof ep === 'string' && ep) ctx.endpoint = ep;
      if (typeof sid === 'string') ctx.sessionId = sid;
    }

    if (await handleAdminApi(req, res, urlPath, stats, sessionTokens, ctx)) return;

    // 1. Healthcheck
    if ((req.method === 'GET' || req.method === 'HEAD') && (urlPath === '/healthz' || urlPath === '/health')) {
      res.writeHead(draining ? 503 : 200, { 'Content-Type': 'application/json' });
      const activeList = [...activeReqs.values()];
      res.end(JSON.stringify({
        status: draining ? 'shutting_down' : 'ok', service: 'asx-gateway', port,
        activity: {
          ...activity,
          providers: [...new Set(activeList.map((v) => v.provider))].sort(),
          activeAccounts: [...new Map(activeList.map((v) => [v.account, v.provider])).entries()]
            .map(([account, provider]) => ({ account, provider }))
            .sort((a, b) => a.account.localeCompare(b.account)),
          accountResults: Object.fromEntries(accountResults),
          websockets: websocketStats,
        },
      }));
      return;
    }

    // 2. Web Dashboard UI (React SPA under /dashboard)
    if ((req.method === 'GET' || req.method === 'HEAD') && tryServeDashboard(req, res, urlPath)) {
      return;
    }

    // 3. Desktop / Dashboard REST API: Accounts
    if (req.method === 'GET' && urlPath === '/api/accounts') {
      const accounts = await defaultTokenManager.listAllAccounts();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(accounts));
      return;
    }

    // Account registry writes (admin). The gateway is their only writer.
    if (req.method === 'POST' && urlPath === '/api/accounts/rename') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        renameAccountByName(String(body.from || ''), String(body.to || ''));
        sendJson(res, 200, { ok: true });
      } catch (err: any) {
        sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
      return;
    }

    const accountPath = urlPath.match(/^\/api\/accounts\/([^/]+)(\/credential|\/register)?$/);
    if (accountPath && req.method === 'DELETE' && !accountPath[2]) {
      const removed = removeAccountByName(decodeURIComponent(accountPath[1]));
      sendJson(res, removed ? 200 : 404, { ok: removed });
      return;
    }
    // Register a credential that is already in the vault (pi: logged in via `asx vault shell`).
    if (accountPath && req.method === 'POST' && accountPath[2] === '/register') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const target = resolveLoginTarget(String(body.provider || ''), decodeURIComponent(accountPath[1]), body.vaultUser || undefined);
        await ensureVaultUser(target.vaultUser);
        const result = await finishVaultRegistration(target);
        sendJson(res, result.ok ? 200 : 400, result.ok ? { ok: true, account: target.name, vaultUser: target.vaultUser } : { ...result, vaultUser: target.vaultUser });
      } catch (err: any) {
        sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
      return;
    }
    if (accountPath && req.method === 'PUT' && accountPath[2] === '/credential') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const target = resolveLoginTarget(String(body.provider || ''), decodeURIComponent(accountPath[1]), body.vaultUser || undefined);
        const kind = body.kind === 'claude-long-lived' ? 'claude-long-lived' : 'api-key';
        const result = await storeAccountCredential(target, kind, String(body.secret || ''));
        sendJson(res, result.ok ? 200 : 400, result.ok ? { ok: true, account: target.name } : result);
      } catch (err: any) {
        sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
      return;
    }

    // What `asx <harness>` needs from this gateway's registry and catalog (remote clients).
    if (req.method === 'GET' && urlPath === '/api/launch-plan') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      sendJson(res, 200, buildLaunchPlan(q.get('profile') || defaultHarnessProfile()));
      return;
    }

    // 4. Desktop / Dashboard REST API: Stats
    if (req.method === 'GET' && urlPath === '/api/stats') {
      const rows = stats.getAll();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    // Per-request token history for the future stats page. Read-only rollups
    // over the sqlite request log: totals, per-account/model splits, daily
    // series (?days=, ?account=, ?provider=, ?model=).
    if (req.method === 'GET' && urlPath === '/api/stats/summary') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      const filter = {
        ...(q.get('account') ? { account: q.get('account') as string } : {}),
        ...(q.get('provider') ? { provider: q.get('provider') as string } : {}),
        ...(q.get('model') ? { model: q.get('model') as string } : {}),
      };
      const summary = stats.getSummary(Number(q.get('days')) || 7, filter);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(summary));
      return;
    }

    // Per-account token rollups for fixed windows (5h / 24h / 7d), ok requests
    // only. Drives the dashboard account cards' cache-hit and in/out metrics.
    if (req.method === 'GET' && urlPath === '/api/stats/tokens') {
      const now = Date.now();
      const hours = (h: number) => now - h * 3600_000;
      const by = (since: number) => Object.fromEntries(
        stats.getByAccount(since, { status: 'ok' })
          .map((r) => [r.key, { requests: r.requests, input: r.input, output: r.output, cached: r.cached }]),
      );
      sendJson(res, 200, { now, windows: { '5h': by(hours(5)), daily: by(hours(24)), weekly: by(hours(7 * 24)) } });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/stats/requests') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      const filter = {
        ...(q.get('account') ? { account: q.get('account') as string } : {}),
        ...(q.get('provider') ? { provider: q.get('provider') as string } : {}),
        ...(q.get('model') ? { model: q.get('model') as string } : {}),
        ...(q.get('status') ? { status: q.get('status') as string } : {}),
      };
      const rows = stats.getRecent(Number(q.get('limit')) || 50, filter);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/usage') {
      const accounts = await defaultTokenManager.listAllAccounts();
      // The menubar icon polls with cached=1. Provider usage refresh stays on the dashboard poll.
      const cachedOnly = isCachedUsageRequest(req.url);
      if (!cachedOnly && usageRefreshDue((req.url || '').includes('refresh=1'))) {
        // Providers in parallel, accounts of one provider one at a time: after a
        // wake every cache is expired, and hitting one provider's usage API with
        // all its accounts at once is what trips its rate limit.
        const byProvider = new Map<string, typeof accounts>();
        for (const a of accounts) byProvider.set(a.provider, [...(byProvider.get(a.provider) || []), a]);
        const refreshOne = async (a: (typeof accounts)[number]) => {
          // Structured quotas when the adapter offers them (real windowStarts
          // for pace shading); otherwise parse getUsage text as before.
          let quotas: import('./types.js').QuotaWindow[] = [];
          try {
            const adapter = getAdapter(a.provider);
            if (adapter.getQuotas) {
              quotas = await defaultUsageQuotaCache.quotaForStructured(
                { accountName: a.accountName, provider: a.provider },
                (acc) => adapter.getQuotas!(acc.accountName),
                false,
              );
            } else {
              quotas = await defaultUsageQuotaCache.quotaFor(
                { accountName: a.accountName, provider: a.provider },
                async (acc) => {
                  try {
                    return (await adapter.getUsage?.(acc.accountName)) || '';
                  } catch {
                    return '';
                  }
                },
                false,
              );
            }
          } catch {
            quotas = [];
          }
          // Stale quotas are already stored; re-writing them would add old values to history.
          if (defaultUsageQuotaCache.state(a.accountName).stale) return;
          if (quotas.length) stats.setQuotas(a.accountName, a.provider, quotas);
          else stats.clearQuotas(a.accountName); // no credential → don't serve stale windows
        };
        // The server owns the clock: one refresh per TTL window regardless of
        // how many clients (dashboard, menubar, local and remote CLIs) poll,
        // and concurrent polls share the in-flight refresh.
        await runUsageRefresh(async () => {
          await Promise.all([...byProvider.values()].map(async (group) => {
            for (const a of group) await refreshOne(a);
          }));
        });
      }
      const rows = buildUsageRows(accounts, stats.getAll()).map((r) => {
        const st = defaultUsageQuotaCache.state(r.accountName);
        return st.stale || st.backoffUntil ? { ...r, stale: st.stale, ...(st.backoffUntil ? { retryAt: st.backoffUntil } : {}) } : r;
      });
      // nextRefreshAt (absolute epoch ms) tells clients (usage live, dashboard)
      // when the server will next refresh, so every surface shows the same
      // countdown regardless of when its own poll landed inside the TTL window.
      const nextRefreshAt = usageNextRefreshAt(cachedOnly);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-usage-refresh-in': String(Math.max(0, nextRefreshAt - Date.now())),
        'x-usage-next-refresh-at': String(nextRefreshAt),
      });
      res.end(JSON.stringify(rows));
      return;
    }

    // Usage text for `asx usage` (local and remote): the gateway fetches it, so
    // it shares the refresh gate and backoff with the dashboard's quota poll
    // instead of the CLI calling every provider on its own. It shares the SAME
    // usageRefreshGate window as /api/usage — whichever endpoint opens the
    // window, the other serves stored data until it expires — and non-forced
    // reads inside the TTL come from the text cache: the server owns the
    // refresh clock, not the polling client.
    if (req.method === 'GET' && urlPath === '/api/usage/text') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      const name = q.get('account') || '';
      const force = q.get('force') === '1';
      const acct = listAccounts().find((a) => a.name === name);
      if (!acct) {
        sendJson(res, 404, { error: `account ${name} not found` });
        return;
      }
      // nextRefreshAt is the SAME canonical clock /api/usage reports, so every
      // surface counts down to the same moment.
      const sendCached = (cached: { text: string; ts: number }) => {
        const nextRefreshAt = usageNextRefreshAt();
        sendJson(res, 200, {
          text: cached.text,
          cachedAt: cached.ts,
          nextRefreshIn: Math.max(0, nextRefreshAt - Date.now()),
          nextRefreshAt,
        });
      };
      if (!force) {
        const cached = stats.getUsageText(name);
        if (cached && cached.text && Date.now() - cached.ts < USAGE_CACHE_TTL_MS) {
          sendCached(cached);
          return;
        }
        // The /api/usage quota poll opened the shared window: serve the stored
        // text (from a previous window) rather than hitting the provider again.
        if (cached?.text && !usageRefreshDue(false)) {
          sendCached(cached);
          return;
        }
      }
      if (defaultUsageQuotaCache.backingOff(name)) {
        const st = defaultUsageQuotaCache.state(name);
        sendJson(res, 200, { text: null, backoffUntil: st.backoffUntil, error: st.lastError });
        return;
      }
      try {
        await defaultTokenManager.getCredential(name).catch(() => null); // refresh an expired token first
        const text = await usageTextOnce(name, () => getAdapter(acct.provider).getUsage?.(name) ?? Promise.resolve(''));
        // Adapters report a rate limit as text; treat it as a failure so it
        // starts the shared backoff and never replaces the last good values.
        if (/\bHTTP 429\b|rate[- ]limited/i.test(text)) {
          defaultUsageQuotaCache.noteFailure(name, new QuotaFetchError('rate limited', 429));
          const st = defaultUsageQuotaCache.state(name);
          sendJson(res, 200, { text: null, backoffUntil: st.backoffUntil, error: 'rate limited' });
          return;
        }
        // Persist so the TTL gate above can serve repeat polls without the CLI
        // having to write a snapshot back.
        if (text) stats.setUsageText(name, acct.provider, text);
        // This fetch opened the shared window: /api/usage now serves stored
        // rows until it expires, so the two endpoints never run separate
        // provider-refresh windows.
        if (text) usageRefreshGate.lastDoneAt = Date.now();
        sendJson(res, 200, { text });
      } catch (e: any) {
        sendJson(res, 502, { error: e?.message || String(e) });
      }
      return;
    }

    // Quota snapshot history (one row per window per refresh). Powers
    // `asx usage history|chart`; also usable by dashboard/menubar later.
    if (req.method === 'GET' && urlPath === '/api/usage/history') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      const ts = (k: string): number | undefined => {
        const v = q.get(k);
        if (v == null) return undefined;
        const n = Number(v);
        if (Number.isFinite(n)) return n;
        const t = Date.parse(v);
        return Number.isNaN(t) ? undefined : t;
      };
      const rows = stats.getUsageHistory({
        ...(q.get('account') ? { account: q.get('account') as string } : {}),
        ...(q.get('provider') ? { provider: q.get('provider') as string } : {}),
        ...(q.get('window') ? { label: q.get('window') as string } : {}),
        ...(ts('from') != null ? { sinceMs: ts('from') } : {}),
        ...(ts('to') != null ? { untilMs: ts('to') } : {}),
        ...(q.get('limit') ? { limit: Number(q.get('limit')) || 0 } : {}),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    // `asx usage` 5-minute text cache and CLI-fetched quota snapshots. The
    // gateway is the only writer of stats.sqlite while it runs (see
    // src/usage-store.ts), so host CLIs read and write these through here.
    if (req.method === 'GET' && urlPath === '/api/usage/cache') {
      const account = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('account') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(account ? stats.getUsageText(account) ?? null : null));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/usage/snapshot') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const account = String(body.account || '');
        const provider = String(body.provider || '');
        if (!account) throw new Error('account required');
        const now = Number.isFinite(body.ts) ? Number(body.ts) : Date.now();
        if (Array.isArray(body.quotas) && body.quotas.length) stats.recordUsageSnapshot(account, provider, body.quotas, now);
        if (typeof body.text === 'string' && body.text) stats.setUsageText(account, provider, body.text, now);
        res.writeHead(204);
        res.end();
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'invalid snapshot' }));
      }
      return;
    }

    // 5. Desktop / Dashboard REST API: Manual Token Refresh
    if (req.method === 'POST' && urlPath.startsWith('/api/refresh/')) {
      const accountName = decodeURIComponent(urlPath.replace('/api/refresh/', ''));
      try {
        // ?ifExpired=1: refresh only when the stored token is expired (the CLI's pre-usage check).
        const ifExpired = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('ifExpired') === '1';
        if (!ifExpired) defaultUsageQuotaCache.invalidate(accountName);
        const cred = await defaultTokenManager.getCredential(accountName, !ifExpired);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: !!cred, accountName }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || err }));
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/model-groups') {
      const force = (req.url || '').includes('refresh=1');
      if (!force) void refreshAndBuildVirtualModels();
      const virtualModels = sortVirtualModelsByLabel(
        force ? await refreshAndBuildVirtualModels(undefined, { force: true }) : buildVirtualModels(),
      );
      const policy = loadRoutePriority();
      const groups = groupModelsByRealId(virtualModels.map((m) => ({
        id: m.id,
        owned_by: m.accountName,
        real_model: m.realModel,
        display_name: m.displayName,
        provider: m.provider,
      })), policy);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ policy, families: FAMILY_LABELS, groups }));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/route-priority') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ policy: loadRoutePriority(), families: FAMILY_LABELS }));
      return;
    }

    if (req.method === 'PUT' && urlPath === '/api/route-priority') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const policy = saveRoutePriority(body.policy ?? body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ policy, families: FAMILY_LABELS }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'invalid policy' }));
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/settings') {
      sendJson(res, 200, { settings: gatewaySettings() });
      return;
    }

    if (req.method === 'PUT' && urlPath === '/api/settings') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        sendJson(res, 200, { settings: saveGatewaySettings(body.settings ?? body) });
      } catch (err: any) {
        sendJson(res, 400, { error: err?.message || 'invalid settings' });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/route-priority/prefer') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const modelId = String(body.modelId || '');
        const provider = String(body.provider || '');
        if (!modelId || !provider) throw new Error('modelId and provider required');
        const policy = saveRoutePriority(preferProvider(loadRoutePriority(), modelId, provider));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ policy, families: FAMILY_LABELS }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'invalid prefer' }));
      }
      return;
    }

    // 6. Models API (GET /v1/models, /v1beta/models, /models)
    if (req.method === 'GET' && /\/(v1\/|v1beta\/)?models\/?$/.test(urlPath)) {
      const virtualModels = withoutExcluded(sortVirtualModelsByLabel(visibleVirtualModels(await refreshAndBuildVirtualModels())));
      const format = selectModelsFormat(urlPath, rawUrl, req.headers);
      sendJson(res, 200, formatModelsList(format, virtualModels, Object.keys(getGatewayConfig().aliases)));
      return;
    }

    // Single model lookup: GET /v1beta/models/{m} (Gemini) or /v1/models/{m} (OpenAI).
    const modelLookup = req.method === 'GET' && urlPath.match(/^\/(v1beta|v1)\/models\/([^:]+?)\/?$/);
    if (modelLookup) {
      const virtualModels = withoutExcluded(sortVirtualModelsByLabel(visibleVirtualModels(await refreshAndBuildVirtualModels())));
      const hit = findModelForLookup(virtualModels, decodeURIComponent(modelLookup[2]));
      if (modelLookup[1] === 'v1beta') {
        if (!hit) sendJson(res, 404, { error: { message: 'Not Found', type: 'not_found' } });
        else sendJson(res, 200, geminiModelObject(hit));
      } else if (!hit) {
        sendJson(res, 404, { error: { message: `The model '${modelLookup[2]}' does not exist`, type: 'invalid_request_error', code: 'model_not_found', param: 'model' } });
      } else {
        sendJson(res, 200, formatModelsList('openai', [hit]).data[0]);
      }
      return;
    }

    if (req.method === 'POST' && isDevinRpcPath(urlPath)) {
      let requestActivity: ReturnType<typeof trackInference> | undefined;
      let clientClosed = false;
      res.on('close', () => {
        if (!res.writableEnded) clientClosed = true;
      });
      try {
        const raw = await readRawBody(req);
        const devinKeys = getGatewayConfig().apiKeys;
        const bodyKey = devinRequestApiKey(raw, String(req.headers['content-type'] || ''));
        const viaHeader = checkInboundAuth(req, devinKeys, verifySession);
        const viaBody = bodyKey ? checkInboundAuth({ headers: { authorization: `Bearer ${bodyKey}` }, url: '/' }, devinKeys, verifySession) : viaHeader;
        if (devinKeys.length && !viaHeader.ok && !viaBody.ok) {
          sendJson(res, 401, authErrorBody(urlPath, viaBody.ok ? viaHeader.message : viaBody.message));
          return;
        }
        // Keyless too: a session token in the header or body still names its session.
        const via = viaBody.ok && viaBody.sessionId ? viaBody : viaHeader.ok ? viaHeader : viaBody.ok ? viaBody : null;
        ctx.keyId = via?.keyId || '';
        ctx.sessionId = via?.sessionId || '';
        if (devinRpcMethod(urlPath) === 'GetChatMessage') requestActivity = trackInference(res);
        await handleDevinRpc({
          req,
          res,
          raw,
          urlPath,
          reqId,
          isCancelled: () => clientClosed,
          onError: requestActivity?.fail,
          resolveTarget: async (model, header) => {
            const target = await resolveTarget(opts, model, header);
            if (target.cred) requestActivity?.setRequester(target.targetAccount, target.cred.provider);
            return target;
          },
          listVirtualIds: async () => withoutExcluded(sortVirtualModelsByLabel(visibleVirtualModels(await refreshAndBuildVirtualModels()))).map((m) => m.id),
        });
      } catch (err: any) {
        requestActivity?.fail();
        dlog(`[gateway:${reqId}] devin-rpc error: ${err?.message || err}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Devin RPC error', message: err?.message || String(err) }));
        } else {
          try { res.end(); } catch {}
        }
      } finally {
        requestActivity?.finish(clientClosed);
      }
      return;
    }

    const headerProfile = pathRoute.profile || (req.headers['x-asx-profile'] as string) || (req.headers['x-profile'] as string) || undefined;

    // Media and realtime surfaces (images, videos, interactions, realtime/live).
    if (await tryHandleMedia({ req, res, urlPath, rawUrl, headerProfile, opts, stats, getCredential: (a, f) => getGatewayCredential(opts, a, f) })) {
      return;
    }

    // Codex web search (POST /v1/alpha/search, /backend-api/codex/alpha/search).
    if (req.method === 'POST' && /^\/(v1\/)?alpha\/search\/?$/.test(urlPath)) {
      const rawBody = await readBody(req);
      const account = pickProviderAccount('codex', headerProfile, opts.listAccounts);
      const cred = account ? await getGatewayCredential(opts, account) : null;
      if (!account || !cred) {
        sendJson(res, 400, { error: { message: 'alpha search requires a codex account', type: 'invalid_request_error', code: 'unsupported_backend' } });
        return;
      }
      const build = (token: string) => ({ url: `${CODEX_BASE_URL}/alpha/search`, headers: codexForwardHeaders(token, req.headers), body: rawBody });
      try {
        const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(build(cred.token), undefined, {
          onAuthRefresh: async () => {
            const fresh = await getGatewayCredential(opts, account, true).catch(() => null);
            return fresh ? build(fresh.token) : null;
          },
        });
        noteUpstreamResult(account, 'codex', upstreamRes.status, upstreamRes.headers, errText);
        stats.recordRequest({ account, provider: 'codex', model: 'alpha/search', source: 'codex', stream: false, status: upstreamRes.ok ? 'ok' : 'upstream_error', httpStatus: upstreamRes.status });
        if (errText != null) {
          res.writeHead(upstreamRes.status, { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' });
          res.end(errText);
        } else {
          await pipeUpstreamResponse(upstreamRes, res, () => false);
        }
      } catch (e: any) {
        sendJson(res, 502, { error: 'alpha search upstream failed', message: e?.message || String(e) });
      }
      return;
    }

    // Responses compaction (POST /v1/responses/compact). Codex compacts upstream;
    // xAI API keys too; every other backend summarizes locally (proxy/compaction.ts).
    const isCompact = req.method === 'POST' && /\/(v1\/)?responses\/compact\/?$/.test(urlPath);
    if (isCompact) {
      const rawBody = await readBody(req);
      let bodyObj: any = {};
      try { bodyObj = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      if (bodyObj.stream === true) {
        sendJson(res, 400, { error: { message: 'stream is not supported on /responses/compact', type: 'invalid_request_error', param: 'stream' } });
        return;
      }
      if (pathRoute.model) bodyObj.model = pathRoute.model;
      const target = await resolveTarget(opts, bodyObj.model || '', headerProfile, routeSession(req, bodyObj).session);
      if (isUnknownTarget(target, headerProfile, opts)) {
        sendUnknownModel(res, urlPath, bodyObj.model);
        return;
      }
      const attempts = planAttempts(target, bodyObj.model || '', headerProfile, req.headers, bodyObj);
      let last: CompactResult | undefined;
      for (const a of attempts) {
        const cred = a.cred !== undefined ? a.cred : await getGatewayCredential(opts, a.account);
        if (!cred) { last = { ok: false, status: 503, errText: JSON.stringify({ error: `No active credential found for account '${a.account}'. Run: asx login <provider>` }) }; continue; }
        last = await compactOnce(bodyObj, a.account, cred, a.realModel, req.headers, a !== attempts[attempts.length - 1]);
        if (last.ok || (last.status !== 429 && last.status < 500)) break;
        dlog(`[gateway:${reqId}] compact on ${a.account} failed (${last.status}) — trying next account`);
      }
      if (!last) last = { ok: false, status: 503, errText: JSON.stringify({ error: 'No active credential' }) };
      if (last.ok) sendJson(res, 200, last.body);
      else { res.writeHead(last.status, { 'Content-Type': 'application/json' }); res.end(last.errText); }
      return;
    }

    const countTokensMatch = req.method === 'POST' && (
      /\/(v1\/)?messages\/count_tokens\/?$/.test(urlPath)
      || /\/(v1beta\/)?models\/[^/]+:countTokens\/?$/.test(urlPath)
    );
    if (countTokensMatch) {
      const gemini = urlPath.includes(':countTokens');
      const rawBody = await readBody(req);
      let bodyObj: any = {};
      try { bodyObj = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const pathModel = decodeURIComponent(urlPath.match(/\/models\/([^/:]+)/)?.[1] || '');
      const requested = pathRoute.model || (gemini ? pathModel : bodyObj.model || '');
      const counted = await resolveTarget(opts, requested, headerProfile, routeSession(req, bodyObj).session);
      const { route, targetAccount, cred } = counted;
      if (isUnknownTarget(counted, headerProfile, opts)) {
        sendUnknownModel(res, urlPath, requested);
        return;
      }
      const family = cred ? wireFamilyForProvider(cred.provider) : undefined;
      // Same-wire backends answer count_tokens for real.
      const upstreamCount = !cred ? undefined
        : !gemini && family === 'messages'
          ? (token: string) => rewritePassthrough(cred.provider, { path: urlPath, body: bodyObj, cred: token, model: route.realModel, agentHeaders: req.headers })
          : gemini && family === 'generateContent' && !agyOAuthFromCred(cred.token)
            ? (token: string) => ({
              url: `${AGY_API_BASE}/v1beta/models/${encodeURIComponent(route.realModel)}:countTokens`,
              headers: { 'Content-Type': 'application/json', ...agyAuthHeaders(token) },
              body: JSON.stringify(bodyObj),
            })
            : undefined;
      if (cred && upstreamCount) {
        const up = upstreamCount(cred.token);
        if (up) {
          try {
            const { res: upstreamRes } = await fetchUpstreamWithRetry(up, pickBackend(cred.provider.toLowerCase()) ?? undefined, {
              // L1: a 401 can be a stale OAuth token — force-refresh and retry once.
              onAuthRefresh: async () => {
                const fresh = await getGatewayCredential(opts, targetAccount, true).catch(() => null);
                return fresh ? upstreamCount(fresh.token) ?? null : null;
              },
            });
            noteUpstreamResult(targetAccount, cred.provider, upstreamRes.status, upstreamRes.headers);
            if (upstreamRes.ok) {
              dlog(`[gateway:${reqId}] count_tokens -> upstream passthrough ${upstreamRes.status}`);
              await pipeUpstreamResponse(upstreamRes, res, () => false);
              return;
            }
            try { await upstreamRes.body?.cancel(); } catch {}
          } catch (e: any) {
            dlog(`[gateway:${reqId}] count_tokens passthrough failed: ${e?.message || e} — local estimate`);
          }
        }
      }
      const estimate = gemini ? estimateGeminiInputTokens(bodyObj) : estimateAnthropicInputTokens(rawBody);
      sendJson(res, 200, gemini ? { totalTokens: estimate } : { input_tokens: estimate });
      return;
    }

    // 7. Inference Endpoints (/chat/completions, /messages, /responses, etc.)
    const isInference = req.method === 'POST' && (
      /\/(v1\/)?responses\/?$/.test(urlPath)
      || /\/(v1\/)?messages\/?$/.test(urlPath)
      || /\/(v1\/)?chat\/completions\/?$/.test(urlPath)
      || /\/(v1\/)?completions\/?$/.test(urlPath)
      || /\/(v1beta\/)?models\/[^/]+:(streamGenerateContent|generateContent)\/?$/.test(urlPath)
    );

    if (!isInference) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Endpoint not found', path: urlPath }));
      return;
    }

    const requestActivity = trackInference(res);
    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) clientClosed = true;
    });

    try {
      const rawBody = await readBody(req);
      let body: any = {};
      try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const gcfg = getGatewayConfig();

      // agy/gemini carries the model in the URL path, not body.model.
      const pathModel = decodeURIComponent(urlPath.match(/\/models\/([^/:]+)/)?.[1] || '');
      const requestedModel = pathRoute.model || body.model || pathModel;
      if (isImageOnlyModel(requestedModel)) {
        sendJson(res, 503, { error: { message: `model ${requestedModel} is only supported on /v1/images/generations and /v1/images/edits`, type: 'invalid_request_error', code: 'model_not_supported' } });
        requestActivity.fail(503);
        return;
      }
      const sess = routeSession(req, body);
      const first = await resolveTarget(opts, requestedModel, headerProfile, sess.session);
      if (isUnknownTarget(first, headerProfile, opts)) {
        sendUnknownModel(res, urlPath, requestedModel);
        requestActivity.fail(gcfg.routing.unknownModelStatus);
        return;
      }
      const { route } = first;
      // A main-session request that named its account (virtual id, profile) is
      // what the session is on; slot markers are Claude Code's background picks.
      if (sess.key && !sess.session.subagent && route.pinned && !parseSlotMarker(requestedModel)) {
        noteSessionAccount(sess.key, first.targetAccount);
      }

      // Gemini streamGenerateContent without ?alt=sse (or $alt) expects a JSON array stream.
      const geminiJsonArray = /:streamGenerateContent/i.test(urlPath) && (() => {
        const q = new URL(rawUrl || '/', 'http://127.0.0.1').searchParams;
        return (q.get('alt') ?? q.get('$alt') ?? '') !== 'sse';
      })();
      const sourceProvider = detectSourceProvider(urlPath, req);
      const sourceFamily = wireFamilyForPath(urlPath) ?? wireFamilyForProvider(sourceProvider);
      // `model(high)` suffix beats whatever the body says (CLIProxyAPI semantics).
      if (route.thinking) body = applyThinkingOverride(body, sourceFamily, route.thinking, route.realModel);
      if (sourceFamily === 'responses') body = expandCompactionCapsules(body);
      const clientBody = body;

      // Candidate accounts: one for pinned requests; for a bare / aliased model the
      // selector orders every account serving it (strategy, affinity, cooldowns).
      const affinityKey = gcfg.routing.sessionAffinity.enabled ? sessionAffinityKey(req.headers, body) : undefined;
      const attempts = planAttempts(first, requestedModel, headerProfile, req.headers, body);

      for (let attemptIdx = 0; attemptIdx < attempts.length; attemptIdx++) {
        const attempt = attempts[attemptIdx];
        // Internal loopback turns with more accounts to try skip same-account retries.
        const failFast = isInternalRequest(req) && req.headers[FAIL_FAST_HEADER] === '1';
        const lastAttempt = attemptIdx === attempts.length - 1;
        const upstreamRetries = lastAttempt && !failFast ? {} : { retries: 0 };
        const targetAccount = attempt.account;
        const realModel = attempt.realModel;
        const cred = attempt.cred !== undefined ? attempt.cred : await getGatewayCredential(opts, targetAccount);

        if (!cred) {
          if (!lastAttempt) continue;
          requestActivity.setRequester(targetAccount, null);
          requestActivity.fail(503);
          // 503, not 401: the harness's own key is fine — the vault account is not.
          sendUpstreamError(res, sourceFamily, undefined, 503, `No active credential found for account '${targetAccount}'. Run: asx login <provider>`);
          return;
        }

        body = { ...clientBody, model: realModel };

        const targetProvider = cred.provider.toLowerCase();
        requestActivity.setRequester(targetAccount, targetProvider);
        if (affinityKey && attemptIdx > 0) bindAffinity(affinityKey, targetAccount, gcfg.routing.sessionAffinity.ttlSeconds);

        // Same wire family on both ends → rewrite auth/model and pipe bytes through;
        // COMMON transcode runs only when the families differ.
        const targetFamily = wireFamilyForProvider(targetProvider);
        const reqStartedAt = Date.now();
        const finishRequest = (
          usage: CommonUsage,
          status: 'ok' | 'upstream_error' | 'client_cancelled' | 'error',
          extra?: { httpStatus?: number; stream?: boolean; error?: string },
        ) => {
          if (status === 'error' || status === 'upstream_error') requestActivity.fail(extra?.httpStatus);
          stats.recordRequest({
            account: targetAccount, provider: targetProvider, model: realModel,
            source: sourceProvider, stream: extra?.stream, status,
            httpStatus: extra?.httpStatus, durationMs: Date.now() - reqStartedAt,
            input: usage.input, output: usage.output, cached: usage.cached, reasoning: usage.reasoning,
            error: extra?.error,
          });
        };
        const retryableStatus = (s: number) => s === 408 || s === 429 || (s >= 500 && s <= 599);
        const payloadTarget = (wire: string | undefined) => ({
          model: splitModelDecoration(realModel).base, upstreamWire: wire, clientWire: sourceFamily,
        });

        // Inline compaction_trigger on a backend without native compaction:
        // summarize locally and answer with a compaction item.
        if (sourceFamily === 'responses' && targetProvider !== 'codex' && hasCompactionTrigger(body)) {
          const local = await runLocalCompaction(body, targetAccount, realModel, req.headers);
          if (!local.ok) {
            finishRequest(newUsageAcc(), 'upstream_error', { httpStatus: local.status, stream: body.stream !== false, error: local.errText.slice(0, 300) });
            res.writeHead(local.status, { 'Content-Type': 'application/json' });
            res.end(local.errText);
            return;
          }
          if (body.stream === false) {
            const r = compactionResponse(realModel, local.capsule, local.usage);
            sendJson(res, 200, { ...r, object: 'response' });
          } else {
            res.writeHead(200, sseHeaders());
            for (const frame of compactionStreamFrames(realModel, local.capsule, local.usage)) res.write(frame);
            res.end();
          }
          finishRequest({ input: local.usage.input, output: local.usage.output }, 'ok', { httpStatus: 200, stream: body.stream !== false });
          return;
        }

        // The wire family actually used upstream: normally the shared family,
        // or the source family when the provider serves it as a secondary
        // surface (e.g. grok's /v1/responses for server-side web_search).
        const passthroughFamily = sameWireFamily(sourceFamily, targetFamily)
          ? sourceFamily
          : providerServesFamily(targetProvider, sourceFamily) && secondarySurfaceAccepts(targetProvider, sourceFamily, body)
            ? sourceFamily : undefined;
        if (passthroughFamily) {
          const buildPassthrough = (token: string) => {
            const built = rewritePassthrough(targetProvider, {
              path: urlPath, body, cred: token, model: realModel,
              agentHeaders: req.headers,
            });
            return built ? { ...built, body: applyPayloadRules(built.body, gcfg, payloadTarget(passthroughFamily), clientBody) } : undefined;
          };
          const up = buildPassthrough(cred.token);
          if (up) {
            dlog(`[gateway:${reqId}] passthrough ${targetAccount} (${sourceFamily}, model: ${realModel})`);
            const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, pickBackend(targetProvider) ?? undefined, {
              ...upstreamRetries,
              // L1: a claude-family 401 can be a stale OAuth token — force-refresh
              // the account credential once and retry with a rebuilt request.
              // A 401 can be a stale OAuth token (every provider rotates them in
              // long sessions): force-refresh once; retry only if it changed.
              onAuthRefresh: async () => {
                const fresh = await getGatewayCredential(opts, targetAccount, true).catch(() => null);
                return fresh && fresh.token !== cred.token ? buildPassthrough(fresh.token) : null;
              },
            });
            noteUpstreamResult(targetAccount, targetProvider, upstreamRes.status, upstreamRes.headers, errText);
            dlog(`[gateway:${reqId}] upstream ${up.url} -> ${upstreamRes.status}`);
            const transient = upstreamRes.status === 429 || (upstreamRes.status >= 500 && upstreamRes.status <= 504);
            if (upstreamRes.ok && errText == null) {
              let usage = newUsageAcc();
              await pipeUpstreamResponse(upstreamRes, res, () => clientClosed, {
                family: passthroughFamily,
                onUsage: (u) => { usage = mergeUsage(usage, u); },
                onError: () => requestActivity.fail(),
                unwrapDataKey: up.unwrapDataKey,
                keepaliveMs: gcfg.streaming.keepaliveSeconds * 1000,
                sseToJsonArray: geminiJsonArray,
              });
              finishRequest(usage, clientClosed ? 'client_cancelled' : 'ok', {
                httpStatus: upstreamRes.status, stream: body?.stream !== false,
              });
              return;
            }
            try { await upstreamRes.body?.cancel(); } catch {}
            if (!lastAttempt && retryableStatus(upstreamRes.status)) {
              dlog(`[gateway:${reqId}] ${targetAccount} ${upstreamRes.status} — trying next account`);
              continue;
            }
            if (transient) {
              dlog(`[gateway:${reqId}] passthrough ${upstreamRes.status} — COMMON fallback`);
            } else {
              finishRequest(newUsageAcc(), 'upstream_error', {
                httpStatus: upstreamRes.status, stream: body?.stream !== false, error: (errText || '').slice(0, 300),
              });
              if (upstreamRes.status === 401 || upstreamRes.status === 403 || !errText) {
                // Same wire, but the stored credential failed: don't let the
                // harness read it as its own auth error.
                sendUpstreamError(res, passthroughFamily, upstreamRes, upstreamRes.status,
                  `[asx-gateway] ${targetAccount} upstream ${upstreamRes.status}: ${upstreamErrorMessage(errText) || 'no body'}`);
              } else {
                const headers: Record<string, string> = { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' };
                const ra = upstreamRes.headers.get('retry-after');
                if (ra) headers['retry-after'] = ra;
                res.writeHead(upstreamRes.status, headers);
                res.end(errText);
              }
              return;
            }
          } else {
            dlog(`[gateway:${reqId}] passthrough unavailable — COMMON fallback`);
          }
        }

        const agent = pickAgent(sourceProvider);
        const backend = pickBackend(targetProvider);

        if (!agent || !backend) {
          const status = backend ? 500 : 400;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: backend
              ? `Adapter resolution failed: agent=${sourceProvider}, backend=${targetProvider}`
              : `Provider '${targetProvider}' is not a routable inference backend`,
          }));
          return;
        }

        const common = dropNamelessToolCalls(agent.parseRequest(urlPath, body));
        common.sourceFamily = sourceFamily;
        if (sourceFamily === 'messages') common.anthropicBeta = splitBetaHeader(req.headers['anthropic-beta']);
        const buildCommon = (token: string) => {
          const built = backend.buildRequest(common, token);
          return { ...built, body: applyPayloadRules(built.body, gcfg, payloadTarget(targetFamily), clientBody) };
        };
        // Track the token a 401 refresh handed out so later rebuilds (forced
        // tool_choice retry, bootstrap retries) don't resend the stale one.
        let currentToken = cred.token;
        let up = buildCommon(currentToken);

        dlog(`[gateway:${reqId}] dispatching ${targetAccount} (${sourceProvider} -> ${targetProvider}, model: ${common.model})`);

        const fetchCommon = () => fetchUpstreamWithRetry(up, backend, {
          ...upstreamRetries,
          // L1: claude-family OAuth — one force-refresh + rebuild on a 401.
          // agy OAuth gets the same treatment (expired access token → refresh → retry).
          onAuthRefresh: async () => {
            const fresh = await getGatewayCredential(opts, targetAccount, true).catch(() => null);
            if (!fresh || fresh.token === currentToken) return null;
            currentToken = fresh.token;
            return buildCommon(currentToken);
          },
        });
        let { res: upstreamRes, errText } = await fetchCommon();
        // Forced tool use rejected by this Claude model: remember it, retry with auto.
        if (targetFamily === 'messages' && isForcedToolChoiceUnsupported(upstreamRes.status, errText)) {
          CLAUDE_NO_FORCED_TOOL_CHOICE.add(resolveChoice('claude', common.model).model);
          dlog(`[gateway:${reqId}] ${common.model} rejects forced tool_choice — retrying with auto`);
          up = buildCommon(currentToken);
          ({ res: upstreamRes, errText } = await fetchCommon());
        }
        noteUpstreamResult(targetAccount, targetProvider, upstreamRes.status, upstreamRes.headers, errText);

        const ctx: StreamCtx = {
          id: 'chatcmpl-asx-' + reqId,
          created: Math.floor(Date.now() / 1000),
          model: common.model,
          first: true,
          toolNamespaces: common.toolNamespaces,
          customTools: new Set((common.tools || []).filter((t) => t.native?.kind === 'codex_custom').map((t) => t.name)),
        };

        if (!upstreamRes.ok || errText != null) {
          if (!lastAttempt && retryableStatus(upstreamRes.status)) {
            try { await upstreamRes.body?.cancel(); } catch {}
            dlog(`[gateway:${reqId}] ${targetAccount} ${upstreamRes.status} — trying next account`);
            continue;
          }
          const detail = (errText ?? '').slice(0, 300);
          finishRequest(newUsageAcc(), 'upstream_error', { httpStatus: upstreamRes.status, stream: common.stream, error: detail });
          // Anthropic's own error JSON goes back untouched: Claude Code reads the
          // status + message (e.g. a rejected dangerous-tool-use beta) verbatim.
          const rawAnthropic = sourceFamily === 'messages' && targetFamily === 'messages' ? anthropicErrorBody(errText) : undefined;
          if (rawAnthropic && upstreamRes.status >= 400 && upstreamRes.status !== 401 && upstreamRes.status !== 403) {
            try { await upstreamRes.body?.cancel(); } catch {}
            const h: Record<string, string> = { 'Content-Type': 'application/json' };
            const ra = upstreamRes.headers.get('retry-after');
            if (ra) h['retry-after'] = ra;
            res.writeHead(upstreamRes.status, h);
            res.end(errText);
            return;
          }
          const msg = `[asx-gateway] backend ${targetProvider} (${targetAccount}) error ${upstreamRes.status}: ${upstreamErrorMessage(errText) || detail}`;
          try { await upstreamRes.body?.cancel(); } catch {}
          sendUpstreamError(res, sourceFamily, upstreamRes, upstreamRes.ok ? 502 : upstreamRes.status, msg);
          return;
        }

        if (common.stream) {
          const arrayOut = geminiJsonArray ? createSseToJsonArray() : null;
          res.writeHead(200, arrayOut ? { 'Content-Type': 'application/json; charset=UTF-8' } : agent.streamHeaders());
          let sawDone = false;
          let sawError = false;
          let lastError = '';
          let terminated = false;
          let usage = newUsageAcc();
          let wroteAny = false;
          let lastWriteAt = Date.now();
          const tools = toolAccumulator(common.tools);
          // Honor downstream socket backpressure so a slow/stalled client pauses
          // upstream reads instead of the gateway buffering the whole stream.
          // Also resolve on close/error — a dead client must not wedge the loop.
          const writeChunk = (raw: string | Buffer) => {
            const data = arrayOut ? arrayOut.push(raw) : raw;
            if (!data.length) return;
            wroteAny = true; lastWriteAt = Date.now();
            if (res.write(data)) return;
            return new Promise<void>((resolve) => {
              const done = () => { res.off('drain', done); res.off('close', done); res.off('error', done); resolve(); };
              res.once('drain', done); res.once('close', done); res.once('error', done);
            });
          };
          // SSE comment keepalive once the stream is open (never before the first
          // event — a bootstrap retry must still be possible).
          const keepaliveMs = gcfg.streaming.keepaliveSeconds * 1000;
          const keepalive = keepaliveMs > 0 && !arrayOut && agent.streamHeaders()['Content-Type']?.includes('event-stream')
            ? setInterval(() => {
                if (wroteAny && !clientClosed && Date.now() - lastWriteAt >= keepaliveMs) {
                  try { res.write(': keep-alive\n\n'); lastWriteAt = Date.now(); } catch {}
                }
              }, Math.max(250, Math.min(keepaliveMs, 1000)))
            : undefined;
          const flush = async () => { for (const t of tools.list()) await writeChunk(agent.formatStreamChunk(t, ctx)); tools.clear(); };
          let bootstrapLeft = gcfg.streaming.bootstrapRetries;
          try {
            for (;;) {
              let threw: any;
              try {
                await forEachUpstreamEvent(upstreamRes.body, backend, async (ev) => {
                  if (ev.type === 'error') { requestActivity.fail(); sawError = true; lastError = ev.message || ''; }
                  if (ev.type === 'usage') { usage = mergeUsage(usage, ev.usage); return; }
                  if (ev.type === 'safeguard_results') { ctx.safeguardResults = ev.results; return; }
                  if (ev.type === 'tool_call_delta') { tools.push(ev); return; }
                  if (ev.type === 'done' || ev.type === 'error') {
                    // One terminal frame ends the agent stream — upstreams that emit an
                    // error followed by done must not double the finish/[DONE] frames.
                    if (terminated) return;
                    terminated = true;
                    await flush();
                    sawDone = true;
                  }
                  await writeChunk(agent.formatStreamChunk(ev, ctx));
                }, { isCancelled: () => clientClosed });
              } catch (e) {
                threw = e;
              }
              // Upstream died before the first event reached the client: re-run the
              // upstream call instead of surfacing an empty/broken stream.
              if (!wroteAny && !sawDone && !clientClosed && tools.list().length === 0 && bootstrapLeft > 0) {
                bootstrapLeft--;
                sawError = false;
                lastError = '';
                dlog(`[gateway:${reqId}] stream ended before first event — bootstrap retry (${bootstrapLeft} left)`);
                try { await upstreamRes.body?.cancel(); } catch {}
                up = buildCommon(currentToken);
                ({ res: upstreamRes, errText } = await fetchCommon());
                if (!upstreamRes.ok || errText != null) { threw = new Error(`upstream ${upstreamRes.status}: ${(errText || '').slice(0, 200)}`); }
                else continue;
              }
              if (threw) throw threw;
              break;
            }
            await flush();
            if (!sawDone && !clientClosed) {
              sawError = true;
              await writeChunk(agent.formatStreamChunk({ type: 'error', message: 'upstream stream ended unexpectedly' }, ctx));
            }
          } catch (streamErr: any) {
            requestActivity.fail();
            sawError = true;
            if (!clientClosed) {
              try {
                await flush();
                await writeChunk(agent.formatStreamChunk({ type: 'error', message: `stream interrupted: ${streamErr?.message || 'connection lost'}` }, ctx));
              } catch {}
            }
          } finally {
            if (keepalive) clearInterval(keepalive);
            try { await upstreamRes.body?.cancel(); } catch {}
            if (clientClosed) { try { backend.abortRequest?.(up); } catch {} }
            if (arrayOut && !clientClosed) { try { res.write(arrayOut.end()); } catch {} }
            try { res.end(); } catch {}
            finishRequest(usage, clientClosed ? 'client_cancelled' : sawError ? 'error' : sawDone ? 'ok' : 'error', {
              httpStatus: upstreamRes.status, stream: true, error: lastError || undefined,
            });
          }
        } else {
          let text = '';
          const searches: Array<{ type: 'web_search'; id: string; query: string; results: Array<{ url: string; title?: string }> }> = [];
          let finishReason: string | undefined;
          let sawError = false;
          let lastError = '';
          let usage = newUsageAcc();
          const tools = toolAccumulator(common.tools);
          // Non-stream keepalive: commit 200 + JSON early and trickle whitespace
          // (JSON ignores leading blanks) so idle proxies don't cut a long turn.
          const nsKeepaliveMs = gcfg.streaming.nonStreamKeepaliveSeconds * 1000;
          const nsKeepalive = nsKeepaliveMs > 0
            ? setInterval(() => {
                if (clientClosed) return;
                try {
                  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json' });
                  res.write('\n');
                } catch {}
              }, nsKeepaliveMs)
            : undefined;
          try {
            await forEachUpstreamEvent(upstreamRes.body, backend, (ev) => {
              if (ev.type === 'error') { requestActivity.fail(); sawError = true; lastError = ev.message || ''; }
              if (ev.type === 'usage') { usage = mergeUsage(usage, ev.usage); return; }
              if (ev.type === 'safeguard_results') { ctx.safeguardResults = ev.results; return; }
              if (ev.type === 'text') text += ev.text;
              else if (ev.type === 'web_search') searches.push(ev);
              else if (ev.type === 'error') text += ev.message;
              else if (ev.type === 'tool_call_delta') tools.push(ev);
              else if (ev.type === 'done') finishReason = ev.finishReason;
            }, { isCancelled: () => clientClosed });
          } catch (streamErr: any) {
            requestActivity.fail();
            sawError = true;
            if (!clientClosed) text += `\n[asx-gateway] stream interrupted: ${streamErr?.message || 'connection lost'}`;
          } finally {
            if (nsKeepalive) clearInterval(nsKeepalive);
            try { await upstreamRes.body?.cancel(); } catch {}
            if (clientClosed) { try { backend.abortRequest?.(up); } catch {} }
            finishRequest(usage, clientClosed ? 'client_cancelled' : sawError ? 'error' : 'ok', {
              httpStatus: upstreamRes.status, stream: false, error: lastError || undefined,
            });
          }
          const toolCalls = tools.list().map((t) => ({ id: t.id, name: t.name, arguments: t.arguments }));
          // Upstream failed with nothing usable: a real (retryable) error, not a
          // 200 whose assistant text is the error.
          if (sawError && !res.headersSent && !toolCalls.length && !searches.length) {
            const why = lastError || text || 'stream failed';
            sendUpstreamError(res, sourceFamily, undefined, isContextOverflowMessage(why) ? 400 : 502, `[asx-gateway] backend ${targetProvider} (${targetAccount}): ${why}`);
            return;
          }
          if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json' });
          const parts = searches.length ? [...searches, ...(text ? [{ type: 'text' as const, text }] : [])] : undefined;
          res.end(JSON.stringify(agent.formatResponse({
            text, toolCalls, finishReason,
            ...(parts ? { parts } : {}),
            ...(ctx.safeguardResults !== undefined ? { safeguardResults: ctx.safeguardResults } : {}),
          }, common)));
        }
        return;
      }
    } catch (err: any) {
      requestActivity.fail();
      dlog(`[gateway:${reqId}] internal error: ${err?.message || err}`);
      if (clientClosed) return;
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Gateway Internal Error', message: err?.message || String(err) }));
      } else {
        try { res.end(); } catch {}
      }
    } finally {
      requestActivity.finish(clientClosed);
    }
  };

  // Any throw in a handler (a malformed %-escape, an ambiguous account name)
  // answers 500 instead of becoming an unhandled rejection that exits Node.
  const server = http.createServer((req, res) => {
    // Key and endpoint for the request log (filled in once auth runs).
    const ctx: RequestContext = { keyId: '', endpoint: '', sessionId: '' };
    requestContext.run(ctx, () => handleRequest(req, res, ctx)).catch((err: any) => {
      dlog(`[asx-gateway] request failed: ${err?.message || err}`);
      try {
        if (!res.headersSent) sendJson(res, 500, { error: err?.message || 'internal error' });
        else res.end();
      } catch {}
    });
  });

  // One compaction attempt on one account: Codex / xAI-key compact upstream
  // (Codex falls back to an inline compaction_trigger turn when the retired
  // endpoint 404s); everything else summarizes locally.
  async function compactOnce(bodyObj: any, account: string, cred: GatewayCredential, realModel: string, headers: http.IncomingHttpHeaders, failFast = false): Promise<CompactResult> {
    const provider = cred.provider.toLowerCase();
    const started = Date.now();
    const record = (ok: boolean, httpStatus: number) => stats.recordRequest({
      account, provider, model: realModel, source: 'codex', stream: false,
      status: ok ? 'ok' : 'upstream_error', httpStatus, durationMs: Date.now() - started,
    });
    const upstreamCompact = provider === 'codex'
      ? (token: string) => ({ url: `${CODEX_URL}/compact`, headers: codexForwardHeaders(token, headers), body: JSON.stringify({ ...expandCompactionCapsules(bodyObj), model: realModel }) })
      : provider === 'grok' && isXaiApiKeyCred(cred.token)
        ? (token: string) => ({
          url: 'https://api.x.ai/v1/responses/compact',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${grokToken(token)}` },
          body: JSON.stringify(xaiCompactBody(expandCompactionCapsules(bodyObj), realModel)),
        })
        : undefined;
    if (upstreamCompact) {
      try {
        const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(upstreamCompact(cred.token), undefined, {
          retries: 1,
          onAuthRefresh: async () => {
            const fresh = await getGatewayCredential(opts, account, true).catch(() => null);
            return fresh ? upstreamCompact(fresh.token) : null;
          },
        });
        noteUpstreamResult(account, provider, upstreamRes.status, upstreamRes.headers, errText);
        // ChatGPT retired /responses/compact (Codex ≥0.15x compacts with an inline
        // compaction_trigger). Run that natively so the item stays Codex-issued.
        if (provider === 'codex' && upstreamRes.status === 404) {
          const native = await runCodexTriggerCompaction(bodyObj, account, realModel, headers, failFast);
          record(native.ok, native.ok ? 200 : native.status);
          return native.ok ? { ok: true, body: native.body } : native;
        }
        const text = errText ?? await upstreamRes.text();
        record(upstreamRes.ok && errText == null, upstreamRes.status);
        if (!upstreamRes.ok || errText != null) return { ok: false, status: upstreamRes.status, errText: text };
        try { return { ok: true, body: JSON.parse(text) }; } catch { return { ok: false, status: 502, errText: text }; }
      } catch (e: any) {
        return { ok: false, status: 502, errText: JSON.stringify({ error: 'compact upstream failed', message: e?.message || String(e) }) };
      }
    }
    const local = await runLocalCompaction(bodyObj, account, realModel, headers, failFast);
    record(local.ok, local.ok ? 200 : local.status);
    return local.ok ? { ok: true, body: compactionResponse(realModel, local.capsule, local.usage) } : local;
  }

  // Local summarization turn for backends without native compaction: a loopback
  // non-stream /v1/responses call pinned to the resolved account, so whatever
  // passthrough / COMMON path that backend needs is reused as-is.
  async function runLocalCompaction(
    body: any,
    account: string,
    realModel: string,
    headers: http.IncomingHttpHeaders,
    failFast = false,
  ): Promise<{ ok: true; capsule: string; usage: { input: number; output: number } } | { ok: false; status: number; errText: string }> {
    const summaryReq = { ...buildSummaryRequest(body), model: realModel };
    try {
      const r = await fetch(`http://127.0.0.1:${selfPort}/v1/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_HEADER]: INTERNAL_TOKEN,
          ...contextHeaders(),
          'x-asx-profile': account,
          ...(failFast ? { [FAIL_FAST_HEADER]: '1' } : {}),
          ...(typeof headers['user-agent'] === 'string' ? { 'user-agent': headers['user-agent'] } : {}),
        },
        body: JSON.stringify(summaryReq),
      });
      const text = await r.text();
      if (!r.ok) return { ok: false, status: r.status, errText: text };
      let payload: any = {};
      try { payload = JSON.parse(text); } catch {}
      const summary = extractSummaryText(payload).trim();
      if (!summary || /^\[asx-gateway\] backend .* error/.test(summary)) {
        return { ok: false, status: 502, errText: JSON.stringify({ error: { message: summary || 'compaction summary was empty', type: 'upstream_error' } }) };
      }
      const usage = { input: Number(payload?.usage?.input_tokens) || 0, output: Number(payload?.usage?.output_tokens) || 0 };
      return { ok: true, capsule: sealCapsule({ summary, model: realModel, account }), usage };
    } catch (e: any) {
      return { ok: false, status: 502, errText: JSON.stringify({ error: { message: `compaction failed: ${e?.message || e}`, type: 'upstream_error' } }) };
    }
  }

  // Codex-native compaction through an inline compaction_trigger turn (loopback,
  // pinned to the account). Returns a /responses/compact-shaped body.
  async function runCodexTriggerCompaction(
    body: any,
    account: string,
    realModel: string,
    headers: http.IncomingHttpHeaders,
    failFast = false,
  ): Promise<{ ok: true; body: any } | { ok: false; status: number; errText: string }> {
    const input = Array.isArray(body?.input) ? body.input
      : typeof body?.input === 'string' ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }] : [];
    const turn = { ...body, model: realModel, stream: true, input: [...input.filter((it: any) => it?.type !== 'compaction_trigger'), { type: 'compaction_trigger' }] };
    try {
      const fwd: Record<string, string> = {};
      for (const h of ['user-agent', 'originator', 'session_id', 'conversation_id', 'version']) {
        const v = headers[h];
        if (typeof v === 'string' && v) fwd[h] = v;
      }
      const r = await fetch(`http://127.0.0.1:${selfPort}/v1/responses`, {
        method: 'POST',
        headers: { ...fwd, 'content-type': 'application/json', accept: 'text/event-stream', [INTERNAL_HEADER]: INTERNAL_TOKEN, ...contextHeaders(), 'x-asx-profile': account, ...(failFast ? { [FAIL_FAST_HEADER]: '1' } : {}) },
        body: JSON.stringify(turn),
      });
      const text = await r.text();
      if (!r.ok) return { ok: false, status: r.status, errText: text };
      const items: any[] = [];
      let completed: any;
      for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim());
          if (ev?.type === 'response.output_item.done' && ev.item) items.push(ev.item);
          if (ev?.type === 'response.completed') completed = ev.response;
        } catch {}
      }
      const output = items.filter((it) => it?.type === 'compaction' || it?.type === 'compaction_summary');
      if (!output.length) {
        const m = text.match(/backend codex error (\d{3})/);
        return { ok: false, status: m ? Number(m[1]) : 502, errText: JSON.stringify({ error: { message: 'codex returned no compaction item', type: 'upstream_error' } }) };
      }
      return {
        ok: true,
        body: {
          id: completed?.id || `resp_asx_compact_${Date.now()}`,
          object: 'response.compaction',
          status: 'completed',
          created_at: completed?.created_at || Math.floor(Date.now() / 1000),
          model: realModel,
          output,
          ...(completed?.usage ? { usage: completed.usage } : {}),
        },
      };
    } catch (e: any) {
      return { ok: false, status: 502, errText: JSON.stringify({ error: { message: `compaction failed: ${e?.message || e}`, type: 'upstream_error' } }) };
    }
  }

  let selfPort = port;

  // Responses websocket (GET /v1/responses upgrade), realtime websockets and remote login.
  registerLoginSocket();
  attachWebsocketHandlers(server, {
    selfUrl: () => `http://127.0.0.1:${selfPort}`,
    authorize: (req) => {
      const cfg = getGatewayConfig();
      if (exposureError(cfg)) return { ok: false, message: 'Missing API key' };
      if (realtimeSecretAccount(req, (req.url || '').split('?')[0])) return { ok: true, scope: 'session' };
      return checkInboundAuth(req, cfg.apiKeys, verifySession);
    },
    getCredential: (a, f) => getGatewayCredential(opts, a, f),
    listAccounts: () => (opts.listAccounts ?? listAccounts)(),
    sessionAlive,
  });

  // Keep harness sockets alive between turns — Node's 5s default closes them,
  // so a harness reconnects on every new request. headersTimeout must stay
  // above keepAliveTimeout.
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 80_000;

  // Warm provider connections (TCP+TLS+h2) before the first request arrives.
  try {
    const providers = listAccounts().map((a) => a.provider);
    prewarmProviderOrigins(providers);
    // Cursor's agent RPC uses its own pooled http2 session, not the dispatcher.
    if (providers.some((p) => p.toLowerCase() === 'cursor')) {
      const { acquireH2Session, cursorAgentBaseUrl } = await import('../proxy/adapters/cursor-proto.js');
      try { acquireH2Session(new URL(cursorAgentBaseUrl()).origin); } catch {}
    }
  } catch { /* prewarm is best-effort */ }

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      selfPort = actualPort;
      const url = `http://${host}:${actualPort}`;
      resolve({
        port: actualPort,
        url,
        server,
        stop: async () => {
          // Graceful: stop accepting, let in-flight streams drain (bounded).
          draining = true;
          const DRAIN_MS = Number(process.env.ASX_DRAIN_TIMEOUT_MS) || 20_000;
          await new Promise<void>((res) => server.close(() => res()));
          const drainStart = Date.now();
          while (activity.activeRequests > 0 && Date.now() - drainStart < DRAIN_MS) {
            await new Promise((r) => setTimeout(r, 100));
          }
        },
      });
    });
  });
}

export async function isGatewayRunning(port = Number(process.env.ASX_GATEWAY_PORT) || 8080): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
    if (res.ok) {
      const data = await res.json();
      return data.status === 'ok';
    }
    return false;
  } catch {
    return false;
  }
}
