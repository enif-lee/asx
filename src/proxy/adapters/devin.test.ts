import { describe, expect, it } from 'vitest';
import { pickAgent, pickBackend } from './index.js';
import { grokBackend } from './grok.js';
import {
  devinBackend,
  devinMessagesFromCommon,
  devinToolsFromCommon,
  encodeDevinChatRequest,
} from './devin.js';
import { devinAgent } from './devin-agent.js';
import { DEVIN_CHAT_PATH } from '../../providers/devin.js';
import type { CommonRequest } from '../types.js';
import {
  decodeFields,
  encodeField,
  fieldString,
  fieldVarint,
  frameMessage,
} from './cursor-proto.js';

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

function topStrings(payload: Uint8Array, num: number): string[] {
  return decodeFields(payload)
    .filter((f) => f.field === num && f.wire === 2)
    .map((f) => new TextDecoder().decode(f.value as Uint8Array));
}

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

  it('resolves devin and builds a binary proto GetChatMessage request', () => {
    expect(pickAgent('devin')).toBe(devinAgent);
    expect(pickBackend('devin')).toBe(devinBackend);
    const built = pickBackend('devin')!.buildRequest(devinReq, TOML);
    expect(built.url).toBe(`https://server.codeium.com${DEVIN_CHAT_PATH}`);
    expect(built.headers['Connect-Protocol-Version']).toBe('1');
    expect(built.headers['Content-Type']).toBe('application/connect+proto');

    // Single Connect frame (flag 0x00) wrapping the ChatMessageRequest proto.
    const raw = built.body as Uint8Array;
    expect(raw[0]).toBe(0x00);
    const len = (raw[1] << 24) | (raw[2] << 16) | (raw[3] << 8) | raw[4];
    expect(len).toBe(raw.length - 5);
    const req = raw.slice(5);

    // f21 carries the model variant id as a plain string.
    expect(topStrings(req, 21)).toEqual(['adaptive']);
    // f2 is the system prompt string.
    expect(topStrings(req, 2)).toEqual(['']);
    // f3 carries the user turn; f15/f16 carry a fresh session.
    const msgs = decodeFields(req).filter((f) => f.field === 3 && f.wire === 2);
    expect(msgs).toHaveLength(1);
    expect(fieldString(msgs[0].value as Uint8Array, 3)).toBe('hi');
    expect(topStrings(req, 16)).toHaveLength(1);
    // f1 metadata embeds the session key.
    const meta = decodeFields(req).find((f) => f.field === 1 && f.wire === 2)!.value as Uint8Array;
    expect(fieldString(meta, 3)).toBe('devin-session-test-key');

    const withTools = pickBackend('devin')!.buildRequest({
      ...devinReq,
      system: 'be brief',
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    }, TOML);
    const toolReq = (withTools.body as Uint8Array).slice(5);
    expect(topStrings(toolReq, 2)).toEqual(['be brief']);
    const tools = decodeFields(toolReq).filter((f) => f.field === 10 && f.wire === 2);
    expect(tools).toHaveLength(1);
    const toolBytes = tools[0].value as Uint8Array;
    expect(fieldString(toolBytes, 1)).toBe('read_file');
    expect(fieldString(toolBytes, 2)).toBe('Read a file');
    expect(JSON.parse(fieldString(toolBytes, 3)!)).toEqual({ type: 'object', properties: { path: { type: 'string' } } });

    expect(devinMessagesFromCommon({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }))
      .toEqual([{ role: 'user', content: 'hi' }]);
    expect(devinToolsFromCommon(undefined)).toBeUndefined();
  });

  it('round-trips the encoded request through the proto decoder', () => {
    const bytes = encodeDevinChatRequest(
      { model: 'swe-1-7-lightning', system: 's', messages: [{ role: 'user', content: 'hey' }], stream: true },
      'k',
      'swe-1-7-lightning',
    );
    expect(topStrings(bytes, 21)).toEqual(['swe-1-7-lightning']);
    expect(fieldVarint(bytes, 7)).toBe(5);
    expect(fieldVarint(bytes, 20)).toBe(1);
  });

  it('parses proto ChatMessageResponse frames (f9 thinking, f3 answer)', () => {
    const parser = devinBackend.createBinaryParser!();
    const payload = Buffer.concat([
      encodeField(9, 2, 'thinking out loud'),
      encodeField(9, 2, ' more'),
      encodeField(3, 2, 'PONG'),
    ]);
    const evs = [...parser.push(frameMessage(payload)), ...parser.flush()];
    expect(evs.filter((e) => e.type === 'thinking_delta').map((e: any) => e.text).join(''))
      .toBe('thinking out loud more');
    expect(evs.filter((e) => e.type === 'text')).toEqual([{ type: 'text', text: 'PONG' }]);
    expect(evs.some((e) => e.type === 'done')).toBe(true);
  });

  it('surfaces Connect trailer resource_exhausted as an error event', () => {
    const parser = devinBackend.createBinaryParser!();
    const payload = new TextEncoder().encode(JSON.stringify({
      error: { code: 'resource_exhausted', message: 'quota' },
    }));
    const header = new Uint8Array(5);
    header[0] = 0x02;
    header[4] = payload.length;
    const evs = [...parser.push(header), ...parser.push(payload), ...parser.flush()];
    expect(evs.some((e) => e.type === 'error' && String((e as any).message).includes('resource_exhausted'))).toBe(true);
  });
});
