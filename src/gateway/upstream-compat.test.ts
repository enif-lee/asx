import { afterEach, describe, expect, it } from 'vitest';
import { startGatewayServer, type GatewayHandle } from './server.js';
import { GatewayStatsManager } from './stats.js';

const data = (frame: unknown) => `data: ${JSON.stringify(frame)}\n\n`;
const originalFetch = globalThis.fetch;
let gateway: GatewayHandle | undefined;
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await gateway?.stop();
  gateway = undefined;
});

async function start(provider: string, frames: unknown[]) {
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('http://127.0.0.1:')) return originalFetch(input, init);
    return new Response(frames.map(data).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  gateway = await startGatewayServer({
    host: '127.0.0.1', port: 0,
    getCredential: async () => ({ provider, token: 'test-provider-key' }),
    stats: new GatewayStatsManager(':memory:'),
  });
  return gateway;
}

describe('upstream compatibility through the gateway', () => {
  it.each([false, true])('returns Codex truncation as Claude max_tokens (stream: %s)', async (stream) => {
    const gw = await start('codex', [
      { type: 'response.output_text.delta', delta: 'partial answer' },
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
    ]);
    const response = await fetch(`${gw.url}/v1/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ASX-Profile': 'personal.codex' },
      body: JSON.stringify({ model: 'personal.codex--gpt-5.6-sol', stream, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('partial answer');
    expect(body).toContain('"stop_reason":"max_tokens"');
    expect(body).not.toContain('"stop_reason":"end_turn"');
    if (stream) expect(body.match(/event: message_stop/g)).toHaveLength(1);
  });

  it.each([false, true])('returns Claude refusal as incomplete Responses (stream: %s)', async (stream) => {
    const gw = await start('claude', [
      { type: 'message_delta', delta: { stop_reason: 'refusal' } }, { type: 'message_stop' },
    ]);
    const response = await fetch(`${gw.url}/v1/responses`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ASX-Profile': 'personal.claude' },
      body: JSON.stringify({ model: 'personal.claude--claude-sonnet-5', stream, input: 'hi' }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('"status":"incomplete"');
    expect(body).toContain('"incomplete_details":{"reason":"content_filter"}');
    expect(body).not.toContain('response.completed');
    if (stream) expect(body.match(/event: response.incomplete/g)).toHaveLength(1);
  });

  it.each([false, true])('surfaces a Gemini prompt block as an error (stream: %s)', async (stream) => {
    const gw = await start('agy', [{ promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'Blocked prompt' } }]);
    const response = await fetch(`${gw.url}/v1/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ASX-Profile': 'personal.agy' },
      body: JSON.stringify({ model: 'gemini-3.6-flash', stream, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(stream ? 200 : 502);
    const body = await response.text();
    expect(body).toContain('Gemini blocked the prompt: SAFETY - Blocked prompt');
    expect(body).toContain('"type":"error"');
    expect(body).not.toContain('"stop_reason":"end_turn"');
  });
});
