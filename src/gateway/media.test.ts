import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { startGatewayServer, type GatewayHandle } from './server.js';
import { GatewayStatsManager } from './stats.js';
import { setGatewayConfigOverride } from './gateway-config.js';
import { realtimeUpstreamUrl } from './media.js';

const CODEX_CRED = JSON.stringify({ tokens: { access_token: 'codex-access', account_id: 'acct_test' } });
const GROK_KEY = 'xai-test-key';
const AGY_KEY = 'AIza-test';

describe('media and realtime surfaces', () => {
  let gw: GatewayHandle | undefined;
  const originalFetch = globalThis.fetch;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-media-'));
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    setGatewayConfigOverride(null);
    calls.length = 0;
    if (gw) await gw.stop();
    gw = undefined;
  });

  async function start(upstream: (url: string, init?: RequestInit) => Response | undefined, accounts = [
    { name: 'c1', provider: 'codex' }, { name: 'g1', provider: 'grok' }, { name: 'a1', provider: 'agy' },
  ]) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1')) return originalFetch(input, init);
      calls.push({ url, init });
      return upstream(url, init) ?? new Response('unexpected ' + url, { status: 599 });
    }) as typeof fetch;
    gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      listAccounts: () => accounts,
      getCredential: async (a) => (a === 'c1' ? { provider: 'codex', token: CODEX_CRED }
        : a === 'g1' ? { provider: 'grok', token: GROK_KEY }
          : a === 'a1' ? { provider: 'agy', token: AGY_KEY } : null),
      stats: new GatewayStatsManager(path.join(tmp, `s-${Date.now()}-${Math.random()}.sqlite`)),
    });
    return gw;
  }

  it('routes gpt-image to Codex and grok-imagine to xAI', async () => {
    const g = await start((url) => {
      if (url.includes('/images/generations')) return Response.json({ created: 1, data: [{ b64_json: 'AAA' }] });
    });
    const r1 = await fetch(`${g.url}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'a cat' }) });
    expect(r1.status).toBe(200);
    expect((await r1.json()).data[0].b64_json).toBe('AAA');
    expect(calls[0].url).toBe('https://chatgpt.com/backend-api/codex/images/generations');
    expect(JSON.parse(String(calls[0].init?.body)).model).toBe('gpt-image-2');
    expect((calls[0].init?.headers as any).Authorization).toBe('Bearer codex-access');
    const r2 = await fetch(`${g.url}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'xai/grok-imagine-image', prompt: 'a dog' }) });
    expect(r2.status).toBe(200);
    expect(calls[1].url).toBe('https://api.x.ai/v1/images/generations');
    const bad = await fetch(`${g.url}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'dall-e-9', prompt: 'x' }) });
    expect(bad.status).toBe(400);
  });

  it('converts multipart image edits to JSON data URLs', async () => {
    const g = await start((url) => { if (url.includes('/images/edits')) return Response.json({ created: 1, data: [] }); });
    const form = new FormData();
    form.set('prompt', 'make it blue');
    form.set('image', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'a.png');
    const r = await fetch(`${g.url}/v1/images/edits`, { method: 'POST', body: form });
    expect(r.status).toBe(200);
    const sent = JSON.parse(String(calls[0].init?.body));
    expect(sent.prompt).toBe('make it blue');
    expect(sent.images[0].image_url).toMatch(/^data:image\/png;base64,/);
  });

  it('answers 503 for an image-only model on a chat route', async () => {
    const g = await start(() => undefined);
    const r = await fetch(`${g.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-image-2', messages: [] }) });
    expect(r.status).toBe(503);
  });

  it('creates and retrieves xAI video jobs in OpenAI shape', async () => {
    const g = await start((url, init) => {
      if (url.endsWith('/videos/generations')) return Response.json({ request_id: 'vid_1' });
      if (url.endsWith('/videos/vid_1') && (!init?.method || init.method === 'GET')) return Response.json({ status: 'done', video: { url: 'https://cdn.x.ai/v.mp4', duration: 6 } });
    });
    const c = await fetch(`${g.url}/v1/videos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'sora-2', prompt: 'waves', seconds: 6 }) });
    const created = await c.json();
    expect(created).toMatchObject({ object: 'video', id: 'vid_1', status: 'queued', model: 'grok-imagine-video' });
    expect(JSON.parse(String(calls[0].init?.body)).duration).toBe(6);
    const got = await (await fetch(`${g.url}/openai/v1/videos/vid_1`)).json();
    expect(got).toMatchObject({ id: 'vid_1', status: 'completed', progress: 100 });
    const native = await (await fetch(`${g.url}/v1/videos/vid_1`)).json();
    expect(native.status).toBe('done');
  });

  it('forwards Gemini interactions for API-key accounts only', async () => {
    const g = await start((url) => { if (url.includes('/v1beta/interactions')) return Response.json({ id: 'int_1', outputs: [] }); });
    const bad = await fetch(`${g.url}/v1beta/interactions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'a', agent: 'b' }) });
    expect(bad.status).toBe(400);
    const r = await fetch(`${g.url}/v1beta/interactions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'models/gemini-3.6-flash', input: 'hi' }) });
    expect(r.status).toBe(200);
    expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(JSON.parse(String(calls[0].init?.body)).model).toBe('gemini-3.6-flash');
  });

  it('mints ek_ client secrets usable without the gateway key and forwards SDP calls', async () => {
    setGatewayConfigOverride({ apiKeys: ['k'] });
    const g = await start((url) => {
      if (url.includes('/realtime/calls')) return new Response('v=0 answer', { status: 201, headers: { 'content-type': 'application/sdp', location: '/v1/realtime/calls/rtc_abc' } });
    });
    const denied = await fetch(`${g.url}/v1/realtime/client_secrets`, { method: 'POST', body: '{}' });
    expect(denied.status).toBe(401);
    const secret = await (await fetch(`${g.url}/v1/realtime/client_secrets`, { method: 'POST', headers: { authorization: 'Bearer k' }, body: JSON.stringify({ session: { model: 'gpt-realtime' } }) })).json();
    expect(secret.value).toMatch(/^ek_/);
    expect(secret.session.model).toBe('gpt-live-1-codex');
    const call = await fetch(`${g.url}/v1/realtime/calls`, { method: 'POST', headers: { authorization: `Bearer ${secret.value}`, 'content-type': 'application/sdp' }, body: 'v=0 offer' });
    expect(call.status).toBe(201);
    expect(call.headers.get('location')).toBe('/v1/realtime/calls/rtc_abc');
    expect(await call.text()).toBe('v=0 answer');
    expect(calls[0].url).toContain('realtime/calls?intent=quicksilver');
    const nope = await fetch(`${g.url}/v1/realtime/translations`, { method: 'POST', headers: { authorization: 'Bearer k' } });
    expect(nope.status).toBe(501);
  });

  it('maps realtime websocket paths to upstream URLs', () => {
    expect(realtimeUpstreamUrl('/v1/realtime', '/v1/realtime?model=gpt-realtime')).toBe('wss://api.openai.com/v1/realtime?model=gpt-live-1-codex');
    expect(realtimeUpstreamUrl('/v1/realtime', '/v1/realtime?call_id=rtc_1')).toBe('wss://chatgpt.com/backend-api/codex/realtime?intent=quicksilver&call_id=rtc_1');
    expect(realtimeUpstreamUrl('/v1/realtime/calls/rtc_2', '/v1/realtime/calls/rtc_2')).toBe('wss://chatgpt.com/backend-api/codex/realtime/calls/rtc_2');
    expect(realtimeUpstreamUrl('/v1/live/c3', '/v1/live/c3')).toBe('wss://chatgpt.com/backend-api/codex/live/c3');
    expect(realtimeUpstreamUrl('/v1/responses', '/v1/responses')).toBeUndefined();
  });
});
