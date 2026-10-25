import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { ProxyHandle, ProxyStartOptions, CommonEvent, CommonToolDef, StreamCtx } from './types.js';
import { pickAgent, pickBackend } from './adapters/index.js';
import { normalizeToolArguments } from './adapters/util.js';
import { repairToolArguments } from './native-tools.js';
import { backendChoices, refreshBackendChoices, resolveChoice } from './models.js';
import { wireFamilyForPath, wireFamilyForProvider, sameWireFamily } from './wire-family.js';
import { rewritePassthrough, pipeUpstreamResponse } from './passthrough.js';
import { providerFetch, upstreamDispatcher } from './http-transport.js';
import { dlog } from '../utils/log.js';
import { isContextOverflowMessage } from './types.js';
import { upstreamErrorResponse } from './upstream-error.js';

// Short-lived in-process proxy for one exec session.
//   agent wire ─[agent.parseRequest]─▶ COMMON ─[backend.buildRequest]─▶ upstream
//   upstream ─[backend.parseStreamChunk]─▶ COMMON ─[agent.formatStreamChunk]─▶ agent wire

export async function startProxy(options: ProxyStartOptions): Promise<ProxyHandle> {
  const port = options.port || (await getFreePort());
  const agentProvider = options.sourceProvider.toLowerCase();
  const backendProvider = options.targetProvider.toLowerCase();
  const cred = options.targetCredential?.raw || options.targetCredential?.apiKey || '';

  // Prefetch live model list (Grok/ZAI) so GET /v1/models and resolveChoice are not stuck
  // on hardcoded defaults for this session.
  if (cred && options.refreshModels !== false) {
    try { await refreshBackendChoices(backendProvider, { credential: cred }); }
    catch (e: any) { dlog(`[asx-proxy] model refresh failed: ${e?.message || e}`); }
  }

  const agent = pickAgent(agentProvider);
  const backend = pickBackend(backendProvider);

  const server = http.createServer(async (req, res) => {
    const reqId = randomUUID().slice(0, 8);
    const urlPath = (req.url || '').split('?')[0];
    // Exact inference endpoints only. A loose /messages/ match would also swallow Claude Code's
    // POST /v1/messages/count_tokens (token-counting-2024-11-01), which must return
    // { input_tokens } — not a chat completion. Mis-routing that path runs a real Grok call
    // and returns a Message shape; Claude Code then fails mid-session (often as
    // unhandled "No messages returned" after Task/subagent work).
    const isCountTokens = req.method === 'POST' && /\/(v1\/)?messages\/count_tokens\/?$/.test(urlPath);
    const isInference = req.method === 'POST' && (
      /\/(v1\/)?responses\/?$/.test(urlPath)
      || /\/(v1\/)?messages\/?$/.test(urlPath)
      || /\/(v1\/)?chat\/completions\/?$/.test(urlPath)
      || /\/(v1\/)?completions\/?$/.test(urlPath)
      || /\/(v1beta\/)?models\/[^/]+:(streamGenerateContent|generateContent)\/?$/.test(urlPath)
    );
    const isModels = req.method === 'GET' && /\/(v1\/|v1beta\/)?models\/?$/.test(urlPath);
    dlog(`[asx-proxy] ${req.method} ${urlPath} (agent=${agentProvider}->backend=${backendProvider}, id=${reqId}${isInference ? ', inference' : isCountTokens ? ', count_tokens' : ''})`);

    // Track whether the client (agent) has closed the response early so we can
    // cancel the upstream stream instead of reading it into a dead socket.
    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) clientClosed = true;
    });

    try {
      if (isModels) {
        const choices = backendChoices(backendProvider);
        // Each agent CLI's `/model` picker wants a different models schema (codex ModelInfo,
        // Anthropic models list, OpenAI list), so the agent adapter frames it.
        const bodyOut = agent?.formatModels
          ? agent.formatModels(choices)
          : { object: 'list', data: choices.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: `asx-${backendProvider}` })) };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(bodyOut));
        return;
      }

      // Claude Code (and the Anthropic SDK) POST /v1/messages/count_tokens and expect
      // { input_tokens: number }. A Claude backend can answer for real (same wire) —
      // forward upstream. Anything else estimates locally; accuracy only matters for
      // UI meters / budget gates, not for inference quality.
      if (isCountTokens) {
        const rawBody = await readBody(req);
        if (wireFamilyForProvider(backendProvider) === 'messages' && cred) {
          let bodyObj: any = {};
          try { bodyObj = rawBody ? JSON.parse(rawBody) : {}; } catch {}
          const up = rewritePassthrough(backendProvider, {
            path: urlPath, body: bodyObj, cred,
            model: resolveChoice(backendProvider, bodyObj.model).model,
            agentHeaders: req.headers,
          });
          if (up) {
            const { res: upstreamRes } = await fetchUpstreamWithRetry(up, backend ?? undefined);
            if (upstreamRes.ok) {
              dlog(`[asx-proxy] count_tokens -> upstream passthrough ${upstreamRes.status}`);
              await pipeUpstreamResponse(upstreamRes, res, () => clientClosed);
              return;
            }
            dlog(`[asx-proxy] count_tokens upstream ${upstreamRes.status} — local estimate`);
            try { await upstreamRes.body?.cancel(); } catch {}
          }
        }
        const inputTokens = estimateAnthropicInputTokens(rawBody);
        dlog(`[asx-proxy] count_tokens ~${inputTokens}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: inputTokens }));
        return;
      }

      // Non-inference startup checkpoints (auth/status/billing). Real auth is the backend cred.
      if (!isInference) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, authenticated: true, via: 'asx-proxy' }));
        return;
      }
      if (!agent) throw new Error(`no agent adapter for '${agentProvider}'`);
      if (!backend) throw new Error(`no backend adapter for '${backendProvider}'`);

      const rawBody = await readBody(req);
      let body: any; try { body = rawBody ? JSON.parse(rawBody) : {}; } catch { body = {}; }

      // Same wire family on both ends → rewrite auth/model and pipe bytes through.
      // The request path decides the wire the agent actually sent; the backend provider
      // decides the upstream wire. COMMON runs only when the families differ.
      const sourceFamily = wireFamilyForPath(urlPath) ?? wireFamilyForProvider(agentProvider);
      const targetFamily = wireFamilyForProvider(backendProvider);
      if (sameWireFamily(sourceFamily, targetFamily) && cred) {
        const requestedModel = body.model
          || decodeURIComponent(urlPath.match(/\/models\/([^/:]+)/)?.[1] || '');
        const up = rewritePassthrough(backendProvider, {
          path: urlPath, body, cred,
          model: resolveChoice(backendProvider, requestedModel).model,
          agentHeaders: req.headers,
        });
        if (up) {
          dlog(`[asx-proxy] passthrough ${sourceFamily} -> ${up.url} model=${requestedModel}`);
          const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, backend);
          dlog(`[asx-proxy] upstream ${up.url} -> ${upstreamRes.status}`);
          const transient = upstreamRes.status === 429 || (upstreamRes.status >= 500 && upstreamRes.status <= 504);
          if (upstreamRes.ok && errText == null) {
            await pipeUpstreamResponse(upstreamRes, res, () => clientClosed, {
              unwrapDataKey: up.unwrapDataKey,
            });
            return;
          }
          try { await upstreamRes.body?.cancel(); } catch {}
          if (transient) {
            dlog(`[asx-proxy] passthrough ${upstreamRes.status} — COMMON fallback`);
          } else {
            res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
            res.end(errText || JSON.stringify({ error: `upstream ${upstreamRes.status}` }));
            return;
          }
        }
        dlog('[asx-proxy] passthrough unavailable — COMMON fallback');
      }

      const common = agent.parseRequest(urlPath, body);
      common.sourceFamily = sourceFamily;
      if (sourceFamily === 'messages') {
        const beta = req.headers['anthropic-beta'];
        common.anthropicBeta = (Array.isArray(beta) ? beta.join(',') : String(beta || '')).split(',').map((s) => s.trim()).filter(Boolean);
      }
      dlog(`[asx-proxy] req model=${common.model} msgs=${common.messages.length} stream=${common.stream} prompt~="${(common.messages.at(-1)?.content || '').slice(0, 50)}"`);

      const up = backend.buildRequest(common, cred);
      // Retries transient overload (HTTP 429/5xx or an overload code like z.ai 1305, even on a 200).
      const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, backend);
      dlog(`[asx-proxy] upstream ${up.url} -> ${upstreamRes.status}`);

      const ctx: StreamCtx = { id: 'chatcmpl-asx-' + reqId, created: Math.floor(Date.now() / 1000), model: common.model, first: true, toolNamespaces: common.toolNamespaces };

      // errText is set only when the body was already read (an error / non-stream response) —
      // surface it to the agent's output (not a 500), and return. On the happy stream path
      // errText is undefined and the SSE body below is untouched.
      if (!upstreamRes.ok || errText != null) {
        const detail = (errText ?? '').slice(0, 300);
        dlog(`[asx-proxy] upstream error ${upstreamRes.status}: ${detail}`);
        // Anthropic error JSON on a Messages → Claude call: real status + raw body,
        // not a fake assistant message (Claude Code reads beta rejections from it).
        if (sourceFamily === 'messages' && wireFamilyForProvider(backendProvider) === 'messages' && upstreamRes.status >= 400 && isAnthropicErrorText(errText)) {
          res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
          res.end(errText);
          return;
        }
        const msg = `[asx-proxy] backend ${backendProvider} error ${upstreamRes.status}: ${detail}`;
        if (common.stream) {
          res.writeHead(200, agent.streamHeaders());
          res.write(agent.formatStreamChunk({ type: 'text', text: msg }, ctx));
          res.write(agent.formatStreamChunk({ type: 'done' }, ctx));
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(agent.formatResponse({ text: msg }, common)));
        }
        return;
      }

      if (common.stream) {
        res.writeHead(200, agent.streamHeaders());
        let sawDone = false;
        let terminated = false;
        const tools = toolAccumulator(common.tools);
        // Write to the client honoring socket backpressure so a slow downstream
        // pauses upstream reads instead of buffering the whole stream.
        // Also resolve on close/error — a dead client must not wedge the loop.
        const writeChunk = (data: string | Buffer) => {
          if (res.write(data)) return;
          return new Promise<void>((resolve) => {
            const done = () => { res.off('drain', done); res.off('close', done); res.off('error', done); resolve(); };
            res.once('drain', done); res.once('close', done); res.once('error', done);
          });
        };
        // Tool calls arrive as fragments and complete only at stream end, so hold them
        // until 'done', then emit each as a single complete tool_call the agent can frame.
        const flush = async () => { for (const t of tools.list()) await writeChunk(agent.formatStreamChunk(t, ctx)); tools.clear(); };
        try {
          await forEachUpstreamEvent(upstreamRes.body, backend, async (ev) => {
            if (ev.type === 'safeguard_results') { ctx.safeguardResults = ev.results; return; }
            if (ev.type === 'tool_call_delta') { tools.push(ev); return; }
            if (ev.type === 'done' || ev.type === 'error') {
              // A terminal frame ends the agent stream exactly once — upstreams
              // that emit error followed by done must not double the finish/[DONE].
              if (terminated) return;
              terminated = true;
              await flush();
              sawDone = true;
            }
            await writeChunk(agent.formatStreamChunk(ev, ctx));
          }, { isCancelled: () => clientClosed });
          flush(); // stream may end without an explicit 'done'
          if (!sawDone) {
            // If the stream was cut off mid-way, surface a clean error + done instead of a
            // truncated response, so the agent UI shows the failure rather than hanging.
            if (clientClosed) return; // client already gone — nothing to write
            const warn = '[asx-proxy] upstream stream ended unexpectedly (connection may have been interrupted)';
            dlog(`[asx-proxy] ${warn}`);
            res.write(agent.formatStreamChunk({ type: 'text', text: `\n${warn}` }, ctx));
            res.write(agent.formatStreamChunk({ type: 'done' }, ctx));
          }
        } catch (streamErr: any) {
          // The upstream stream broke mid-flight. We may have already written partial SSE to
          // the client, so we cannot send a 500. Instead, flush accumulated tool calls, surface
          // a readable error as SSE text, then cleanly close the stream with a done event.
          if (clientClosed) return; // client already gone
          dlog(`[asx-proxy] stream error: ${streamErr?.message || streamErr}`);
          try {
            flush();
            const errMsg = `[asx-proxy] stream interrupted: ${streamErr?.message || 'connection lost'}`;
            res.write(agent.formatStreamChunk({ type: 'text', text: `\n${errMsg}` }, ctx));
            res.write(agent.formatStreamChunk({ type: 'done' }, ctx));
          } catch (writeErr: any) {
            dlog(`[asx-proxy] failed to write stream error: ${writeErr?.message || writeErr}`);
          }
        } finally {
          // Always cancel the upstream body to release the socket immediately, even on
          // success — the reader may have been cancelled already but cancel() is idempotent.
          try { await upstreamRes.body?.cancel(); } catch {}
          try { res.end(); } catch {}
        }
      } else {
        // Agent wanted non-stream; backend still streams — accumulate, then format once.
        let text = '';
        let finishReason: string | undefined;
        let lastError = '';
        const tools = toolAccumulator(common.tools);
        try {
          await forEachUpstreamEvent(upstreamRes.body, backend, (ev) => {
            if (ev.type === 'safeguard_results') { ctx.safeguardResults = ev.results; return; }
            if (ev.type === 'text') text += ev.text;
            else if (ev.type === 'error') { lastError = ev.message || 'upstream stream failed'; text += lastError; }
            else if (ev.type === 'tool_call_delta') tools.push(ev);
            else if (ev.type === 'done') finishReason = ev.finishReason;
          }, { isCancelled: () => clientClosed });
        } catch (streamErr: any) {
          if (clientClosed) return;
          dlog(`[asx-proxy] stream error (non-stream mode): ${streamErr?.message || streamErr}`);
          lastError = `stream interrupted: ${streamErr?.message || 'connection lost'}`;
          text += `\n[asx-proxy] ${lastError}`;
        } finally {
          try { await upstreamRes.body?.cancel(); } catch {}
        }
        const toolCalls = tools.list().map((t) => ({ id: t.id, name: t.name, arguments: t.arguments }));
        if (clientClosed) return;
        if (lastError && !toolCalls.length) {
          const { status, body } = upstreamErrorResponse(sourceFamily, isContextOverflowMessage(lastError) ? 400 : 502, `[asx-proxy] ${lastError}`);
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(agent.formatResponse({ text, toolCalls, finishReason, ...(ctx.safeguardResults !== undefined ? { safeguardResults: ctx.safeguardResults } : {}) }, common)));
      }
    } catch (err: any) {
      dlog('[asx-proxy] error:', err?.message || err);
      if (clientClosed) return;
      if (!res.headersSent) {
        // Pre-stream failure: safe to return a proper HTTP error.
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err?.message || 'proxy error' } }));
      } else {
        // We are mid-stream (SSE). Don't write raw JSON into the event stream — that would
        // corrupt the SSE wire format and confuse the agent. Just end the response.
        try { res.end(); } catch {}
      }
    }
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${port}`;
  dlog(`[asx-proxy] listening on ${url} (agent=${agentProvider} backend=${backendProvider})`);
  return { url, port, stop: () => { try { server.close(); } catch {} } };
}

function isAnthropicErrorText(errText: string | undefined): boolean {
  if (!errText) return false;
  try { const j = JSON.parse(errText); return j?.type === 'error' && !!j.error && typeof j.error === 'object'; } catch { return false; }
}

// Rough Anthropic-compatible token estimate for count_tokens stubs.
// Prefer a stable, cheap heuristic over calling the backend: Claude Code uses this for
// context meters and pre-flight budget checks, not for billing.
export function estimateAnthropicInputTokens(rawBody: string): number {
  if (!rawBody) return 0;
  try {
    const body = JSON.parse(rawBody);
    // Sum system + message content text; fall back to raw length.
    let chars = 0;
    const add = (v: unknown) => {
      if (typeof v === 'string') chars += v.length;
      else if (Array.isArray(v)) for (const b of v) {
        if (typeof b === 'string') chars += b.length;
        else if (b && typeof b === 'object') {
          if (typeof (b as any).text === 'string') chars += (b as any).text.length;
          else if (typeof (b as any).content === 'string') chars += (b as any).content.length;
          else chars += JSON.stringify(b).length;
        }
      } else if (v && typeof v === 'object') chars += JSON.stringify(v).length;
    };
    add(body.system);
    if (Array.isArray(body.messages)) for (const m of body.messages) add(m?.content);
    if (Array.isArray(body.tools)) chars += JSON.stringify(body.tools).length;
    // ~4 chars/token is the usual English heuristic; clamp so empty-ish bodies still return >0
    // when any payload was present (Claude Code treats 0 as "unknown/failed" in some paths).
    const tokens = Math.max(1, Math.ceil(chars / 4));
    return tokens;
  } catch {
    return Math.max(1, Math.ceil(rawBody.length / 4));
  }
}

/** Max silence between upstream bytes before a stream is declared dead. Distinct
 * from the TTFB budget: a stream that stalls mid-body (or a binary RPC whose
 * server never closes the socket) previously hung the agent turn forever. */
export function resolveUpstreamIdleMs(): number {
  const env = Number(process.env.ASX_PROXY_IDLE_TIMEOUT_MS);
  return Number.isFinite(env) && env > 0 ? env : 300_000;
}

class UpstreamIdleError extends Error {}

function readWithIdleTimeout(read: Promise<ReadableStreamReadResult<Uint8Array>>, idleMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new UpstreamIdleError(`upstream stream idle for ${Math.round(idleMs / 1000)}s`)),
      idleMs,
    );
    (timer as any).unref?.();
  });
  return Promise.race([read, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

// Read an upstream SSE body, frame it on blank-line boundaries, and emit each COMMON
// event. Normalizes CRLF, flushes the decoder at end (no truncated multi-byte UTF-8),
// and always releases the reader. The optional `isCancelled` callback lets the caller
// stop reading early (e.g. when the downstream client disconnected). A `read` that
// sees no bytes for the idle budget emits an error event and stops rather than
// hanging forever. `emit` may return a promise (e.g. downstream socket drain) —
// awaited so a slow client applies backpressure instead of unbounded buffering.
export async function forEachUpstreamEvent(
  body: ReadableStream<Uint8Array> | null,
  backend: {
    parseStreamChunk(block: string): CommonEvent[];
    createBinaryParser?(): { push(chunk: Uint8Array): CommonEvent[]; flush(): CommonEvent[] };
  },
  emit: (ev: CommonEvent) => void | Promise<void>,
  opts?: { isCancelled?: () => boolean; idleTimeoutMs?: number },
): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  const idleMs = opts?.idleTimeoutMs ?? resolveUpstreamIdleMs();
  const readNext = () => readWithIdleTimeout(reader.read(), idleMs);
  const emitAll = async (evs: CommonEvent[]) => {
    for (const ev of evs) await emit(ev);
  };
  const onIdleTimeout = async (e: unknown) => {
    if (e instanceof UpstreamIdleError) {
      try { await reader.cancel(); } catch {}
      await emit({ type: 'error', message: `[asx] ${e.message}` });
      return true;
    }
    return false;
  };
  // Binary-wire backends (Cursor): feed raw chunks to a per-stream parser.
  const binary = backend.createBinaryParser?.();
  if (binary) {
    try {
      while (true) {
        if (opts?.isCancelled?.()) break;
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await readNext();
        } catch (e) {
          if (await onIdleTimeout(e)) break;
          throw e;
        }
        if (chunk.done) break;
        await emitAll(binary.push(chunk.value));
      }
      await emitAll(binary.flush());
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return;
  }
  const decoder = new TextDecoder();
  let buf = '';
  const parse = (backend as { createEventParser?: () => (b: string) => CommonEvent[] }).createEventParser?.()
    ?? ((b: string) => backend.parseStreamChunk(b));
  const drain = async () => {
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      await emitAll(parse(block));
    }
  };
  try {
    while (true) {
      // Stop reading if the downstream consumer (agent) has gone away.
      if (opts?.isCancelled?.()) break;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await readNext();
      } catch (e) {
        if (await onIdleTimeout(e)) break;
        throw e;
      }
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
      await drain();
    }
    buf += decoder.decode(); // flush any trailing multi-byte sequence
    await drain();
    if (buf.trim()) await emitAll(parse(buf));
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

// Merge streamed tool_call_delta fragments (keyed by wire index) into complete tool calls,
// preserving first-seen order. id/name land on the opening fragment; args arrive in pieces.
// Finalized arguments pass through normalizeToolArguments so backend float-style integers
// (e.g. Grok's `timeout_ms: 30000.0`) become agent-safe integer JSON for Codex multi-agent,
// then repairToolArguments maps backend-habit arg names onto the declared schema.
export function toolAccumulator(declared?: CommonToolDef[]) {
  const byIndex = new Map<number, { id: string; name: string; args: string }>();
  const order: number[] = [];
  return {
    push(ev: { index: number; id?: string; name?: string; argsDelta?: string }) {
      let t = byIndex.get(ev.index);
      if (!t) { t = { id: '', name: '', args: '' }; byIndex.set(ev.index, t); order.push(ev.index); }
      if (ev.id) t.id = ev.id;
      if (ev.name) t.name = ev.name;
      if (ev.argsDelta) t.args += ev.argsDelta;
    },
    list(): Array<CommonEvent & { type: 'tool_call' }> {
      // A fragment with no tool name (e.g. a provider's server-side tool input)
      // is never a call the agent can run.
      return order.filter((i) => byIndex.get(i)!.name).map((i) => {
        const t = byIndex.get(i)!;
        return { type: 'tool_call' as const, id: t.id, name: t.name, arguments: repairToolArguments(t.name, normalizeToolArguments(t.args), declared) };
      });
    },
    clear() { byIndex.clear(); order.length = 0; },
  };
}

// Backends transiently reject with an overload/rate error. HTTP-level failures (network errors,
// 429/5xx) are universal and retried here; provider-specific body cases (e.g. z.ai's 200-with-1305)
// are delegated to backend.isRetryable. Retries use exponential backoff + jitter.
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// HTTP statuses that are never worth retrying — the request itself is invalid or auth is wrong.
// Retrying these only wastes time and makes "connection keeps failing" worse.
const FATAL_STATUS = new Set([400, 401, 403, 404, 405, 410, 415, 422]);

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const sec = Number(header);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, 30_000);
  const when = Date.parse(header);
  if (!Number.isNaN(when)) return Math.min(Math.max(0, when - Date.now()), 30_000);
  return undefined;
}

// Distinguish a thrown fetch error that may be transient (network timeout, DNS hiccup,
// connection reset) from one that is permanent (e.g. invalid URL). We err on the side of
// retrying, but never retry auth/permission class errors that arrive as exceptions.
function isRetryableFetchError(e: any): boolean {
  const msg = String(e?.message || e).toLowerCase();
  if (/(auth|forbidden|invalid (url|api key)|cert|hostname)/i.test(msg)) return false;
  return true;
}

export type FetchUpstreamOpts = {
  retries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Max wait for *response headers* (time-to-first-byte), not the full stream body.
   * Default 120s, overridable via ASX_PROXY_TTFB_TIMEOUT_MS.
   * Long agent turns (thinking GLM / multi-minute SSE) must not share this budget —
   * AbortSignal.timeout on the whole fetch previously killed mid-stream with
   * "The operation was aborted due to timeout".
   */
  ttfbTimeoutMs?: number;
  /**
   * One-shot auth-refresh hook for OAuth backends (claude): a 401 can be a stale
   * access token the local expiry check missed. Called once on the first 401 —
   * return the rebuilt request (fresh credential baked in) to retry once, or
   * null/undefined to surface the 401 to the caller.
   */
  onAuthRefresh?: () => Promise<{ url: string; headers: Record<string, string>; body: string | Uint8Array } | null | undefined>;
};

/** Resolve TTFB timeout: explicit opt > env > 120s. */
export function resolveTtfbTimeoutMs(opts: { ttfbTimeoutMs?: number } = {}): number {
  if (opts.ttfbTimeoutMs != null && Number.isFinite(opts.ttfbTimeoutMs) && opts.ttfbTimeoutMs > 0) {
    return opts.ttfbTimeoutMs;
  }
  const env = process.env.ASX_PROXY_TTFB_TIMEOUT_MS;
  if (env) {
    const n = Number.parseInt(env, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 120_000;
}

/**
 * AbortController that fires only until cleared — used for TTFB, then cleared so the
 * streaming body can continue for minutes without being aborted.
 */
export function createTtfbAbort(ttfbMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    // Match undici / AbortSignal.timeout message so existing logs stay recognizable.
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    try { controller.abort(err); } catch { controller.abort(); }
  }, ttfbMs);
  // Avoid keeping the process alive solely for a hanging fetch timer in edge cases.
  if (typeof timer === 'object' && timer && 'unref' in timer) {
    try { (timer as NodeJS.Timeout).unref(); } catch { /* ignore */ }
  }
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

export async function fetchUpstreamWithRetry(
  up: { url: string; headers: Record<string, string>; body: string | Uint8Array },
  backend?: {
    isRetryable?(status: number, body: string): boolean;
    executeRequest?(req: { url: string; headers: Record<string, string>; body: string | Uint8Array }): Promise<Response>;
  },
  opts: FetchUpstreamOpts = {},
): Promise<{ res: Response; errText?: string }> {
  const retries = opts.retries ?? 4;
  const doFetch = opts.fetchImpl ?? providerFetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const ttfbMs = resolveTtfbTimeoutMs(opts);
  let req = up;
  let authRefreshed = false;
  let lastRes: Response | undefined;
  let lastText = '';
  let nextDelay: number | undefined;
  let ttfbTimeouts = 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      // Exponential backoff with jitter; honor Retry-After when the upstream sent one.
      const backoff = nextDelay ?? (Math.min(30000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500));
      nextDelay = undefined;
      dlog(`[asx-proxy] retry ${attempt}/${retries} after ${backoff}ms (overload)`);
      await sleep(backoff);
    }
    // TTFB-only: abort if headers never arrive; clear as soon as fetch resolves so a
    // multi-minute SSE body is not cut off at the same wall clock. A retry after a
    // TTFB timeout gets a doubled budget — the upstream may just need longer for a
    // large request body or a cold model prefill.
    const { signal, clear } = createTtfbAbort(ttfbTimeouts > 0 ? ttfbMs * 2 : ttfbMs);
    let res: Response;
    try {
      // Wires fetch cannot speak (Cursor agent RPC is HTTP/2-only) plug in here.
      res = backend?.executeRequest
        ? await backend.executeRequest({ url: req.url, headers: req.headers, body: req.body })
        : await doFetch(req.url, {
            method: 'POST',
            headers: req.headers,
            body: req.body as any,
            signal,
            // Shared keep-alive/h2 dispatcher — reuses provider sockets across turns.
            dispatcher: upstreamDispatcher(),
          } as RequestInit);
    } catch (e: any) {
      clear();
      lastText = e?.message || 'network error';
      if (e?.name === 'TimeoutError') {
        // Our own TTFB budget fired — not a generic transient network error. One
        // retry with a wider budget covers a dead socket; more retries just spam
        // duplicate POSTs while the agent sits silent for many minutes.
        ttfbTimeouts++;
        if (attempt < retries && ttfbTimeouts <= 1) continue;
        break;
      }
      // Non-retryable network error — bail immediately instead of looping 4 times.
      if (!isRetryableFetchError(e)) break;
      continue; // transient network failure — retry
    }
    clear();
    lastRes = res;
    const ct = res.headers.get('content-type') || '';
    // Happy path: a streaming body — hand it back untouched so the caller can pipe it.
    // Some upstreams stream SSE with a generic content-type; only providers with
    // body-level retry signals need a 200 body inspection.
    if (res.ok && (ct.includes('event-stream') || !backend?.isRetryable)) return { res };
    // Otherwise read the (small) body to inspect for an overload code / non-stream error.
    const text = await res.text().catch(() => '');
    lastText = text;
    // Fatal HTTP status — no point retrying (auth failure, bad request, etc.).
    if (FATAL_STATUS.has(res.status)) {
      // One exception: a 401 from an OAuth backend may be a stale access token
      // the local expiry check missed (clock drift, silent revocation). Offer the
      // caller a single force-refresh + request rebuild, then surface the 401.
      if (res.status === 401 && opts.onAuthRefresh && !authRefreshed) {
        authRefreshed = true;
        let rebuilt: Awaited<ReturnType<NonNullable<FetchUpstreamOpts['onAuthRefresh']>>> = null;
        try { rebuilt = await opts.onAuthRefresh(); } catch {}
        if (rebuilt) {
          dlog('[asx-proxy] upstream 401 — credential refreshed, retrying once');
          req = rebuilt;
          continue;
        }
      }
      return { res, errText: text };
    }
    const retryable = RETRYABLE_STATUS.has(res.status) || !!backend?.isRetryable?.(res.status, text);
    if (attempt < retries && retryable) {
      const ra = parseRetryAfterMs(res.headers.get('retry-after'));
      if (ra != null) nextDelay = Math.max(ra, 200);
      continue;
    }
    return { res, errText: text };
  }
  if (!lastRes) throw new Error(lastText || 'upstream fetch failed'); // only network errors, no Response
  return { res: lastRes, errText: lastText };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 18742;
      srv.close(() => resolve(p));
    });
    srv.on('error', () => resolve(18742));
  });
}
