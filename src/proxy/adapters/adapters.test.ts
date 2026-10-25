import { describe, it, expect, afterEach } from 'vitest';
import { grokAgent, grokBackend } from './grok.js';
import { codexAgent, codexBackend, codexModelInfo } from './codex.js';
import { claudeAgent, claudeBackend, claudeRequestEffort } from './claude.js';
import { zaiBackend, isZaiOverload } from './zai.js';
import { clearRemoteModelCache, refreshBackendChoices } from '../models.js';
import type { StreamCtx, CommonEvent } from '../types.js';

afterEach(() => clearRemoteModelCache());

const ctx = (model = 'm'): StreamCtx => ({ id: 'id1', created: 1, model, first: true });
const stream = (a: any, evs: CommonEvent[]) => {
  const c = ctx();
  return evs.map((e) => a.formatStreamChunk(e, c)).join('');
};

describe('grok agent (chat completions wire)', () => {
  it('parses system + messages into COMMON', () => {
    const r = grokAgent.parseRequest('/v1/chat/completions', {
      model: 'x', stream: true,
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    });
    expect(r.system).toBe('sys');
    expect(r.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(r.stream).toBe(true);
  });
  it('keeps prior user/assistant turns so a follow-up is not a new session', () => {
    const r = grokAgent.parseRequest('/v1/chat/completions', {
      model: 'p.grok Grok 4.6',
      stream: true,
      messages: [
        { role: 'user', content: 'Remember token KIWI-1' },
        { role: 'assistant', content: 'ACK' },
        { role: 'user', content: 'What was the token?' },
      ],
    });
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(r.messages.map((m) => m.content)).toEqual(['Remember token KIWI-1', 'ACK', 'What was the token?']);
    const { body } = grokBackend.buildRequest({ ...r, stream: true }, '{}');
    const msgs = JSON.parse(body).messages;
    expect(msgs.filter((m: any) => m.role !== 'system').map((m: any) => m.content)).toEqual([
      'Remember token KIWI-1', 'ACK', 'What was the token?',
    ]);
  });
  it('array content is flattened to text', () => {
    const r = grokAgent.parseRequest('/x', { messages: [{ role: 'user', content: [{ text: 'a' }, { text: 'b' }] }] });
    expect(r.messages[0].content).toBe('ab');
  });
  it('parses reasoning_effort from the chat-completions body', () => {
    const r = grokAgent.parseRequest('/v1/chat/completions', {
      model: 'grok-4.5',
      reasoning_effort: 'low',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(r.reasoningEffort).toBe('low');
    const { body } = grokBackend.buildRequest({ ...r, stream: true }, '{}');
    expect(JSON.parse(body).model).toBe('grok-4.5');
    expect(JSON.parse(body).reasoning_effort).toBe('low');
  });
  it('stream chunk has required chat.completion.chunk fields + [DONE]', () => {
    const out = stream(grokAgent, [{ type: 'text', text: 'hi' }, { type: 'done' }]);
    expect(out).toContain('"object":"chat.completion.chunk"');
    expect(out).toContain('"created":1');
    expect(out).toContain('"content":"hi"');
    expect(out).toContain('data: [DONE]');
  });
  it('done-only (no text) still terminates with [DONE]', () => {
    const out = stream(grokAgent, [{ type: 'done' }]);
    expect(out).toContain('data: [DONE]');
    expect(out).toContain(`"content":"${'\u200b'}"`);
  });

  it('thinking-only streams still emit visible content so Grok does not warn Empty response', () => {
    const out = stream(grokAgent, [{ type: 'thinking_delta', text: 'hmm' }, { type: 'done' }]);
    expect(out).toContain('"reasoning_content":"hmm"');
    expect(out).toContain(`"content":"${'\u200b'}"`);
    expect(out).toContain('data: [DONE]');
  });

  it('does not pad a stream that already had text', () => {
    const out = stream(grokAgent, [{ type: 'text', text: 'hi' }, { type: 'done' }]);
    expect(out).toContain('"content":"hi"');
    expect(out).not.toContain('\u200b');
  });

  it('non-stream empty completions get a visible placeholder, tool calls stay content-null', () => {
    const empty = grokAgent.formatResponse({ text: '', finishReason: 'stop' }, { model: 'm', messages: [], stream: false });
    expect(empty.choices[0].message.content).toBe('\u200b');
    const tools = grokAgent.formatResponse(
      { text: '', toolCalls: [{ id: 'c1', name: 't', arguments: '{}' }], finishReason: 'tool_calls' },
      { model: 'm', messages: [], stream: false },
    );
    expect(tools.choices[0].message.content).toBeNull();
  });
});

describe('codex backend (Responses wire)', () => {
  it('folds system into instructions, never role=system in input', () => {
    const { body } = codexBackend.buildRequest(
      { model: 'gpt-5.5-high', system: 'S', messages: [{ role: 'system', content: 'extra' }, { role: 'user', content: 'hi' }], stream: true } as any,
      JSON.stringify({ tokens: { access_token: 't', account_id: 'a' } }),
    );
    const b = JSON.parse(body);
    expect(b.instructions).toContain('S');
    expect(b.input.every((m: any) => m.role !== 'system')).toBe(true);
  });
  it('maps the picked choice id to model + effort', () => {
    const { body } = codexBackend.buildRequest({ model: 'gpt-5.6-sol-xhigh', messages: [], stream: true } as any, '{}');
    const b = JSON.parse(body);
    expect(b.model).toBe('gpt-5.6-sol');
    expect(b.reasoning.effort).toBe('xhigh');
  });
  it('prefers request reasoningEffort over an effort baked into the model id', () => {
    const { body } = codexBackend.buildRequest({
      model: 'gpt-5.6-sol-xhigh',
      messages: [],
      stream: true,
      reasoningEffort: 'low',
    } as any, '{}');
    const b = JSON.parse(body);
    expect(b.model).toBe('gpt-5.6-sol');
    expect(b.reasoning.effort).toBe('low');
  });
  it('applies request effort on a unique base model id', () => {
    const { body } = codexBackend.buildRequest({
      model: 'gpt-5.6-sol',
      messages: [],
      stream: true,
      reasoningEffort: 'high',
    } as any, '{}');
    const b = JSON.parse(body);
    expect(b.model).toBe('gpt-5.6-sol');
    expect(b.reasoning.effort).toBe('high');
  });
  it('maps terra/luna choice ids to the correct upstream model strings', () => {
    const terra = JSON.parse(codexBackend.buildRequest(
      { model: 'gpt-5.6-terra-high', messages: [], stream: true } as any, '{}',
    ).body);
    expect(terra.model).toBe('gpt-5.6-terra');
    expect(terra.reasoning.effort).toBe('high');
    const luna = JSON.parse(codexBackend.buildRequest(
      { model: 'gpt-5.6-luna-max', messages: [], stream: true } as any, '{}',
    ).body);
    expect(luna.model).toBe('gpt-5.6-luna');
    expect(luna.reasoning.effort).toBe('max');
    // 5.5 still resolves for backward compat
    const legacy = JSON.parse(codexBackend.buildRequest(
      { model: 'gpt-5.5-low', messages: [], stream: true } as any, '{}',
    ).body);
    expect(legacy.model).toBe('gpt-5.5');
    expect(legacy.reasoning.effort).toBe('low');
  });
  it('extractAuth tolerates a bare token (no JSON)', () => {
    const { headers } = codexBackend.buildRequest({ model: 'x', messages: [], stream: true } as any, 'bare-token');
    expect(headers.Authorization).toBe('Bearer bare-token');
  });

  it('requests encrypted reasoning content and omits the account header when none exists', () => {
    const { body, headers } = codexBackend.buildRequest(
      { model: 'gpt-5.5', messages: [], stream: true } as any,
      JSON.stringify({ tokens: { access_token: 't' } }),
    );
    expect(JSON.parse(body).include).toEqual(['reasoning.encrypted_content']);
    expect('chatgpt-account-id' in headers).toBe(false);
    const withAccount = codexBackend.buildRequest(
      { model: 'gpt-5.5', messages: [], stream: true } as any,
      JSON.stringify({ tokens: { access_token: 't', account_id: 'a-1' } }),
    );
    expect(withAccount.headers['chatgpt-account-id']).toBe('a-1');
  });

  it('falls back to the id_token chatgpt_account_id claim when no account_id is stored', () => {
    const idToken = `x.${Buffer.from(JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-jwt' },
    })).toString('base64url')}.y`;
    const { headers } = codexBackend.buildRequest(
      { model: 'gpt-5.5', messages: [], stream: true } as any,
      JSON.stringify({ tokens: { access_token: 't', id_token: idToken } }),
    );
    expect(headers['chatgpt-account-id']).toBe('acct-jwt');
    // A stored account_id still wins over the JWT claim.
    const stored = codexBackend.buildRequest(
      { model: 'gpt-5.5', messages: [], stream: true } as any,
      JSON.stringify({ tokens: { access_token: 't', id_token: idToken, account_id: 'acct-stored' } }),
    );
    expect(stored.headers['chatgpt-account-id']).toBe('acct-stored');
  });

  it('round-trips reasoning items with encrypted_content on same-family rebuilds', () => {
    const parsed = codexAgent.parseRequest('/v1/responses', {
      model: 'gpt-5.5',
      stream: true,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'thinking' }], encrypted_content: 'ENC_BLOB' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
      ],
    });
    // The reasoning item becomes a thinking part carrying the encrypted blob.
    expect(parsed.messages[1]).toMatchObject({
      role: 'assistant',
      parts: [{ type: 'thinking', text: 'thinking', signature: 'ENC_BLOB' }],
    });
    const { body } = codexBackend.buildRequest(
      { ...parsed, sourceFamily: 'responses' } as any,
      JSON.stringify({ tokens: { access_token: 't' } }),
    );
    const input = JSON.parse(body).input;
    expect(input.map((i: any) => i.type)).toEqual(['message', 'reasoning', 'message', 'message']);
    const reasoning = input[1];
    expect(reasoning.encrypted_content).toBe('ENC_BLOB');
    expect(reasoning.summary).toEqual([{ type: 'summary_text', text: 'thinking' }]);
    expect(reasoning.id).toMatch(/^rs_/);
    // The thinking-only turn produced no empty assistant message.
    expect(input.some((i: any) => i.type === 'message' && JSON.stringify(i.content).includes('thinking'))).toBe(false);
  });

  it('never replays reasoning blobs for cross-family sources', () => {
    const msgs = [{
      role: 'assistant' as const, content: '',
      parts: [{ type: 'thinking' as const, text: 't', signature: 'FOREIGN_SIG' }],
    }];
    const b = JSON.parse(codexBackend.buildRequest(
      { model: 'gpt-5.5', messages: msgs, stream: true, sourceFamily: 'messages' } as any, '{}',
    ).body);
    expect(JSON.stringify(b.input)).not.toContain('FOREIGN_SIG');
    expect(b.input.every((i: any) => i.type !== 'reasoning')).toBe(true);
    expect(b.input.filter((i: any) => i.role !== 'user')).toHaveLength(0); // thinking-only turn collapses; only the empty-input placeholder remains
  });

  it('treats response.incomplete as done and surfaces completed reasoning items as thinking', () => {
    const evs = codexBackend.parseStreamChunk([
      'data: {"type":"response.output_item.done","item":{"type":"reasoning","summary":[{"type":"summary_text","text":"thought"}],"encrypted_content":"ENC"}}',
      'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}',
    ].join('\n'));
    expect(evs).toEqual([
      { type: 'thinking_delta', text: 'thought' },
      { type: 'done', finishReason: 'max_output_tokens' },
    ]);
    // Non-reasoning non-function items are ignored without breaking the stream.
    const others = codexBackend.parseStreamChunk(
      'data: {"type":"response.output_item.done","item":{"type":"web_search_call","id":"ws_1"}}\ndata: {"type":"response.completed"}',
    );
    expect(others).toEqual([{ type: 'done', finishReason: 'stop' }]);
  });

  it('prefixes generated input item ids by type and hash-shortens them to 64 chars', () => {
    const longCall = 'call-' + 'x'.repeat(80);
    const { body } = codexBackend.buildRequest({
      model: 'gpt-5.5', stream: true,
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: longCall, name: 't', arguments: '{}' }] },
        { role: 'tool', content: 'ok', toolCallId: longCall },
        { role: 'user', content: 'go' },
      ],
    } as any, '{}');
    const input = JSON.parse(body).input;
    const fc = input.find((i: any) => i.type === 'function_call');
    expect(fc.id).toMatch(/^fc_/);
    expect([...fc.id].length).toBeLessThanOrEqual(64);
    expect(fc.call_id).toBe(longCall); // call_id correlation is never shortened
    const fco = input.find((i: any) => i.type === 'function_call_output');
    expect(fco.id).toBeUndefined(); // optional; ChatGPT rejects non-`fc` ids
    expect(fco.call_id).toBe(longCall);
    const msg = input.find((i: any) => i.type === 'message');
    expect(msg.id).toMatch(/^msg_/);
    const short = codexBackend.buildRequest({
      model: 'gpt-5.5', stream: true,
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 't', arguments: '{}' }] },
      ],
    } as any, '{}');
    expect(JSON.parse(short.body).input[0].id).toBe('fc_call_1');
  });

  it('parseStreamChunk pulls text delta and done', () => {
    const evs = codexBackend.parseStreamChunk('data: {"type":"response.output_text.delta","delta":"hi"}\ndata: {"type":"response.completed"}');
    expect(evs).toEqual([{ type: 'text', text: 'hi' }, { type: 'done', finishReason: 'stop' }]);
  });
});

describe('codex agent (Responses wire out)', () => {
  it('done-only response still emits opening events then completes', () => {
    const out = stream(codexAgent, [{ type: 'done' }]);
    expect(out).toContain('response.created');
    expect(out).toContain('response.output_item.added');
    expect(out).toContain('response.completed');
  });

  it('codexModelInfo uses catalog-known windows, an explicit option, or the 200k default', () => {
    expect(codexModelInfo('gpt-5.6-sol').context_window).toBe(272000);
    expect(codexModelInfo('gpt-5.6-sol').max_context_window).toBe(272000);
    expect(codexModelInfo('unlisted-model').context_window).toBe(200000);
    const custom = codexModelInfo('unlisted-model', 0, { contextWindow: 131072 });
    expect(custom.context_window).toBe(131072);
    // formatModels passes a catalog-provided window through.
    const listed = codexAgent.formatModels([{ id: 'x', model: 'x', contextWindow: 50000 }]);
    expect(listed.models[0].context_window).toBe(50000);
  });
});

describe('claude backend (Messages wire)', () => {
  it('first system block is the Claude Code identity + Bearer oauth', () => {
    const { headers, body, url } = claudeBackend.buildRequest(
      { model: 'claude-opus-4-8', system: 'real', messages: [{ role: 'user', content: 'hi' }], stream: true } as any,
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok' } }),
    );
    const b = JSON.parse(body);
    expect(b.system[0].text).toContain('x-anthropic-billing-header');
    expect(b.system[1].text).toContain('Claude Code');
    expect(b.system[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(headers.authorization).toBe('Bearer tok');
    expect(url).toContain('beta=true');
  });
  it('accepts long-lived token credentials', () => {
    const { headers } = claudeBackend.buildRequest(
      { model: 'claude-opus-4-8', messages: [], stream: true } as any,
      JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' }),
    );
    expect(headers.authorization).toBe('Bearer long-token');
  });
});

describe('claude agent effort', () => {
  it('reads output_config.effort and thinking type into COMMON', () => {
    expect(claudeRequestEffort({ output_config: { effort: 'high' } })).toBe('high');
    expect(claudeRequestEffort({ thinking: { type: 'enabled' } })).toBe('high');
    const r = claudeAgent.parseRequest('/v1/messages', {
      model: 'claude-asx-glm-5.2',
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(r.model).toBe('glm-5.2');
    expect(r.reasoningEffort).toBe('low');
  });
});

describe('claude agent done-only', () => {
  it('opens then closes the message even with no text', () => {
    const out = stream(claudeAgent, [{ type: 'done' }]);
    expect(out).toContain('message_start');
    expect(out).toContain('content_block_start');
    expect(out).toContain('message_stop');
  });
});

describe('zai backend (OpenAI chat completions)', () => {
  it('uses the coding endpoint and maps model ids', () => {
    const { url, headers, body } = zaiBackend.buildRequest(
      { model: 'glm-5.2[1m]', system: 'S', messages: [{ role: 'user', content: 'hi' }], stream: true } as any,
      'zai-key',
    );
    const b = JSON.parse(body);
    expect(url).toBe('https://api.z.ai/api/coding/paas/v4/chat/completions');
    expect(headers.Authorization).toBe('Bearer zai-key');
    expect(b.model).toBe('glm-5.2[1m]');
    expect(b.messages[0]).toEqual({ role: 'system', content: 'S' });
  });

  it('forwards thinking for an effort-bearing model, omits it for glm-4.5-air', () => {
    const withEffort = JSON.parse(zaiBackend.buildRequest(
      { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true, reasoningEffort: 'high' } as any, 'k',
    ).body);
    expect(withEffort.thinking).toEqual({ type: 'enabled' });
    const off = JSON.parse(zaiBackend.buildRequest(
      { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true, reasoningEffort: 'none' } as any, 'k',
    ).body);
    expect(off.thinking).toEqual({ type: 'disabled' });

    const air = JSON.parse(zaiBackend.buildRequest(
      { model: 'glm-4.5-air', messages: [{ role: 'user', content: 'hi' }], stream: true } as any, 'k',
    ).body);
    expect(air.thinking).toEqual({ type: 'disabled' });

    const cross = JSON.parse(zaiBackend.buildRequest(
      { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: true, sourceFamily: 'messages', reasoningEffort: 'high' } as any, 'k',
    ).body);
    expect(cross.thinking).toEqual({ type: 'disabled' });
  });

  it('parses GLM reasoning_content and array content parts', () => {
    const evs = zaiBackend.parseStreamChunk([
      'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}',
      'data: {"choices":[{"delta":{"content":[{"type":"text","text":"pong"}]},"finish_reason":"stop"}]}',
    ].join('\n'));
    expect(evs).toEqual([
      { type: 'thinking_delta', text: 'think' },
      { type: 'text', text: 'pong' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  it('flags z.ai overload codes/messages as retryable', () => {
    expect(isZaiOverload('{"error":{"code":"1305","message":"overloaded"}}')).toBe(true);
    expect(zaiBackend.isRetryable!(200, '{"error":{"code":"1305"}}')).toBe(true);
    expect(isZaiOverload('{"choices":[]}')).toBe(false);
  });
});
