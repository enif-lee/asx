import { describe, it, expect, afterEach } from 'vitest';
import { startGatewayServer, detectSourceProvider, type GatewayHandle } from './server.js';

describe('gateway inference transcode (claude agent × personal.codex backend)', () => {
  let gw: GatewayHandle | undefined;
  const originalFetch = globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (gw) await gw.stop();
    gw = undefined;
  });

  it('translates Codex Responses SSE into Anthropic message events and serves count_tokens', async () => {
    (globalThis as typeof globalThis & { fetch: typeof fetch }).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('chatgpt.com') || url.includes('codex/responses')) {
        const sse = [
          'data: {"type":"response.output_text.delta","delta":"hello from codex"}',
          '',
          'data: {"type":"response.completed"}',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return originalFetch(input, init);
    };

    gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      getCredential: async (accountName) => {
        expect(accountName).toBe('personal.codex');
        return {
          provider: 'codex',
          token: JSON.stringify({ tokens: { access_token: 'codex-access', account_id: 'acct_test' } }),
        };
      },
    });

    const count = await fetch(`${gw.url}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'personal.codex--gpt-5.6-sol', messages: [{ role: 'user', content: 'hi there' }] }),
    });
    expect(count.status).toBe(200);
    const counted = await count.json() as { input_tokens: number };
    expect(counted.input_tokens).toBeGreaterThan(0);

    const res = await fetch(`${gw.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ASX-Profile': 'personal.codex',
      },
      body: JSON.stringify({
        model: 'personal.codex--gpt-5.6-sol',
        stream: true,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('event: content_block_delta');
    expect(text).toContain('hello from codex');
    expect(text).not.toMatch(/response\.output_text\.delta/);
  });

  it('routes POST /v1/chat/completions through grokAgent and forwards reasoning_effort', async () => {
    expect(detectSourceProvider('/v1/chat/completions', { headers: {} })).toBe('grok');
    expect(detectSourceProvider('/v1/chat/completions', { headers: { 'user-agent': 'codex-cli' } })).toBe('codex');

    let upstreamBody = '';
    (globalThis as typeof globalThis & { fetch: typeof fetch }).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('chatgpt.com') || url.includes('codex/responses')) {
        upstreamBody = typeof init?.body === 'string' ? init.body : String(init?.body || '');
        const sse = [
          'data: {"type":"response.output_text.delta","delta":"ok"}',
          '',
          'data: {"type":"response.completed"}',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return originalFetch(input, init);
    };

    gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      getCredential: async (accountName) => {
        expect(accountName).toBe('personal.codex');
        return {
          provider: 'codex',
          token: JSON.stringify({ tokens: { access_token: 'codex-access', account_id: 'acct_test' } }),
        };
      },
    });

    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'personal.codex--gpt-5.6-sol',
        stream: true,
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });
    expect(res.status).toBe(200);
    const sent = JSON.parse(upstreamBody);
    expect(sent.model).toBe('gpt-5.6-sol');
    expect(sent.reasoning.effort).toBe('high');
    expect(sent.input.some((m: any) => m.role === 'user')).toBe(true);
  });

  it('serves Devin GetUserStatus / GetCliModelConfigs / GetChatMessage', async () => {
    let upstreamBody = '';
    (globalThis as typeof globalThis & { fetch: typeof fetch }).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('chatgpt.com') || url.includes('codex/responses')) {
        upstreamBody = typeof init?.body === 'string' ? init.body : String(init?.body || '');
        const sse = [
          'data: {"type":"response.output_text.delta","delta":"hello from backend"}',
          '',
          'data: {"type":"response.completed"}',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return originalFetch(input, init);
    };

    gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      getCredential: async () => ({
        provider: 'codex',
        token: JSON.stringify({ tokens: { access_token: 'codex-access', account_id: 'acct_test' } }),
      }),
    });

    const status = await fetch(`${gw.url}/exa.seat_management_pb.SeatManagementService/GetUserStatus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(status.status).toBe(200);
    const statusBody = await status.json() as any;
    expect(statusBody.userStatus.canUseCli).toBe(true);

    const models = await fetch(`${gw.url}/exa.api_server_pb.ApiServerService/GetCliModelConfigs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(models.status).toBe(200);
    const catalog = await models.json() as any;
    expect(Array.isArray(catalog.clientModelConfigs)).toBe(true);

    const chat = await fetch(`${gw.url}/exa.api_server_pb.ApiServerService/GetChatMessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ASX-Profile': 'personal.codex',
      },
      body: JSON.stringify({
        modelOrAlias: { model: 'personal.codex--gpt-5.6-sol' },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(chat.status).toBe(200);
    const chatBody = await chat.json() as any;
    expect(chatBody.deltaTokens || chatBody.message?.content).toContain('hello from backend');
    const sent = JSON.parse(upstreamBody);
    expect(sent.model).toBe('gpt-5.6-sol');
  });
});
