import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startGatewayServer, type GatewayHandle } from './server.js';
import { RequestLog, setDefaultRequestLog } from './stats.js';

const realFetch = globalThis.fetch;
const credential = { provider: 'codex', token: JSON.stringify({ tokens: { access_token: 'test', account_id: 'test' } }) };
const body = JSON.stringify({ model: 'test.codex--gpt-5.6-sol', stream: true, messages: [{ role: 'user', content: 'hi' }] });
const encode = (value: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
let gw: GatewayHandle;
let log: RequestLog;
let authorized = true;

beforeEach(async () => {
  log = new RequestLog(':memory:');
  setDefaultRequestLog(log);
  authorized = true;
  gw = await startGatewayServer({ port: 0, getCredential: async (account) => authorized
    ? account === 'test.claude' ? { provider: 'claude', token: 'test' } : credential : null });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  gw?.server.closeAllConnections();
  await gw?.stop();
  log.close();
  setDefaultRequestLog(null);
});

async function activity() {
  const health = await realFetch(`${gw.url}/healthz`).then((r) => r.json());
  expect(health.service).toBe('asx-gateway');
  return health.activity;
}
function post(path = '/v1/responses', signal?: AbortSignal, account = 'test.codex') {
  return realFetch(`${gw.url}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body.replace('test.codex', account), signal,
  });
}

it('tracks concurrent streams, completion and cancellation without counting health or metadata requests', async () => {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  vi.stubGlobal('fetch', async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      streams.push(controller);
      controller.enqueue(encode({ type: 'response.output_text.delta', delta: 'working' }));
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  expect(await activity()).toMatchObject({ activeRequests: 0, providers: [], lastResult: null, activeAccounts: [], accountResults: {} });
  await (await post('/v1/messages/count_tokens')).text();
  await (await post('/exa.service/GetUserStatus')).text();
  expect(await activity()).toMatchObject({ activeRequests: 0, providers: [], lastResult: null, activeAccounts: [], accountResults: {} });

  const first = await post();
  const second = await post('/v1/messages', undefined, 'test.claude');
  const third = await post();
  expect(await activity()).toMatchObject({
    activeRequests: 3,
    providers: ['claude', 'codex'],
    activeAccounts: [
      { account: 'test.claude', provider: 'claude' },
      { account: 'test.codex', provider: 'codex' },
    ],
  });
  streams[0].enqueue(encode({ type: 'response.completed' }));
  streams[0].close();
  await first.text();
  expect(await activity()).toMatchObject({ activeRequests: 2, providers: ['claude', 'codex'] });
  streams[2].enqueue(encode({ type: 'response.completed' }));
  streams[2].close();
  await third.text();
  expect(await activity()).toMatchObject({ activeRequests: 1, providers: ['claude'] });
  streams[1].enqueue(encode({ type: 'message_stop' }));
  streams[1].close();
  await second.text();
  expect(await activity()).toMatchObject({
    activeRequests: 0,
    providers: [],
    activeAccounts: [],
    lastResult: { status: 'ok', httpStatus: 200, provider: 'claude' },
    accountResults: {
      'test.codex': { status: 'ok', httpStatus: 200, provider: 'codex' },
      'test.claude': { status: 'ok', httpStatus: 200, provider: 'claude' },
    },
  });

  const abort = new AbortController();
  const cancelled = await post('/v1/responses', abort.signal);
  const consumed = cancelled.text().catch(() => 'cancelled');
  abort.abort();
  await consumed;
  await vi.waitFor(async () => expect(await activity()).toMatchObject({ activeRequests: 0, providers: [], lastResult: { status: 'cancelled', provider: 'codex' } }));
  // Let the upstream reader finish after the downstream disconnects.
  streams[3].close();
  await vi.waitFor(() => expect(log.getRecent(4)).toHaveLength(4));
  expect((await activity()).activeRequests).toBe(0);
});

it('reports credential failures before dispatch', async () => {
  authorized = false;
  const result = await post();
  expect(result.status).toBe(401);
  await result.text();
  expect(await activity()).toMatchObject({
    activeRequests: 0,
    providers: [],
    activeAccounts: [],
    lastResult: { status: 'error', httpStatus: 401, provider: null },
    accountResults: { 'test.codex': { status: 'error', httpStatus: 401, provider: null } },
  });
});

it.each(['/v1/responses', '/v1/messages', '/exa.service/GetChatMessage'])(
  'reports application errors carried by HTTP 200 on %s', async (path) => {
    vi.stubGlobal('fetch', async () => new Response(encode({ type: 'response.failed', response: { status: 'failed', error: { message: 'backend failed' } } }), {
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    const result = await post(path);
    expect(result.status).toBe(200);
    await result.text();
    expect(await activity()).toMatchObject({
      activeRequests: 0,
      providers: [],
      activeAccounts: [],
      lastResult: { status: 'error', httpStatus: 500, provider: 'codex' },
      accountResults: { 'test.codex': { status: 'error', httpStatus: 500, provider: 'codex' } },
    });
  },
);
