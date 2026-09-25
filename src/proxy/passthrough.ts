// Same-schema passthrough: when the agent's request wire and the backend's upstream
// wire share a family, the proxy rewrites only auth + model (+ URL for agy) and pipes
// the upstream response bytes straight back — no COMMON transcode, no loss.
//
//   agent wire ──rewrite auth/model──▶ upstream wire (body + stream preserved)
//
// Cross-family requests still take the COMMON path in server.ts / gateway/server.ts.
import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { WireFamily } from './wire-family.js';
import type { CommonUsage } from './types.js';
import { anthropicUsage, chatUsage, geminiUsage, responsesUsage } from './usage-events.js';
import { wireFamilyForProvider } from './wire-family.js';
import { canonicalModelProvider, resolveChoice } from './models.js';
import {
  CLAUDE_API_BASE,
  CLAUDE_CLI_USER_AGENT,
  CLAUDE_CODE_ID,
  claudeBillingBlockText,
  claudeMetadataUserId,
  claudeSessionIdForMessages,
  claudeTokenFromCred,
  stripClaudeThinkingForForcedTools,
  stripSynthesizedSearchBlocks,
} from './adapters/claude.js';
import { CODEX_URL, codexAuthFromCred } from './adapters/codex.js';
import { AGY_API_BASE, agyAuthHeaders } from './adapters/agy.js';
import {
  AGY_CODEASSIST_BASE,
  agyCodeAssistHeaders,
  agyOAuthFromCred,
  agyProjectForCred,
  wrapCodeAssistRequest,
} from './agy-codeassist.js';
import { grokUpstream } from './adapters/grok.js';
import { ZAI_URL } from './adapters/zai.js';
import { dlog } from '../utils/log.js';

export interface PassthroughRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  // Upstream wraps every SSE data payload as {"<key>": {...}} (Code Assist
  // v1internal). pipeUpstreamResponse unwraps it so the agent sees its own wire.
  unwrapDataKey?: string;
}

export interface RewriteInput {
  path: string;          // request path (no query)
  body: any;             // parsed JSON body — model is rewritten in a copy, original untouched
  cred: string;          // stored backend credential
  model: string;         // resolved upstream model id (gateway route.realModel / resolveChoice)
  agentHeaders?: http.IncomingHttpHeaders;
}

/**
 * Build the upstream call for a same-family request. Returns undefined when the body or
 * credential can't be rewritten safely — callers fall back to the COMMON path.
 */
export function rewritePassthrough(targetProvider: string, input: RewriteInput): PassthroughRequest | undefined {
  const provider = canonicalModelProvider(targetProvider);
  const family: WireFamily = wireFamilyForProvider(provider);
  try {
    // Secondary-wire passthroughs: the provider's upstream also speaks the
    // request's wire even though it isn't the provider's primary family.
    if ((provider === 'grok' || provider === 'xai') && /\/responses\/?$/.test(input.path)) {
      return rewriteGrokResponses(input);
    }
    switch (family) {
      case 'messages': return rewriteClaude(input);
      case 'responses': return rewriteCodex(input);
      case 'generateContent': return rewriteAgy(input);
      case 'chat-completions': return rewriteChat(provider, input);
      default: return undefined;
    }
  } catch (e: any) {
    dlog(`[asx-proxy] passthrough rewrite failed for ${provider}: ${e?.message || e} — falling back to COMMON`);
    return undefined;
  }
}

// --- Anthropic Messages -------------------------------------------------------
// Body is preserved verbatim except `model` — thinking blocks, signatures, images,
// native tools and provider fields all ride through untouched.
function rewriteClaude({ path, body, cred, model, agentHeaders }: RewriteInput): PassthroughRequest {
  const isCountTokens = /\/(v1\/)?messages\/count_tokens\/?$/.test(path);
  const url = `${CLAUDE_API_BASE}${isCountTokens ? '/v1/messages/count_tokens' : '/v1/messages'}?beta=true`;
  // Merge the agent's beta list with the OAuth-required entries so feature betas
  // (interleaved-thinking, context-1m, ...) survive while auth keeps working.
  const agentBeta = String(agentHeaders?.['anthropic-beta'] || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const beta = [...new Set(['claude-code-20250219', 'oauth-2025-04-20', ...agentBeta])].join(',');
  // Forward the client-fingerprint headers a real Claude Code sends (openclaude
  // client.ts: x-app, X-Claude-Code-Session-Id, x-stainless-*, x-client-request-id).
  const fwd: Record<string, string> = {};
  for (const [k, v] of Object.entries(agentHeaders || {})) {
    if (typeof v !== 'string') continue;
    const lk = k.toLowerCase();
    if (lk === 'x-app' || lk === 'x-claude-code-session-id' || lk === 'x-client-request-id' || lk.startsWith('x-stainless-')) {
      fwd[lk] = v;
    }
  }
  // The session id in metadata.user_id must match the header the real client sends.
  const sessionId = fwd['x-claude-code-session-id'] || claudeSessionIdForMessages(body?.messages);
  fwd['x-claude-code-session-id'] = sessionId;
  const cleaned = body?.messages ? { ...body, messages: stripSynthesizedSearchBlocks(body.messages) } : body;
  const rewritten = stripClaudeThinkingForForcedTools(withClaudeCodeIdentity(cleaned, cred, sessionId));
  return {
    url,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${claudeTokenFromCred(cred)}`,
      'anthropic-version': String(agentHeaders?.['anthropic-version'] || '2023-06-01'),
      'anthropic-beta': beta,
      'anthropic-dangerous-direct-browser-access': 'true',
      'User-Agent': String(agentHeaders?.['user-agent'] || CLAUDE_CLI_USER_AGENT),
      ...fwd,
    },
    body: JSON.stringify({ ...rewritten, model }),
  };
}

/**
 * Claude Code OAuth rate-limits / 429s requests that omit the identity system block.
 * The head mirrors the real client (openclaude constants/system.ts): an
 * x-anthropic-billing-header block first, then the identity text block carrying
 * cache_control:ephemeral (the prompt-cache breakpoint). metadata.user_id gets a
 * synthesized {device_id, account_uuid, session_id} JSON string unless the caller
 * already sent one.
 */
function withClaudeCodeIdentity(body: any, cred: string, sessionId: string): any {
  const sys = body?.system;
  const blocks: any[] = typeof sys === 'string'
    ? (sys ? [{ type: 'text', text: sys }] : [])
    : Array.isArray(sys) ? [...sys] : [];
  const texts = blocks.map((b: any) => (typeof b === 'string' ? b : b?.text || ''));
  const head: any[] = [];
  if (!texts.some((t: string) => String(t).startsWith('x-anthropic-billing-header'))) {
    head.push({ type: 'text', text: claudeBillingBlockText(body?.messages) });
  }
  if (!texts.some((t: string) => String(t).includes('Claude Code'))) {
    head.push({ type: 'text', text: CLAUDE_CODE_ID, cache_control: { type: 'ephemeral' } });
  }
  const next: any = { ...body, system: [...head, ...blocks] };
  const meta = next.metadata && typeof next.metadata === 'object' ? next.metadata : {};
  if (!meta.user_id) next.metadata = { ...meta, user_id: claudeMetadataUserId(cred, sessionId) };
  return next;
}

// --- ChatGPT Responses --------------------------------------------------------
// Turn/session continuity headers Codex CLI sends and the upstream honors
// (mirrors CLIProxyAPI applyCodexHeadersFromSources). Forwarded only when the
// agent sent a non-empty value.
const CODEX_FORWARD_HEADERS = [
  'conversation_id',
  'x-codex-turn-state',
  'x-codex-turn-metadata',
  'x-codex-beta-features',
  'version',
  'x-client-request-id',
  'x-responsesapi-include-timing-metrics',
] as const;

function rewriteCodex({ body, cred, model, agentHeaders }: RewriteInput): PassthroughRequest | undefined {
  // ChatGPT Codex only streams. Non-stream clients fall back to COMMON (forces
  // stream:true upstream and accumulates a JSON response).
  if (body?.stream === false) return undefined;
  const { token, account } = codexAuthFromCred(cred);
  const fwd = (name: string): string | undefined => {
    const v = agentHeaders?.[name];
    const s = Array.isArray(v) ? v[0] : v;
    return s ? String(s) : undefined;
  };
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'OpenAI-Beta': 'responses=experimental',
    originator: fwd('originator') || 'codex_cli_rs',
    'content-type': 'application/json',
    accept: fwd('accept') || 'text/event-stream',
    session_id: fwd('session_id') || randomUUID(),
  };
  // Agent's account header wins, else the credential's account; omitted entirely
  // when neither exists (an empty '' account id is worse than absent).
  const accountId = fwd('chatgpt-account-id') || account;
  if (accountId) headers['chatgpt-account-id'] = accountId;
  for (const name of CODEX_FORWARD_HEADERS) {
    const v = fwd(name);
    if (v) headers[name] = v;
  }
  return {
    url: CODEX_URL,
    headers,
    // Subscription endpoint requires store:false + stream:true.
    body: JSON.stringify({ ...body, model, store: false, stream: true }),
  };
}

// --- Gemini generateContent ---------------------------------------------------
// The model lives in the URL path (/v1beta/models/<id>:<action>), so the rewrite
// targets the path segment rather than a body field.
function rewriteAgy({ path, body, cred, model }: RewriteInput): PassthroughRequest | undefined {
  const m = path.match(/\/models\/[^/:]+:(streamGenerateContent|generateContent)/);
  if (!m) return undefined;
  const action = m[1];
  // Same catalog → wire id mapping the COMMON agy backend applies; Code Assist
  // 404s on catalog ids like `gemini-3.6-flash`.
  model = resolveChoice('agy', model).model;
  const oauth = agyOAuthFromCred(cred);
  if (oauth) {
    // Antigravity OAuth → Code Assist v1internal: the request body rides inside
    // an envelope and stream chunks come back as {"response": {...}}. The pipe
    // unwraps them so the agent still sees a native generateContent stream —
    // thoughtSignature / inlineData / native tools survive byte-for-byte.
    // Non-stream generateContent has no envelope benefit → COMMON handles it.
    if (action !== 'streamGenerateContent') return undefined;
    return {
      url: `${AGY_CODEASSIST_BASE}/v1internal:streamGenerateContent?alt=sse`,
      headers: agyCodeAssistHeaders(oauth.accessToken),
      body: JSON.stringify(wrapCodeAssistRequest(model, body, agyProjectForCred(cred))),
      unwrapDataKey: 'response',
    };
  }
  const qs = action === 'streamGenerateContent' ? '?alt=sse' : '';
  return {
    url: `${AGY_API_BASE}/v1beta/models/${encodeURIComponent(model)}:${action}${qs}`,
    headers: { 'Content-Type': 'application/json', ...agyAuthHeaders(cred) },
    body: JSON.stringify(body),
  };
}

// --- Chat Completions (grok / zai) --------------------------------------------
function applyChatEffort(body: any, model: string, provider: string): any {
  const choice = resolveChoice(provider, model);
  const next = { ...body, model: choice.model };
  const effort = body.reasoning_effort || body.reasoning?.effort || choice.effort;
  if (effort && next.reasoning_effort == null) next.reasoning_effort = effort;
  return next;
}

function rewriteChat(provider: string, { body, cred, model }: RewriteInput): PassthroughRequest {
  const next = applyChatEffort(body, model, provider);
  if (provider === 'zai') {
    // GLM-5.x streams reasoning_content first and may never emit `content` unless
    // thinking is off. Same-family grok/cursor agents expect visible tokens.
    if (next.thinking == null) next.thinking = { type: 'disabled' };
    return {
      url: ZAI_URL,
      headers: {
        Authorization: `Bearer ${cred}`,
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US,en',
      },
      body: JSON.stringify(next),
    };
  }
  // grok — the backend's upstream resolver picks OIDC (cli-chat-proxy) vs api.x.ai.
  const up = grokUpstream(cred, next.model);
  return { url: up.url, headers: up.headers, body: JSON.stringify(next) };
}

/**
 * Grok's secondary surface: the CLI's server-side web_search tool posts the
 * OpenAI Responses wire to {base}/v1/responses on cli-chat-proxy (or api.x.ai).
 * Same auth headers as chat completions; only the path and model differ.
 */
function rewriteGrokResponses({ body, cred, model }: RewriteInput): PassthroughRequest {
  const choice = resolveChoice('grok', model);
  const up = grokUpstream(cred, choice.model);
  const url = up.url.replace(/\/chat\/completions$/, '/responses');
  return { url, headers: up.headers, body: JSON.stringify({ ...body, model: choice.model }) };
}

/**
 * Extract one usage report from a parsed upstream payload on the given wire.
 * Shapes mirror the COMMON backend parsers (usage-events.ts).
 */
export function sniffUsage(family: WireFamily, j: any): CommonUsage | null {
  if (!j || typeof j !== 'object') return null;
  switch (family) {
    case 'messages':
      if (j.usage && typeof j.usage === 'object' && (j.type === 'message' || j.type == null)) {
        // Non-stream Message object: top-level usage like message_start's.
        return anthropicUsage({ type: 'message_start', message: { usage: j.usage } });
      }
      return anthropicUsage(j);
    case 'responses':
      if (j.type === 'response' && j.usage) return responsesUsage({ type: 'response.completed', response: j });
      return responsesUsage(j);
    case 'generateContent':
      return geminiUsage(j.usageMetadata ?? j.usage_metadata ?? j.response?.usageMetadata);
    case 'chat-completions':
      return chatUsage(j.usage);
    default:
      return null;
  }
}

export interface PipeOptions {
  /** Upstream wire family — enables token-usage sniffing while piping. */
  family?: WireFamily;
  /** Called for every usage report seen (callers merge; never throws into the pipe). */
  onUsage?: (u: CommonUsage) => void;
  /** Application errors can arrive inside a successful HTTP/SSE response. */
  onError?: () => void;
  /** Unwrap `data: {"<key>": {...}}` envelopes so the client sees the inner payload. */
  unwrapDataKey?: string;
  /** SSE only: write `: keep-alive` after this much idle time (0/undefined = off). */
  keepaliveMs?: number;
  /** Re-frame an SSE body as a Gemini JSON array stream (client sent no alt=sse). */
  sseToJsonArray?: boolean;
  /** Max silence between upstream bytes before the pipe gives up (default ASX_PROXY_IDLE_TIMEOUT_MS / 300s). */
  idleTimeoutMs?: number;
}

function idleErrorFrame(family: WireFamily | undefined, message: string): string {
  const msg = `[asx-gateway] ${message}`;
  if (family === 'messages') return `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: msg } })}\n\n`;
  if (family === 'responses') return `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: msg } } })}\n\n`;
  if (family === 'generateContent') return `data: ${JSON.stringify({ error: { code: 503, message: msg, status: 'UNAVAILABLE' } })}\n\n`;
  return `data: ${JSON.stringify({ error: { message: msg, type: 'server_error', code: 'server_error' } })}\n\n`;
}

function pipeIdleMs(opts: PipeOptions): number {
  if (opts.idleTimeoutMs && opts.idleTimeoutMs > 0) return opts.idleTimeoutMs;
  const env = Number(process.env.ASX_PROXY_IDLE_TIMEOUT_MS);
  return Number.isFinite(env) && env > 0 ? env : 300_000;
}

/**
 * Pipe an upstream response straight to the client, preserving status, content-type,
 * and every body byte (SSE events, thinking signatures, everything). Honors downstream
 * backpressure and stops reading when the client disconnects.
 *
 * With `opts.family` the pipe also scans SSE `data:` lines (and small non-stream
 * JSON bodies) for token-usage reports and forwards them to `onUsage` — the bytes
 * on the wire are untouched, so this is stats-only observation.
 */
export async function pipeUpstreamResponse(
  upstreamRes: Response,
  res: http.ServerResponse,
  isClosed: () => boolean,
  opts: PipeOptions = {},
): Promise<void> {
  const headers: Record<string, string> = {};
  for (const h of ['content-type', 'cache-control', 'x-request-id']) {
    const v = upstreamRes.headers.get(h);
    if (v) headers[h] = v;
  }
  const toArray = opts.sseToJsonArray && upstreamRes.ok && (headers['content-type'] || '').includes('event-stream')
    ? createSseToJsonArray() : null;
  if (toArray) headers['content-type'] = 'application/json; charset=UTF-8';
  res.writeHead(upstreamRes.status, headers);
  const stream = upstreamRes.body;
  if (!stream) { res.end(); return; }
  const sniff = opts.family && opts.onUsage ? new UsageSniffer(opts.family, opts.onUsage, opts.onError) : null;
  const unwrap = opts.unwrapDataKey ? createSseUnwrapper(opts.unwrapDataKey) : null;
  const reader = stream.getReader();
  // Comment keepalive only at an SSE event boundary so it never splits a frame.
  let lastWriteAt = Date.now();
  let atBoundary = false;
  const keepaliveMs = opts.keepaliveMs && (headers['content-type'] || '').includes('event-stream') ? opts.keepaliveMs : 0;
  const keepalive = keepaliveMs > 0
    ? setInterval(() => {
        if (atBoundary && !isClosed() && Date.now() - lastWriteAt >= keepaliveMs) {
          try { res.write(': keep-alive\n\n'); lastWriteAt = Date.now(); } catch {}
        }
      }, Math.max(250, Math.min(keepaliveMs, 1000)))
    : undefined;
  // A stalled upstream (no bytes for the idle budget) must not hang the
  // harness turn forever: cancel and end the response so the client retries.
  const idleMs = pipeIdleMs(opts);
  const readNext = () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const idle = new Promise<'idle'>((resolve) => { timer = setTimeout(() => resolve('idle'), idleMs); (timer as any).unref?.(); });
    return Promise.race([reader.read(), idle]).finally(() => { if (timer) clearTimeout(timer); });
  };
  try {
    for (;;) {
      if (isClosed()) break;
      const r = await readNext();
      if (r === 'idle') {
        dlog(`[asx-proxy] passthrough upstream idle for ${Math.round(idleMs / 1000)}s — closing`);
        opts.onError?.();
        // End with the wire's own error frame so the harness retries the turn.
        if (!toArray) { try { res.write(idleErrorFrame(opts.family, `upstream stream idle for ${Math.round(idleMs / 1000)}s`)); } catch {} }
        break;
      }
      const { done, value } = r;
      if (done) break;
      if (value?.length) {
        const out = unwrap ? unwrap.push(value) : [Buffer.from(value)];
        for (const piece of out) {
          if (!piece.length) continue;
          if (sniff) sniff.push(piece);
          lastWriteAt = Date.now();
          atBoundary = !toArray && piece.length >= 2 && piece[piece.length - 1] === 0x0a && piece[piece.length - 2] === 0x0a;
          const outPiece = toArray ? toArray.push(piece) : piece;
          if (!outPiece.length) continue;
          if (!res.write(outPiece)) {
            // Resolve on close/error too: a client that vanished while
            // backpressured must not strand the pipe (and its upstream socket).
            await new Promise<void>((r) => {
              const done = () => { res.off?.('drain', done); res.off?.('close', done); res.off?.('error', done); r(); };
              res.once('drain', done); res.once('close', done); res.once('error', done);
            });
          }
        }
      }
    }
    if (unwrap) {
      for (const piece of unwrap.flush()) {
        if (!piece.length) continue;
        if (sniff) sniff.push(piece);
        res.write(toArray ? toArray.push(piece) : piece);
      }
    }
    if (toArray) res.write(toArray.end());
    sniff?.end();
  } finally {
    if (keepalive) clearInterval(keepalive);
    try { reader.releaseLock(); } catch {}
    try { await stream.cancel(); } catch {}
    try { res.end(); } catch {}
  }
}

/**
 * Gemini `streamGenerateContent` without `?alt=sse` answers a JSON array stream
 * (`[{…},\n{…}]`). Upstreams are always asked for SSE; this turns each
 * `data:` event back into an array element for such clients.
 */
export function createSseToJsonArray(): { push(chunk: Uint8Array | string): string; end(): string } {
  let pending = '';
  let count = 0;
  const take = (): string => {
    let out = '';
    let idx: number;
    while ((idx = pending.indexOf('\n\n')) >= 0) {
      const block = pending.slice(0, idx);
      pending = pending.slice(idx + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      out += (count++ === 0 ? '[' : ',\r\n') + data;
    }
    return out;
  };
  return {
    push(chunk) {
      pending += (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')).replace(/\r\n/g, '\n');
      return take();
    },
    end() {
      if (pending.trim()) pending += '\n\n';
      const out = take();
      return out + (count === 0 ? '[]' : ']');
    },
  };
}

/**
 * Line-buffered SSE rewriter for enveloped upstreams (Code Assist v1internal).
 * Each complete `data: {"<key>": {...}}` line becomes `data: <inner JSON>`;
 * anything else (comments, event: lines, error payloads, partial tails) passes
 * through untouched. Input may split mid-line — the tail is held until flush.
 */
export function createSseUnwrapper(key: string): {
  push(chunk: Uint8Array): Buffer[];
  flush(): Buffer[];
} {
  let pending = '';
  const transformLine = (line: string): string => {
    if (!line.startsWith('data:')) return line;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return line;
    try {
      const j = JSON.parse(payload);
      if (j && typeof j === 'object' && j[key] && typeof j[key] === 'object') {
        return `data: ${JSON.stringify(j[key])}`;
      }
    } catch {}
    return line;
  };
  const drain = (): Buffer[] => {
    // Code Assist frames events with CRLF; a lone "\r" left on the blank line
    // would glue two events together for strict (\n-only) SSE parsers.
    const lines = pending.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
    pending = lines.pop() ?? '';
    if (!lines.length) return [];
    return [Buffer.from(lines.map(transformLine).join('\n') + '\n', 'utf8')];
  };
  return {
    push(chunk: Uint8Array): Buffer[] {
      pending += Buffer.from(chunk).toString('utf8');
      if (pending.length > 1_048_576) {
        // Pathological line — emit verbatim rather than grow unbounded.
        const out = pending;
        pending = '';
        return [Buffer.from(out, 'utf8')];
      }
      return drain();
    },
    flush(): Buffer[] {
      if (!pending) return [];
      const out = transformLine(pending.endsWith('\r') ? pending.slice(0, -1) : pending);
      pending = '';
      return [Buffer.from(out, 'utf8')];
    },
  };
}

/**
 * Incremental SSE/JSON usage scanner for the passthrough pipe. Feeds on raw
 * bytes, emits parsed usage reports, never buffers more than a line (SSE) or
 * 1MB (small non-stream JSON bodies).
 */
export class UsageSniffer {
  private text = '';
  private jsonBuf: Uint8Array[] = [];
  private jsonBytes = 0;
  private streamLike: boolean | null = null;

  constructor(
    private readonly family: WireFamily,
    private readonly onUsage: (u: CommonUsage) => void,
    private readonly onError?: () => void,
  ) {}

  private emit(j: any): void {
    try {
      if (j?.error || j?.type === 'error' || j?.type === 'response.failed' || j?.response?.status === 'failed') {
        this.onError?.();
      }
      const u = sniffUsage(this.family, j);
      if (u) this.onUsage(u);
    } catch {}
  }

  push(chunk: Uint8Array): void {
    try {
      if (this.streamLike === null) {
        // First chunk decides: SSE scan vs whole-body JSON parse.
        // (Content-type is not trusted — some upstreams stream with a generic type.)
        const head = Buffer.from(chunk.subarray(0, Math.min(chunk.length, 2048))).toString('utf8');
        this.streamLike = /^\s*(event:|data:)/m.test(head);
      }
      if (!this.streamLike) {
        // Non-stream JSON body: buffer (bounded) and parse once at end().
        if (this.jsonBytes < 1_048_576) {
          this.jsonBuf.push(chunk);
          this.jsonBytes += chunk.length;
        }
        return;
      }
      this.text += Buffer.from(chunk).toString('utf8');
      if (this.text.length > 1_048_576) {
        // Pathological line — drop the buffer rather than grow unbounded.
        const cut = this.text.lastIndexOf('\n');
        this.text = cut >= 0 ? this.text.slice(cut + 1) : '';
        if (this.text.length > 1_048_576) this.text = '';
      }
      let idx: number;
      while ((idx = this.text.indexOf('\n')) >= 0) {
        const line = this.text.slice(0, idx).trim();
        this.text = this.text.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try { this.emit(JSON.parse(payload)); } catch {}
      }
    } catch {}
  }

  end(): void {
    try {
      if (this.streamLike === false && this.jsonBuf.length) {
        const body = Buffer.concat(this.jsonBuf).toString('utf8');
        try { this.emit(JSON.parse(body)); } catch {}
        this.jsonBuf = [];
      } else if (this.streamLike && this.text.trim()) {
        const line = this.text.trim();
        if (line.startsWith('data:')) {
          try { this.emit(JSON.parse(line.slice(5).trim())); } catch {}
        }
        this.text = '';
      }
    } catch {}
  }
}
