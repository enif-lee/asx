// Media and realtime surfaces CLIProxyAPI serves beside chat inference:
//
//   POST /v1/images/generations|edits   gpt-image-* → Codex /images/*, grok-imagine* → xAI
//   /v1/videos*, /openai/v1/videos*      xAI video jobs (async; the client polls)
//   POST /v1beta/interactions            Gemini Interactions API (API-key agy accounts)
//   /v1/realtime*, /v1/live*             Codex (ChatGPT) realtime: SDP calls, sideband
//                                        and model websockets, local ek_ client secrets
//
// Only the backend that natively serves a surface is used — no cross-wire
// translation (docs/PROXY_PROTOCOL.md principle 1). A missing account answers
// `unsupported_backend`. References: CLIProxyAPI sdk/api/handlers/openai/
// openai_images_handlers.go, openai_videos_handlers.go, gemini/interactions_handlers.go,
// internal/client/codex/live/*.
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { WebSocket as UpstreamWebSocket } from 'undici';
import type { WebSocket as ClientWebSocket } from 'ws';
import type { GatewayServerOptions } from './server.js';
import type { GatewayStatsManager } from './stats.js';
import { listAccounts } from '../storage/account-store.js';
import { normalizeProvider } from '../providers/index.js';
import { fetchUpstreamWithRetry } from '../proxy/server.js';
import { pipeUpstreamResponse } from '../proxy/passthrough.js';
import { CODEX_URL, codexAuthFromCred } from '../proxy/adapters/codex.js';
import { grokUpstream } from '../proxy/adapters/grok.js';
import { AGY_API_BASE, agyAuthHeaders } from '../proxy/adapters/agy.js';
import { agyOAuthFromCred } from '../proxy/agy-codeassist.js';
import { accountCooledUntil, noteUpstreamResult } from './cooldown.js';
import { acceptWebSocket, registerUpgradeHandler, rejectUpgrade, type WebsocketDeps } from './responses-ws.js';
import { dlog } from '../utils/log.js';

type Cred = { token: string; provider: string };

export interface MediaContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  urlPath: string;
  rawUrl: string;
  headerProfile?: string;
  opts: GatewayServerOptions;
  stats: GatewayStatsManager;
  getCredential: (account: string, forceRefresh?: boolean) => Promise<Cred | null>;
}

const CODEX_BASE = CODEX_URL.replace(/\/responses$/, '');
const REALTIME_CALLS_URL = `${CODEX_BASE}/realtime/calls?intent=quicksilver&architecture=avas`;
const OPENAI_REALTIME_WS = 'wss://api.openai.com/v1/realtime';
const DEFAULT_LIVE_MODEL = 'gpt-live-1-codex';

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function unsupported(res: http.ServerResponse, what: string, provider: string): void {
  sendJson(res, 400, { error: { message: `${what} requires a ${provider} account`, type: 'invalid_request_error', code: 'unsupported_backend' } });
}

async function readRaw(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

/** Accounts of a provider, profile-header account first. */
function accountsFor(provider: string, headerProfile?: string, list: () => Array<{ name: string; provider: string }> = listAccounts): string[] {
  const names = list().filter((a) => normalizeProvider(a.provider) === provider).map((a) => a.name);
  if (headerProfile && names.includes(headerProfile)) return [headerProfile, ...names.filter((n) => n !== headerProfile)];
  // Routable accounts first; cooling ones (quota hit) only as a last resort.
  return [...names.filter((n) => !accountCooledUntil(n)), ...names.filter((n) => accountCooledUntil(n))];
}

function codexHeaders(cred: string, extra: Record<string, string> = {}): Record<string, string> {
  const { token, account } = codexAuthFromCred(cred);
  return {
    Authorization: `Bearer ${token}`,
    originator: 'codex_cli_rs',
    ...(account ? { 'chatgpt-account-id': account } : {}),
    ...extra,
  };
}

/** xAI base + headers for either credential flavor (OIDC → cli-chat-proxy, key → api.x.ai). */
function xaiBase(cred: string, model: string): { base: string; headers: Record<string, string> } {
  const up = grokUpstream(cred, model);
  return { base: up.url.replace(/\/chat\/completions$/, ''), headers: up.headers };
}

async function forward(
  ctx: MediaContext,
  account: string,
  provider: string,
  model: string,
  build: (token: string) => { url: string; headers: Record<string, string>; body: string | Uint8Array; method?: string },
  transform?: (j: any) => any,
  tryNext = false,
): Promise<boolean> {
  const started = Date.now();
  const cred = await ctx.getCredential(account);
  if (!cred) {
    if (tryNext) return false;
    sendJson(ctx.res, 401, { error: `No active credential found for account '${account}'` });
    return true;
  }
  const first = build(cred.token);
  let upstreamRes: Response;
  let errText: string | undefined;
  try {
    if (first.method === 'GET') {
      upstreamRes = await fetch(first.url, { headers: first.headers });
      if (!upstreamRes.ok) errText = await upstreamRes.text();
    } else {
      ({ res: upstreamRes, errText } = await fetchUpstreamWithRetry(first, undefined, {
        retries: tryNext ? 0 : 2,
        onAuthRefresh: async () => {
          const fresh = await ctx.getCredential(account, true).catch(() => null);
          return fresh ? build(fresh.token) : null;
        },
      }));
    }
  } catch (e: any) {
    if (tryNext) return false;
    sendJson(ctx.res, 502, { error: { message: `upstream request failed: ${e?.message || e}`, type: 'upstream_error' } });
    return true;
  }
  noteUpstreamResult(account, provider, upstreamRes.status, upstreamRes.headers, errText);
  if (tryNext && (upstreamRes.status === 429 || upstreamRes.status >= 500)) {
    dlog(`[asx-gateway] media ${model} on ${account}: HTTP ${upstreamRes.status} — trying next account`);
    return false;
  }
  ctx.stats.recordRequest({
    account, provider, model, source: 'media', stream: false,
    status: upstreamRes.ok && errText == null ? 'ok' : 'upstream_error', httpStatus: upstreamRes.status,
    durationMs: Date.now() - started, ...(errText ? { error: errText.slice(0, 300) } : {}),
  });
  if (errText != null) {
    ctx.res.writeHead(upstreamRes.status, { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' });
    ctx.res.end(errText);
    return true;
  }
  if (transform && (upstreamRes.headers.get('content-type') || '').includes('json')) {
    const j = await upstreamRes.json().catch(() => null);
    sendJson(ctx.res, upstreamRes.status, j == null ? {} : transform(j));
    return true;
  }
  await pipeUpstreamResponse(upstreamRes, ctx.res, () => false);
  return true;
}

/** Try each account of a provider in order until one answers (429/5xx fail over). */
async function forwardAcross(
  ctx: MediaContext,
  provider: string,
  accept: (c: Cred) => boolean,
  model: string,
  build: (token: string) => { url: string; headers: Record<string, string>; body: string | Uint8Array; method?: string },
  transform?: (j: any, account: string) => any,
): Promise<boolean> {
  const candidates: string[] = [];
  for (const account of accountsFor(provider, ctx.headerProfile, ctx.opts.listAccounts)) {
    const cred = await ctx.getCredential(account).catch(() => null);
    if (cred && accept(cred)) candidates.push(account);
  }
  for (let i = 0; i < candidates.length; i++) {
    const account = candidates[i];
    if (await forward(ctx, account, provider, model, build, transform ? (j) => transform(j, account) : undefined, i < candidates.length - 1)) return true;
  }
  return false;
}

// --- images -------------------------------------------------------------------

const CODEX_IMAGE_MODELS = new Set(['gpt-image-1.5', 'gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']);
const XAI_IMAGE_MODELS = new Set(['grok-imagine-image', 'grok-imagine-image-quality', 'grok-imagine-image-2.0']);
const IMAGE_ONLY = /^(?:(?:xai|x-ai|grok)\/)?(gpt-image-|grok-imagine-)/i;

export function isImageOnlyModel(model: string): boolean {
  return IMAGE_ONLY.test(model || '');
}

function imageBaseModel(model: string): string {
  return String(model || 'gpt-image-2').trim().replace(/^(xai|x-ai|grok)\//i, '').toLowerCase();
}

/** multipart/form-data edit → JSON with data-URL images (CLIProxyAPI does the same). */
async function imageRequestJson(req: http.IncomingMessage, raw: Buffer): Promise<any> {
  const ct = String(req.headers['content-type'] || '');
  if (!/multipart\/form-data/i.test(ct)) return raw.length ? JSON.parse(raw.toString('utf8')) : {};
  const form = await new Response(new Uint8Array(raw), { headers: { 'content-type': ct } }).formData();
  const out: any = {};
  const images: any[] = [];
  for (const [k, v] of form.entries()) {
    if (typeof v === 'string') {
      if (k === 'n' || k === 'output_compression' || k === 'partial_images') out[k] = Number(v);
      else if (k === 'stream') out[k] = v === 'true';
      else out[k] = v;
      continue;
    }
    const buf = Buffer.from(await v.arrayBuffer());
    const url = `data:${v.type || 'image/png'};base64,${buf.toString('base64')}`;
    if (k === 'mask') out.mask = { image_url: url };
    else images.push({ image_url: url });
  }
  if (images.length) out.images = images;
  return out;
}

async function handleImages(ctx: MediaContext, kind: 'generations' | 'edits'): Promise<void> {
  const raw = await readRaw(ctx.req);
  let body: any;
  try { body = await imageRequestJson(ctx.req, raw); } catch (e: any) {
    sendJson(ctx.res, 400, { error: { message: `invalid image request: ${e?.message || e}`, type: 'invalid_request_error' } });
    return;
  }
  const model = imageBaseModel(body.model);
  if (XAI_IMAGE_MODELS.has(model)) {
    const xbody: any = { ...body, model };
    // xAI takes a single `image` reference for edits.
    if (kind === 'edits' && Array.isArray(xbody.images) && xbody.images[0] && !xbody.image) {
      xbody.image = { url: xbody.images[0].image_url, type: 'image_url' };
      delete xbody.images;
    }
    const done = await forwardAcross(ctx, 'grok', () => true, model, (token) => {
      const { base, headers } = xaiBase(token, model);
      return { url: `${base}/images/${kind}`, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(xbody) };
    });
    if (!done) unsupported(ctx.res, `/v1/images/${kind} with ${model}`, 'grok');
    return;
  }
  if (!CODEX_IMAGE_MODELS.has(model)) {
    sendJson(ctx.res, 400, { error: { message: `unsupported image model ${body.model}`, type: 'invalid_request_error', param: 'model' } });
    return;
  }
  const cbody = { ...body, model };
  const done = await forwardAcross(ctx, 'codex', () => true, model, (token) => ({
    url: `${CODEX_BASE}/images/${kind}`,
    headers: codexHeaders(token, { 'content-type': 'application/json', accept: cbody.stream ? 'text/event-stream' : 'application/json' }),
    body: JSON.stringify(cbody),
  }));
  if (!done) unsupported(ctx.res, `/v1/images/${kind}`, 'codex');
}

// --- videos -------------------------------------------------------------------

const videoOwners = new Map<string, { account: string; expires: number; model: string }>();
const VIDEO_TTL_MS = 3 * 3_600_000;

function videoModel(model: string | undefined): string {
  const m = String(model || 'grok-imagine-video').replace(/^(xai|x-ai|grok)\//i, '').toLowerCase();
  return /^sora-2/.test(m) ? 'grok-imagine-video' : m;
}

function openAIVideoStatus(s: string | undefined): string {
  switch ((s || '').toLowerCase()) {
    case 'done': case 'completed': case 'succeeded': return 'completed';
    case 'failed': case 'expired': case 'error': return 'failed';
    case 'pending': case 'queued': return 'queued';
    default: return 'in_progress';
  }
}

async function videoAccount(ctx: MediaContext, id?: string): Promise<string | undefined> {
  if (id) {
    const owner = videoOwners.get(id);
    if (owner && owner.expires > Date.now()) return owner.account;
  }
  return accountsFor('grok', ctx.headerProfile, ctx.opts.listAccounts)[0];
}

async function handleVideoCreate(ctx: MediaContext, endpoint: 'generations' | 'edits' | 'extensions', openaiShape: boolean): Promise<void> {
  const raw = await readRaw(ctx.req);
  let body: any = {};
  try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch {
    sendJson(ctx.res, 400, { error: { message: 'invalid JSON body', type: 'invalid_request_error' } });
    return;
  }
  const model = videoModel(body.model);
  const account = await videoAccount(ctx);
  if (!account) { unsupported(ctx.res, '/v1/videos', 'grok'); return; }
  const xbody = { ...body, model };
  // OpenAI's `seconds` is xAI's `duration` (xAI rejects both together).
  if (xbody.seconds != null) {
    if (xbody.duration == null) xbody.duration = Number(xbody.seconds);
    delete xbody.seconds;
  }
  await forward(ctx, account, 'grok', model, (token) => {
    const { base, headers } = xaiBase(token, model);
    return { url: `${base}/videos/${endpoint}`, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(xbody) };
  }, (j) => {
    const id = j?.request_id || j?.id;
    if (id) videoOwners.set(String(id), { account, model, expires: Date.now() + VIDEO_TTL_MS });
    if (!openaiShape) return j;
    return { object: 'video', id, status: 'queued', progress: 0, model, created_at: Math.floor(Date.now() / 1000), seconds: String(body.seconds ?? body.duration ?? ''), size: body.size ?? null };
  });
}

async function handleVideoRetrieve(ctx: MediaContext, id: string, openaiShape: boolean): Promise<void> {
  const account = await videoAccount(ctx, id);
  if (!account) { unsupported(ctx.res, '/v1/videos', 'grok'); return; }
  const model = videoOwners.get(id)?.model || 'grok-imagine-video';
  await forward(ctx, account, 'grok', model, (token) => {
    const { base, headers } = xaiBase(token, model);
    return { url: `${base}/videos/${encodeURIComponent(id)}`, headers, body: '', method: 'GET' };
  }, (j) => {
    if (!openaiShape) return j;
    const status = openAIVideoStatus(j?.status);
    return {
      object: 'video', id, status, model,
      progress: status === 'completed' ? 100 : Number(j?.progress) || 0,
      ...(j?.video?.url ? { url: j.video.url } : {}),
      ...(j?.video?.duration ? { seconds: String(j.video.duration) } : {}),
      ...(status === 'failed' ? { error: { message: j?.error?.message || j?.status || 'failed' } } : {}),
    };
  });
}

async function handleVideoContent(ctx: MediaContext, id: string): Promise<void> {
  const account = await videoAccount(ctx, id);
  const cred = account ? await ctx.getCredential(account) : null;
  if (!account || !cred) { unsupported(ctx.res, '/openai/v1/videos/{id}/content', 'grok'); return; }
  const { base, headers } = xaiBase(cred.token, 'grok-imagine-video');
  const job = await fetch(`${base}/videos/${encodeURIComponent(id)}`, { headers });
  const j: any = await job.json().catch(() => ({}));
  const url = j?.video?.url;
  if (!job.ok || !url) {
    sendJson(ctx.res, job.ok ? 409 : job.status, { error: { message: job.ok ? 'video is not ready' : (j?.error?.message || 'video lookup failed'), type: 'invalid_request_error' } });
    return;
  }
  const media = await fetch(url);
  await pipeUpstreamResponse(media, ctx.res, () => false);
}

// --- Gemini interactions ------------------------------------------------------

async function handleInteractions(ctx: MediaContext): Promise<void> {
  const raw = await readRaw(ctx.req);
  let body: any = {};
  try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch {
    sendJson(ctx.res, 400, { error: { code: 400, message: 'invalid JSON body', status: 'INVALID_ARGUMENT' } });
    return;
  }
  if (!!body.model === !!body.agent) {
    sendJson(ctx.res, 400, { error: { code: 400, message: 'exactly one of model or agent is required', status: 'INVALID_ARGUMENT' } });
    return;
  }
  if (body.stream != null && typeof body.stream !== 'boolean') {
    sendJson(ctx.res, 400, { error: { code: 400, message: 'stream must be a boolean', status: 'INVALID_ARGUMENT' } });
    return;
  }
  if (typeof body.model === 'string') body.model = body.model.replace(/^models\//, '');
  // Interactions is a Gemini API surface; Code Assist OAuth accounts don't serve it.
  const qs = body.stream ? '?alt=sse' : '';
  const done = await forwardAcross(ctx, 'agy', (c) => !agyOAuthFromCred(c.token), body.model || body.agent, (token) => ({
    url: `${AGY_API_BASE}/v1beta/interactions${qs}`,
    headers: { 'Content-Type': 'application/json', ...agyAuthHeaders(token) },
    body: JSON.stringify(body),
  }));
  if (!done) unsupported(ctx.res, '/v1beta/interactions', 'Gemini API-key (agy)');
}

// --- realtime / live ----------------------------------------------------------

const clientSecrets = new Map<string, { account: string; model: string; expiresAt: number; session: any }>();

function mintClientSecret(account: string, model: string, session: any, lifetimeSec: number): { value: string; expiresAt: number } {
  const now = Date.now();
  for (const [k, v] of clientSecrets) if (v.expiresAt <= now) clientSecrets.delete(k);
  const value = `ek_${randomBytes(24).toString('hex')}`;
  const expiresAt = now + Math.min(7200, Math.max(10, lifetimeSec)) * 1000;
  clientSecrets.set(value, { account, model, expiresAt, session });
  return { value, expiresAt };
}

/** An `ek_…` bearer minted by this gateway (valid for /v1/realtime* without the API key). */
export function realtimeSecretAccount(req: Pick<http.IncomingMessage, 'headers'>, urlPath: string): string | undefined {
  if (!urlPath.startsWith('/v1/realtime') && !urlPath.startsWith('/v1/live')) return undefined;
  const auth = String(req.headers.authorization || '');
  const proto = String(req.headers['sec-websocket-protocol'] || '');
  const token = auth.match(/^bearer\s+(ek_\S+)$/i)?.[1]
    || proto.split(',').map((s) => s.trim()).find((p) => p.startsWith('openai-insecure-api-key.ek_'))?.slice('openai-insecure-api-key.'.length);
  if (!token) return undefined;
  const hit = clientSecrets.get(token);
  return hit && hit.expiresAt > Date.now() ? hit.account : undefined;
}

function liveModel(model: unknown): string {
  const m = typeof model === 'string' && model ? model : DEFAULT_LIVE_MODEL;
  return /^gpt-realtime/i.test(m) ? DEFAULT_LIVE_MODEL : m;
}

async function handleClientSecret(ctx: MediaContext, legacy: boolean): Promise<void> {
  const raw = await readRaw(ctx.req);
  let body: any = {};
  try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch {}
  const account = realtimeSecretAccount(ctx.req, ctx.urlPath) || accountsFor('codex', ctx.headerProfile, ctx.opts.listAccounts)[0];
  if (!account) { unsupported(ctx.res, '/v1/realtime', 'codex'); return; }
  const session = legacy ? body : (body.session ?? {});
  const model = liveModel(session.model ?? body.model);
  const lifetime = Number(body.expires_after?.seconds) || 600;
  const { value, expiresAt } = mintClientSecret(account, model, session, lifetime);
  const expires_at = Math.floor(expiresAt / 1000);
  if (legacy) {
    sendJson(ctx.res, 200, { id: `sess_${randomBytes(12).toString('hex')}`, object: 'realtime.session', model, expires_at, client_secret: { value, expires_at } });
  } else {
    sendJson(ctx.res, 200, { value, expires_at, session: { type: 'realtime', ...session, model } });
  }
}

const LIVE_HEADERS = ['openai-alpha', 'x-session-id', 'session-id', 'thread-id', 'originator', 'openai-safety-identifier', 'openai-organization', 'openai-project', 'x-oai-attestation'];

function callIdFromLocation(loc: string | null): string | undefined {
  if (!loc) return undefined;
  try {
    const u = new URL(loc, 'https://chatgpt.com');
    return u.searchParams.get('call_id') || u.pathname.split('/').filter(Boolean).pop();
  } catch {
    return undefined;
  }
}

async function handleRealtimeCall(ctx: MediaContext): Promise<void> {
  const raw = await readRaw(ctx.req);
  const account = realtimeSecretAccount(ctx.req, ctx.urlPath) || accountsFor('codex', ctx.headerProfile, ctx.opts.listAccounts)[0];
  const cred = account ? await ctx.getCredential(account) : null;
  if (!account || !cred) { unsupported(ctx.res, ctx.urlPath, 'codex'); return; }
  const extra: Record<string, string> = { 'content-type': String(ctx.req.headers['content-type'] || 'application/sdp') };
  for (const h of LIVE_HEADERS) { const v = ctx.req.headers[h]; if (typeof v === 'string' && v) extra[h] = v; }
  const started = Date.now();
  const up = await fetch(REALTIME_CALLS_URL, { method: 'POST', headers: codexHeaders(cred.token, extra), body: new Uint8Array(raw) });
  noteUpstreamResult(account, 'codex', up.status, up.headers);
  ctx.stats.recordRequest({ account, provider: 'codex', model: DEFAULT_LIVE_MODEL, source: 'realtime', stream: false, status: up.ok ? 'ok' : 'upstream_error', httpStatus: up.status, durationMs: Date.now() - started });
  const headers: Record<string, string> = {};
  for (const h of ['content-type', 'retry-after', 'x-request-id', 'openai-request-id']) { const v = up.headers.get(h); if (v) headers[h] = v; }
  const callId = callIdFromLocation(up.headers.get('location'));
  if (callId) headers.location = ctx.urlPath.startsWith('/v1/live') ? `/v1/live/${callId}` : `/v1/realtime/calls/${callId}`;
  ctx.res.writeHead(up.status, headers);
  ctx.res.end(Buffer.from(await up.arrayBuffer()));
}

async function handleHangup(ctx: MediaContext, callId: string): Promise<void> {
  await readRaw(ctx.req);
  const account = realtimeSecretAccount(ctx.req, ctx.urlPath) || accountsFor('codex', ctx.headerProfile, ctx.opts.listAccounts)[0];
  const cred = account ? await ctx.getCredential(account) : null;
  if (!account || !cred) { unsupported(ctx.res, ctx.urlPath, 'codex'); return; }
  const up = await fetch(`${CODEX_BASE}/realtime/calls/${encodeURIComponent(callId)}/hangup`, { method: 'POST', headers: codexHeaders(cred.token) });
  ctx.res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json' });
  ctx.res.end(Buffer.from(await up.arrayBuffer()));
}

function realtimeNotSupported(res: http.ServerResponse, what: string): void {
  sendJson(res, 501, { error: { message: `${what} is not supported`, type: 'invalid_request_error', param: null, code: 'realtime_capability_not_supported' } });
}

/** Upstream websocket URL for a realtime upgrade path, or undefined when not realtime. */
export function realtimeUpstreamUrl(urlPath: string, rawUrl: string): string | undefined {
  const q = new URL(rawUrl || '/', 'http://127.0.0.1').searchParams;
  const wsBase = CODEX_BASE.replace(/^https:/, 'wss:');
  let m: RegExpMatchArray | null;
  if ((m = urlPath.match(/^\/v1\/realtime\/calls\/([^/]+)\/?$/))) return `${wsBase}/realtime/calls/${encodeURIComponent(m[1])}`;
  if ((m = urlPath.match(/^\/v1\/live\/([^/]+)\/?$/))) return `${wsBase}/live/${encodeURIComponent(m[1])}`;
  if (/^\/v1\/realtime\/?$/.test(urlPath)) {
    const callId = q.get('call_id');
    if (callId) return `${wsBase}/realtime?intent=quicksilver&call_id=${encodeURIComponent(callId)}`;
    // api.openai.com serves the public realtime models; gpt-live-1-codex is
    // only valid on the ChatGPT call / sideband surface.
    return `${OPENAI_REALTIME_WS}?model=${encodeURIComponent(q.get('model') || 'gpt-realtime')}`;
  }
  return undefined;
}

function relay(client: ClientWebSocket, upstream: UpstreamWebSocket): void {
  const pending: Array<string | Buffer> = [];
  upstream.binaryType = 'arraybuffer';
  upstream.addEventListener('open', () => { for (const m of pending.splice(0)) upstream.send(m); });
  upstream.addEventListener('message', (e: any) => {
    const d = e.data;
    if (typeof d === 'string') client.send(d);
    else client.send(Buffer.from(d as ArrayBuffer), { binary: true });
  });
  upstream.addEventListener('close', (e: any) => { try { client.close(e.code >= 1000 && e.code < 5000 && e.code !== 1005 && e.code !== 1006 ? e.code : 1011, String(e.reason || '').slice(0, 120)); } catch {} });
  upstream.addEventListener('error', () => { try { client.close(1011, 'upstream error'); } catch {} });
  client.on('message', (data, binary) => {
    const payload = binary ? (Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)) : data.toString();
    if (upstream.readyState === UpstreamWebSocket.OPEN) upstream.send(payload);
    else pending.push(payload);
  });
  client.on('close', () => { try { upstream.close(); } catch {} });
}

async function handleRealtimeUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, deps: WebsocketDeps): Promise<boolean> {
  const rawUrl = req.url || '/';
  const urlPath = rawUrl.split('?')[0];
  const target = realtimeUpstreamUrl(urlPath, rawUrl);
  if (!target) return false;
  const headerProfile = typeof req.headers['x-asx-profile'] === 'string' ? req.headers['x-asx-profile'] : undefined;
  const account = realtimeSecretAccount(req, urlPath) || accountsFor('codex', headerProfile, deps.listAccounts)[0];
  const cred = account ? await deps.getCredential(account) : null;
  if (!account || !cred) {
    rejectUpgrade(socket, 400, 'Bad Request', JSON.stringify({ error: { message: 'realtime requires a codex account', code: 'unsupported_backend' } }));
    return true;
  }
  const headers = codexHeaders(cred.token);
  for (const h of LIVE_HEADERS) { const v = req.headers[h]; if (typeof v === 'string' && v) headers[h] = v; }
  dlog(`[asx-gateway] realtime websocket ${urlPath} → ${target.replace(/\?.*/, '')} (${account})`);
  const upstream = new UpstreamWebSocket(target, { headers } as any);
  const client = await acceptWebSocket(req, socket, head);
  relay(client, upstream);
  return true;
}

registerUpgradeHandler(handleRealtimeUpgrade);

// --- dispatch -----------------------------------------------------------------

export async function tryHandleMedia(ctx: MediaContext): Promise<boolean> {
  const { req, res, urlPath } = ctx;
  const method = req.method || 'GET';
  let m: RegExpMatchArray | null;

  if (method === 'POST' && (m = urlPath.match(/^\/(?:v1\/)?images\/(generations|edits)\/?$/))) {
    await handleImages(ctx, m[1] as 'generations' | 'edits');
    return true;
  }

  if (method === 'POST' && /^\/(?:openai\/)?v1\/videos\/?$/.test(urlPath)) {
    await handleVideoCreate(ctx, 'generations', true);
    return true;
  }
  if (method === 'POST' && (m = urlPath.match(/^\/v1\/videos\/(generations|edits|extensions)\/?$/))) {
    await handleVideoCreate(ctx, m[1] as 'generations' | 'edits' | 'extensions', false);
    return true;
  }
  if (method === 'GET' && (m = urlPath.match(/^\/openai\/v1\/videos\/([^/]+)\/content\/?$/))) {
    await handleVideoContent(ctx, decodeURIComponent(m[1]));
    return true;
  }
  if (method === 'GET' && (m = urlPath.match(/^\/(openai\/)?v1\/videos\/([^/]+)\/?$/))) {
    await handleVideoRetrieve(ctx, decodeURIComponent(m[2]), !!m[1]);
    return true;
  }

  if (method === 'POST' && /^\/v1beta\/interactions\/?$/.test(urlPath)) {
    await handleInteractions(ctx);
    return true;
  }

  if (method === 'POST' && /^\/v1\/realtime\/client_secrets\/?$/.test(urlPath)) { await handleClientSecret(ctx, false); return true; }
  if (method === 'POST' && /^\/v1\/realtime\/sessions\/?$/.test(urlPath)) { await handleClientSecret(ctx, true); return true; }
  if (method === 'POST' && (/^\/v1\/realtime(\/calls)?\/?$/.test(urlPath) || /^\/v1\/live\/?$/.test(urlPath))) {
    await handleRealtimeCall(ctx);
    return true;
  }
  if (method === 'POST' && (m = urlPath.match(/^\/v1\/realtime\/calls\/([^/]+)\/hangup\/?$/))) {
    await handleHangup(ctx, decodeURIComponent(m[1]));
    return true;
  }
  if (/^\/v1\/realtime\/(transcription_sessions|translations)/.test(urlPath)) { realtimeNotSupported(res, urlPath); return true; }
  if (method === 'POST' && /^\/v1\/realtime\/calls\/[^/]+\/(accept|reject|refer)\/?$/.test(urlPath)) { realtimeNotSupported(res, 'SIP call control'); return true; }
  return false;
}
