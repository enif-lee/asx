import { describe, expect, it } from 'vitest';
import { pickAgent, pickBackend } from './index.js';
import { grokBackend } from './grok.js';
import { devinBackend } from './devin.js';
import { devinAgent } from './devin-agent.js';
import { DEVIN_CHAT_PATH } from '../../providers/devin.js';
import type { CommonRequest } from '../types.js';

const grokReq: CommonRequest = {
  model: 'grok-4.5',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
};

const devinReq: CommonRequest = {
  model: 'adaptive',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
};

const TOML = [
  'windsurf_api_key = "devin-session-test-key"',
  'api_server_url = "https://server.codeium.com"',
  '',
].join('\n');

describe('pickBackend grok + devin', () => {
  it('resolves grok and builds a chat-completions request', () => {
    expect(pickBackend('grok')).toBe(grokBackend);
    const jwt = 'eyJhbGciOiJub25lIn0.payload.sig';
    const oidc = pickBackend('grok')!.buildRequest(grokReq, jwt);
    expect(oidc.url).toContain('cli-chat-proxy.grok.com/v1/chat/completions');
    expect(JSON.parse(oidc.body as string).model).toBe('grok-4.5');
    const sse = grokBackend.parseStreamChunk([
      'data: {"choices":[{"delta":{"content":"hello"}}]}',
      'data: {"choices":[{"finish_reason":"stop"}]}',
    ].join('\n'));
    expect(sse).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'done', finishReason: 'stop' },
    ]);

    const api = grokBackend.buildRequest(grokReq, 'xai-test-key');
    expect(api.url).toBe('https://api.x.ai/v1/chat/completions');
    expect(api.headers.Authorization).toBe('Bearer xai-test-key');
  });

  it('resolves devin and builds a Connect-RPC GetChatMessage request', () => {
    expect(pickAgent('devin')).toBe(devinAgent);
    expect(pickBackend('devin')).toBe(devinBackend);
    const built = pickBackend('devin')!.buildRequest(devinReq, TOML);
    expect(built.url).toBe(`https://server.codeium.com${DEVIN_CHAT_PATH}`);
    expect(built.headers['Connect-Protocol-Version']).toBe('1');
    const body = JSON.parse(built.body as string);
    expect(body.metadata.apiKey).toBe('devin-session-test-key');
    expect(body.modelOrAlias.model).toBe('adaptive');
    expect(body.prompt).toBeUndefined();
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);

    const withTools = pickBackend('devin')!.buildRequest({
      ...devinReq,
      system: 'be brief',
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    }, TOML);
    const toolBody = JSON.parse(withTools.body as string);
    expect(toolBody.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ]);
    expect(toolBody.tools).toEqual([{
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    }]);
    expect(toolBody.tools[0].type).toBeUndefined();
    expect(toolBody.tools[0].function).toBeUndefined();

    // Unary GetChatMessage JSON has no stream `done` flag.
    const unary = devinBackend.parseStreamChunk(JSON.stringify({
      message: { role: 'assistant', content: 'Hello from Devin' },
    }));
    expect(unary).toEqual([
      { type: 'text', text: 'Hello from Devin' },
      { type: 'done' },
    ]);
    expect(unary.some((e) => e.type === 'done')).toBe(true);
  });
});
