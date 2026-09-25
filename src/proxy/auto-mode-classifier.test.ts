import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { claudeAgent, claudeBackend, claudeBetaHeader } from './adapters/claude.js';
import { startGatewayServer, upstreamErrorResponse, anthropicErrorBody, type GatewayHandle } from '../gateway/server.js';
import { GatewayStatsManager } from '../gateway/stats.js';

const CRED = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-test', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 } });
const SAFEGUARDS = [{ type: 'dangerous_tool_use', classifier_context: 'opaque' }];
const RESULTS = [{ tool_use_id: 'toolu_01ABC', verdict: 'allow' }];

describe('auto-mode classifier over COMMON', () => {
  it('merges agent betas after the OAuth pair, deduped, from a header or a list', () => {
    expect(claudeBetaHeader('auto-mode-classifier-2026-07-16, oauth-2025-04-20 ,dangerous-tool-use-2026-09-03'))
      .toBe('claude-code-20250219,oauth-2025-04-20,auto-mode-classifier-2026-07-16,dangerous-tool-use-2026-09-03');
    expect(claudeBetaHeader(undefined)).toBe('claude-code-20250219,oauth-2025-04-20');
    expect(claudeBetaHeader(['x-1'])).toBe('claude-code-20250219,oauth-2025-04-20,x-1');
  });

  it('carries safeguards and betas from the agent to the Claude backend', () => {
    const common = claudeAgent.parseRequest('/v1/messages', { model: 'claude-sonnet-5', max_tokens: 10, messages: [{ role: 'user', content: 'x' }], safeguards: SAFEGUARDS });
    expect(common.anthropicSafeguards).toEqual(SAFEGUARDS);
    const up = claudeBackend.buildRequest({ ...common, anthropicBeta: ['auto-mode-classifier-2026-07-16'] }, CRED);
    expect(JSON.parse(String(up.body)).safeguards).toEqual(SAFEGUARDS);
    expect(up.headers['anthropic-beta']).toBe('claude-code-20250219,oauth-2025-04-20,auto-mode-classifier-2026-07-16');
    const plain = claudeBackend.buildRequest(claudeAgent.parseRequest('/v1/messages', { model: 'm', messages: [] }), CRED);
    expect(JSON.parse(String(plain.body)).safeguards).toBeUndefined();
  });

  it('parses safeguard_results by presence (empty list too) and keeps usage', () => {
    const evs = claudeBackend.parseStreamChunk('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","safeguard_results":[]},"usage":{"output_tokens":4}}');
    expect(evs).toContainEqual({ type: 'safeguard_results', results: [] });
    expect(evs.some((e) => e.type === 'usage')).toBe(true);
    expect(claudeBackend.parseStreamChunk('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}').some((e) => e.type === 'safeguard_results')).toBe(false);
  });

  it('puts the verdicts on the single final message_delta and on non-stream messages', () => {
    const ctx: any = { id: 'm', created: 0, model: 'x', first: true, safeguardResults: RESULTS };
    const out = claudeAgent.formatStreamChunk({ type: 'text', text: 'hi' }, ctx) + claudeAgent.formatStreamChunk({ type: 'done' }, ctx);
    const deltas = out.split('\n').filter((l) => l.startsWith('data:') && l.includes('"message_delta"'));
    expect(deltas).toHaveLength(1);
    expect(JSON.parse(deltas[0].slice(5)).delta.safeguard_results).toEqual(RESULTS);
    expect(out.indexOf('message_delta')).toBeLessThan(out.indexOf('message_stop'));
    expect(claudeAgent.formatResponse({ text: 'hi', safeguardResults: RESULTS }, {} as any).safeguard_results).toEqual(RESULTS);
    const noCtx: any = { id: 'm', created: 0, model: 'x', first: true };
    expect(claudeAgent.formatStreamChunk({ type: 'done' }, noCtx)).not.toContain('safeguard_results');
  });

  it('never forwards safeguards to a non-Claude backend', async () => {
    const { codexBackend } = await import('./adapters/codex.js');
    const { grokBackend } = await import('./adapters/grok.js');
    const common = { ...claudeAgent.parseRequest('/v1/messages', { model: 'gpt-5.5', messages: [{ role: 'user', content: 'x' }], safeguards: SAFEGUARDS }), anthropicBeta: ['dangerous-tool-use-2026-09-03'] };
    for (const b of [codexBackend, grokBackend]) {
      const up = b.buildRequest(common, JSON.stringify({ tokens: { access_token: 't' } }));
      expect(String(up.body)).not.toContain('safeguards');
      expect(JSON.stringify(up.headers)).not.toContain('dangerous-tool-use');
    }
  });

  it('recognizes an Anthropic error body for verbatim return', () => {
    const body = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: "safeguards: Input tag 'x' is not supported with beta dangerous-tool-use-2026-09-03" } });
    expect(anthropicErrorBody(body)).toBeTruthy();
    expect(anthropicErrorBody('{"error":"x"}')).toBeUndefined();
    expect(upstreamErrorResponse('messages', 429, 'x').status).toBe(429);
  });
});

describe('auto-mode classifier through the gateway COMMON fallback', () => {
  let gw: GatewayHandle | undefined;
  const originalFetch = globalThis.fetch;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-automode-'));
  afterEach(async () => { globalThis.fetch = originalFetch; if (gw) await gw.stop(); gw = undefined; });

  async function start(upstream: (url: string, init?: RequestInit) => Response) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1')) return originalFetch(input, init);
      return upstream(url, init);
    }) as typeof fetch;
    gw = await startGatewayServer({ port: 0, host: '127.0.0.1', getCredential: async () => ({ provider: 'claude', token: CRED }), stats: new GatewayStatsManager(path.join(tmp, `s-${Date.now()}.sqlite`)) });
    return gw;
  }

  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"usage":{"input_tokens":5,"output_tokens":0}}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_01ABC","name":"Bash","input":{}}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"rm -rf /tmp/x\\"}"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","safeguard_results":${JSON.stringify(RESULTS)}},"usage":{"output_tokens":7}}`,
    'event: message_stop\ndata: {"type":"message_stop"}',
    '',
  ].join('\n\n');

  it('delivers safeguard_results after a passthrough 5xx falls back to COMMON', async () => {
    const bodies: any[] = [];
    let calls = 0;
    const g = await start((url, init) => {
      bodies.push({ body: JSON.parse(String(init?.body)), headers: init?.headers });
      calls++;
      // First (passthrough) attempt fails transiently; COMMON retry succeeds.
      if (calls <= 5) return new Response('{"type":"error","error":{"type":"overloaded_error","message":"busy"}}', { status: 503 });
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const res = await fetch(`${g.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-asx-profile': 'personal.claude', 'anthropic-beta': 'auto-mode-classifier-2026-07-16,dangerous-tool-use-2026-09-03' },
      body: JSON.stringify({ model: 'claude-sonnet-5', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'go' }], safeguards: SAFEGUARDS }),
    });
    const text = await res.text();
    const last = bodies[bodies.length - 1];
    expect(last.body.safeguards).toEqual(SAFEGUARDS);
    expect(String(last.headers['anthropic-beta'])).toContain('dangerous-tool-use-2026-09-03');
    expect(text).toContain('"id":"toolu_01ABC"');
    const delta = text.split('\n').find((l) => l.startsWith('data:') && l.includes('"message_delta"'))!;
    expect(JSON.parse(delta.slice(5)).delta.safeguard_results).toEqual(RESULTS);
  }, 60_000);

  it('returns an Anthropic 400 on the COMMON path unmodified', async () => {
    const errBody = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'safeguards: dangerous-tool-use is not enabled for this account' } });
    const g = await start(() => new Response(errBody, { status: 400, headers: { 'content-type': 'application/json' } }));
    // A codex agent forces the COMMON path to the Claude backend… so use a Messages
    // agent with a non-streaming body the passthrough cannot shortcut: 5xx first, then 400.
    let n = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1')) return originalFetch(input, init);
      n++;
      return n <= 5 ? new Response('{"type":"error","error":{"type":"api_error","message":"x"}}', { status: 500 }) : new Response(errBody, { status: 400 });
    }) as typeof fetch;
    const res = await fetch(`${g.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-asx-profile': 'personal.claude' },
      body: JSON.stringify({ model: 'claude-sonnet-5', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'go' }], safeguards: SAFEGUARDS }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(errBody);
  }, 60_000);
});
