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
import { wireFamilyForProvider } from './wire-family.js';
import { canonicalModelProvider } from './models.js';
import { CLAUDE_API_BASE, claudeTokenFromCred } from './adapters/claude.js';
import { CODEX_URL, codexAuthFromCred } from './adapters/codex.js';
import { AGY_API_BASE, agyAuthHeaders } from './adapters/agy.js';
import { grokUpstream } from './adapters/grok.js';
import { ZAI_URL } from './adapters/zai.js';
import { dlog } from '../utils/log.js';

export interface PassthroughRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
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
  return {
    url,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${claudeTokenFromCred(cred)}`,
      'anthropic-version': String(agentHeaders?.['anthropic-version'] || '2023-06-01'),
      'anthropic-beta': beta,
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({ ...body, model }),
  };
}

// --- ChatGPT Responses --------------------------------------------------------
function rewriteCodex({ body, cred, model, agentHeaders }: RewriteInput): PassthroughRequest | undefined {
  // ChatGPT Codex only streams. Non-stream clients fall back to COMMON (forces
  // stream:true upstream and accumulates a JSON response).
  if (body?.stream === false) return undefined;
  const { token, account } = codexAuthFromCred(cred);
  return {
    url: CODEX_URL,
    headers: {
      Authorization: `Bearer ${token}`,
      'chatgpt-account-id': account,
      'OpenAI-Beta': 'responses=experimental',
      originator: String(agentHeaders?.['originator'] || 'codex_cli_rs'),
      'content-type': 'application/json',
      accept: String(agentHeaders?.['accept'] || 'text/event-stream'),
      session_id: String(agentHeaders?.['session_id'] || randomUUID()),
    },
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
  const qs = action === 'streamGenerateContent' ? '?alt=sse' : '';
  return {
    url: `${AGY_API_BASE}/v1beta/models/${encodeURIComponent(model)}:${action}${qs}`,
    headers: { 'Content-Type': 'application/json', ...agyAuthHeaders(cred) },
    body: JSON.stringify(body),
  };
}

// --- Chat Completions (grok / zai) --------------------------------------------
function rewriteChat(provider: string, { body, cred, model }: RewriteInput): PassthroughRequest {
  if (provider === 'zai') {
    return {
      url: ZAI_URL,
      headers: {
        Authorization: `Bearer ${cred}`,
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US,en',
      },
      body: JSON.stringify({ ...body, model }),
    };
  }
  // grok — the backend's upstream resolver picks OIDC (cli-chat-proxy) vs api.x.ai.
  const up = grokUpstream(cred, model);
  return { url: up.url, headers: up.headers, body: JSON.stringify({ ...body, model }) };
}

/**
 * Pipe an upstream response straight to the client, preserving status, content-type,
 * and every body byte (SSE events, thinking signatures, everything). Honors downstream
 * backpressure and stops reading when the client disconnects.
 */
export async function pipeUpstreamResponse(
  upstreamRes: Response,
  res: http.ServerResponse,
  isClosed: () => boolean,
): Promise<void> {
  const headers: Record<string, string> = {};
  for (const h of ['content-type', 'cache-control', 'x-request-id']) {
    const v = upstreamRes.headers.get(h);
    if (v) headers[h] = v;
  }
  res.writeHead(upstreamRes.status, headers);
  const stream = upstreamRes.body;
  if (!stream) { res.end(); return; }
  const reader = stream.getReader();
  try {
    for (;;) {
      if (isClosed()) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length && !res.write(Buffer.from(value))) {
        await new Promise<void>((r) => res.once('drain', r));
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
    try { await stream.cancel(); } catch {}
    try { res.end(); } catch {}
  }
}
