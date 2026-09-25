// Shared upstream HTTP transport for provider calls.
//
// The default global dispatcher keeps sockets alive for only ~4s, so every
// agent turn — separated by tens of seconds of model thinking — pays a fresh
// TCP+TLS handshake (typically 100-500ms of TTFB). A dedicated Agent with a
// long keep-alive keeps provider connections warm across turns. HTTP/2 is
// opt-in (ASX_PROXY_ENABLE_H2=1): undici's h2 path stalls large request bodies.
//
// Timeouts are owned by the proxy layer (TTFB + mid-stream idle budgets), so
// undici's own headers/body timeouts are disabled here — its 300s default
// body timeout would otherwise cut off multi-minute thinking streams.

import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { dlog } from '../utils/log.js';

// undici emits UNDICI-H2 once per process on the first h2 connection; on
// stderr it tears through CLI spinners. Drop only that code.
const originalEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const opt = args[0];
  const code = typeof opt === 'object' && opt ? (opt as { code?: string }).code : args[1];
  if (code === 'UNDICI-H2' || (warning instanceof Error && (warning as NodeJS.ErrnoException).code === 'UNDICI-H2')) return;
  return (originalEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

let agent: Agent | undefined;

export function upstreamDispatcher(): Dispatcher {
  if (!agent) {
    agent = new Agent({
      // HTTP/1.1 holds one socket per in-flight stream; many parallel
      // subagents must not queue behind a small per-origin cap.
      connections: Number(process.env.ASX_PROXY_MAX_CONNECTIONS) > 0 ? Number(process.env.ASX_PROXY_MAX_CONNECTIONS) : 256,
      // Sockets survive the gaps between agent turns instead of re-handshaking.
      keepAliveTimeout: 120_000,
      keepAliveMaxTimeout: 600_000,
      // HTTP/1.1 by default. undici's HTTP/2 client stalls on large request
      // bodies: a ~128KB Anthropic /v1/messages (any long session, /compact)
      // got no response headers for 10 minutes on h2 and finished in 17s on
      // h1.1. Keep-alive pooling above still avoids per-turn handshakes.
      // Opt in with ASX_PROXY_ENABLE_H2=1.
      allowH2: process.env.ASX_PROXY_ENABLE_H2 === '1' && !process.env.ASX_PROXY_DISABLE_H2,
      // The proxy owns request-header (TTFB) and stream-idle budgets.
      headersTimeout: 0,
      bodyTimeout: 0,
      connect: { timeout: 30_000 },
    });
  }
  return agent;
}

const nativeFetch = globalThis.fetch;

/**
 * `fetch` pinned to the shared dispatcher — use for any provider-API call
 * (model refresh, quota checks) so those requests also keep the pool warm.
 * Uses undici's own fetch: Node's built-in fetch cannot drive a foreign
 * undici dispatcher (`UND_ERR_INVALID_ARG: invalid onError method` on newer
 * runtimes where the handler interface has drifted). If `globalThis.fetch`
 * has been replaced (test stubs), delegate to it — stubs ignore the
 * dispatcher anyway.
 */
export const providerFetch: typeof fetch = (input, init) => {
  if (globalThis.fetch !== nativeFetch) return globalThis.fetch(input, init);
  return undiciFetch(input as import('undici').RequestInfo, {
    ...(init as Record<string, unknown> || {}),
    dispatcher: upstreamDispatcher(),
  } as import('undici').RequestInit) as unknown as Promise<Response>;
};

/** Default upstream origins per provider, used for connection prewarming.
 * Cursor is absent on purpose: its agent RPC rides the pooled node http2
 * session (acquireH2Session), not this dispatcher. */
export const PROVIDER_ORIGINS: Record<string, string[]> = {
  claude: ['https://api.anthropic.com'],
  codex: ['https://chatgpt.com'],
  grok: ['https://cli-chat-proxy.grok.com', 'https://api.x.ai'],
  zai: ['https://api.z.ai'],
  agy: ['https://generativelanguage.googleapis.com'],
  gemini: ['https://generativelanguage.googleapis.com'],
  devin: ['https://server.codeium.com'],
};

/**
 * Establish TCP+TLS(+h2) to an origin ahead of the first real request so the
 * pooled connection is warm. Fire-and-forget: a failed prewarm only means the
 * first request pays the handshake itself.
 */
export function prewarmUpstream(origin: string): void {
  undiciFetch(origin, { method: 'HEAD', dispatcher: upstreamDispatcher() })
    .then((res) => { res.body?.cancel().catch(() => {}); })
    .catch((e) => { dlog(`[asx-proxy] prewarm ${origin} failed: ${e?.message || e}`); });
}

/** Prewarm the upstream origins for a set of provider ids. */
export function prewarmProviderOrigins(providers: Iterable<string>): void {
  const seen = new Set<string>();
  for (const p of providers) {
    for (const origin of PROVIDER_ORIGINS[p.toLowerCase()] || []) {
      if (seen.has(origin)) continue;
      seen.add(origin);
      prewarmUpstream(origin);
    }
  }
}
