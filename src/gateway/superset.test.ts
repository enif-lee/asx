import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { startGatewayServer, type GatewayHandle, type GatewayCredential } from './server.js';
import { GatewayStatsManager } from './stats.js';
import { setGatewayConfigOverride } from './gateway-config.js';
import { clearCooldowns } from './cooldown.js';
import { openCapsule } from '../proxy/compaction.js';

const CODEX_CRED = JSON.stringify({ tokens: { access_token: 'codex-access', account_id: 'acct_test' } });
const CLAUDE_CRED = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-test', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 } });

const codexSse = (text: string) => [
  `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}`,
  '',
  `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_up', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 3, output_tokens: 2 } } })}`,
  '',
  '',
].join('\n');

const claudeSse = (text: string) => [
  'event: message_start',
  `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })}`,
  '',
  'event: content_block_start',
  `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
  '',
  'event: content_block_delta',
  `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}`,
  '',
  'event: content_block_stop',
  `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
  '',
  'event: message_delta',
  `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })}`,
  '',
  'event: message_stop',
  `data: ${JSON.stringify({ type: 'message_stop' })}`,
  '',
  '',
].join('\n');

describe('CLIProxyAPI-superset inference surface', () => {
  let gw: GatewayHandle | undefined;
  const originalFetch = globalThis.fetch;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-superset-'));

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    setGatewayConfigOverride(null);
    clearCooldowns();
    if (gw) await gw.stop();
    gw = undefined;
  });

  type Upstream = (url: string, init: RequestInit | undefined) => Response | Promise<Response> | undefined;
  async function start(upstream: Upstream, getCredential: (a: string) => Promise<GatewayCredential | null>) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1')) return originalFetch(input, init);
      const r = await upstream(url, init);
      return r ?? new Response('unexpected upstream ' + url, { status: 599 });
    }) as typeof fetch;
    gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      getCredential,
      stats: new GatewayStatsManager(path.join(tmp, `stats-${Date.now()}-${Math.random()}.sqlite`)),
    });
    return gw;
  }

  it('answers model_not_found instead of falling back to a default account', async () => {
    let upstreamCalls = 0;
    const g = await start(() => { upstreamCalls++; return undefined; }, async () => ({ provider: 'codex', token: CODEX_CRED }));
    const res = await fetch(`${g.url}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'definitely-not-a-model-xyz', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { message: 'unknown provider for model definitely-not-a-model-xyz', type: 'invalid_request_error', code: 'model_not_found', param: 'model' } });
    const claude = await fetch(`${g.url}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'nope-model', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect((await claude.json()).type).toBe('error');
    setGatewayConfigOverride({ routing: { unknownModelStatus: 400 } as any });
    const r400 = await fetch(`${g.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'nope-model', input: 'x' }) });
    expect(r400.status).toBe(400);
    expect(upstreamCalls).toBe(0);
  });

  it('serves Gemini countTokens and single-model lookup', async () => {
    const g = await start(() => undefined, async () => ({ provider: 'codex', token: CODEX_CRED }));
    const ct = await fetch(`${g.url}/v1beta/models/personal.codex--gpt-5.5:countTokens`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello world, count me please' }] }] }),
    });
    expect(ct.status).toBe(200);
    expect((await ct.json()).totalTokens).toBeGreaterThan(0);
    const missing = await fetch(`${g.url}/v1beta/models/models%2Fno-such-model`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { message: 'Not Found', type: 'not_found' } });
  });

  it('applies a (level) suffix and payload rules to the upstream body', async () => {
    let sent: any;
    setGatewayConfigOverride({ payload: { default: [], filter: [], override: [{ models: [{ name: 'gpt-*' }], params: { 'text.verbosity': 'low' } }] } as any });
    const g = await start((url, init) => {
      if (url.includes('codex/responses')) { sent = JSON.parse(String(init?.body)); return new Response(codexSse('ok'), { status: 200, headers: { 'content-type': 'text/event-stream' } }); }
    }, async () => ({ provider: 'codex', token: CODEX_CRED }));
    const res = await fetch(`${g.url}/backend-api/codex/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'personal.codex--gpt-5.5(xhigh)', stream: true, reasoning: { effort: 'low' }, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(sent.model).toBe('gpt-5.5');
    expect(sent.reasoning.effort).toBe('xhigh');
    expect(sent.text.verbosity).toBe('low');
  });

  it('enforces inbound API keys except on health, and lets internal loopback through', async () => {
    setGatewayConfigOverride({ apiKeys: ['secret-1'] });
    const g = await start(() => undefined, async () => ({ provider: 'codex', token: CODEX_CRED }));
    expect((await fetch(`${g.url}/healthz`)).status).toBe(200);
    const none = await fetch(`${g.url}/v1/models`);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: 'Missing API key' });
    expect((await fetch(`${g.url}/api/accounts`, { headers: { 'x-api-key': 'bad' } })).status).toBe(401);
    expect((await fetch(`${g.url}/v1/models`, { headers: { authorization: 'Bearer secret-1' } })).status).toBe(200);
    expect((await fetch(`${g.url}/v1beta/models?key=secret-1`)).status).toBe(200);
  });

  it('compacts locally on a non-codex backend and expands the capsule next turn', async () => {
    const claudeBodies: any[] = [];
    const g = await start((url, init) => {
      if (url.includes('anthropic.com')) {
        claudeBodies.push(JSON.parse(String(init?.body)));
        return new Response(claudeSse('SUMMARY: user wants tests'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
    }, async () => ({ provider: 'claude', token: CLAUDE_CRED }));
    const compact = await fetch(`${g.url}/v1/responses/compact`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'personal.claude--claude-sonnet-5', tools: [{ type: 'function', name: 'x' }], input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'please write tests' }] }] }),
    });
    expect(compact.status).toBe(200);
    const out = await compact.json();
    expect(out.object).toBe('response.compaction');
    const item = out.output[0];
    expect(item.type).toBe('compaction');
    expect(openCapsule(item.encrypted_content)?.summary).toContain('SUMMARY: user wants tests');
    const summaryReq = claudeBodies[0];
    expect(JSON.stringify(summaryReq.messages)).toContain('concise and comprehensive summary');
    expect(summaryReq.tools).toBeUndefined();

    const next = await fetch(`${g.url}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'personal.claude--claude-sonnet-5', stream: true, input: [item, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }] }),
    });
    await next.text();
    const nextBody = claudeBodies[1];
    expect(JSON.stringify(nextBody.system)).toContain('Context summary from previous turns');
  });

  it('answers an inline compaction_trigger with compaction stream frames', async () => {
    const g = await start((url) => {
      if (url.includes('anthropic.com')) return new Response(claudeSse('S'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, async () => ({ provider: 'claude', token: CLAUDE_CRED }));
    const res = await fetch(`${g.url}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'personal.claude--claude-sonnet-5', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x' }] }, { type: 'compaction_trigger' }] }),
    });
    const text = await res.text();
    expect(text).toContain('event: response.output_item.done');
    expect(text).toContain('"type":"compaction"');
  });

  it('answers Gemini streamGenerateContent without alt=sse as a JSON array', async () => {
    const g = await start((url) => {
      if (url.includes('codex/responses')) return new Response(codexSse('hi there'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, async () => ({ provider: 'codex', token: CODEX_CRED }));
    const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
    const plain = await fetch(`${g.url}/v1beta/models/personal.codex--gpt-5.5:streamGenerateContent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(plain.headers.get('content-type')).toContain('application/json');
    const arr = JSON.parse(await plain.text());
    expect(Array.isArray(arr)).toBe(true);
    expect(JSON.stringify(arr)).toContain('hi there');
    const sse = await fetch(`${g.url}/v1beta/models/personal.codex--gpt-5.5:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(await sse.text()).toMatch(/^data: /);
  });

  it('runs a Responses websocket turn and merges the follow-up', async () => {
    const bodies: any[] = [];
    const g = await start((url, init) => {
      if (url.includes('codex/responses')) {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(codexSse(`turn${bodies.length}`), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
    }, async () => ({ provider: 'codex', token: CODEX_CRED }));
    const ws = new WebSocket(g.url.replace('http', 'ws') + '/v1/responses');
    const events: any[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.onerror = () => reject(new Error('ws error'));
      ws.onopen = () => ws.send(JSON.stringify({ type: 'response.create', model: 'personal.codex--gpt-5.5', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'one' }] }] }));
      ws.onmessage = (e) => {
        const ev = JSON.parse(String(e.data));
        events.push(ev);
        if (ev.type === 'response.completed' && events.filter((x) => x.type === 'response.completed').length === 1) {
          ws.send(JSON.stringify({ type: 'response.create', previous_response_id: ev.response.id, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'two' }] }] }));
        } else if (ev.type === 'response.completed') {
          resolve();
        }
      };
    });
    ws.close();
    expect(events.some((e) => e.type === 'response.output_text.delta' && e.delta === 'turn1')).toBe(true);
    expect(bodies).toHaveLength(2);
    const texts = JSON.stringify(bodies[1].input);
    expect(texts).toContain('one');
    expect(texts).toContain('turn1');
    expect(texts).toContain('two');
    expect(bodies[1].previous_response_id).toBeUndefined();
  });
});
