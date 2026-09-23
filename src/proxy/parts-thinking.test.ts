// COMMON parts coverage (PROXY_PROTOCOL Phases 2-4): image parts, thinking, native
// builtins — and the "agent can't carry the event" drop rules.
import { describe, it, expect, afterEach } from 'vitest';
import { grokAgent, grokBackend } from './adapters/grok.js';
import { codexAgent, codexBackend } from './adapters/codex.js';
import { claudeAgent, claudeBackend } from './adapters/claude.js';
import { agyAgent, agyBackend } from './adapters/agy.js';
import { zaiBackend } from './adapters/zai.js';
import { chatMessagesFromCommon } from './adapters/util.js';
import { clearRemoteModelCache } from './models.js';
import type { StreamCtx, CommonEvent, CommonRequest } from './types.js';

afterEach(() => clearRemoteModelCache());

const ctx = (model = 'm'): StreamCtx => ({ id: 'id1', created: 1, model, first: true });
const stream = (a: any, evs: CommonEvent[]) => {
  const c = ctx();
  return evs.map((e) => a.formatStreamChunk(e, c)).join('');
};

const PNG_B64 = 'QUJD'; // tiny base64 fixture, not a real image

// --- Phase 2: image parts ------------------------------------------------------

describe('image parts (Phase 2)', () => {
  it('claude agent parses image blocks into parts; content keeps the text fallback', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
        ],
      }],
    });
    expect(r.messages[0].content).toBe('look at this');
    expect(r.messages[0].parts).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'image', mime: 'image/png', data: PNG_B64 },
    ]);
  });

  it('claude image part round-trips into a claude backend body', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }, { type: 'text', text: 'x' }] }],
    });
    const { body } = claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: r.messages } as any, 'tok');
    const blocks = JSON.parse(body).messages[0].content;
    expect(blocks).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
      { type: 'text', text: 'x' },
    ]);
  });

  it('claude image part crosses into a codex input_image item', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }, { type: 'text', text: 'x' }] }],
    });
    const { body } = codexBackend.buildRequest(
      { model: 'gpt-5.5', stream: true, messages: r.messages } as any,
      JSON.stringify({ tokens: { access_token: 't' } }),
    );
    const content = JSON.parse(body).input[0].content;
    expect(content).toEqual([
      { type: 'input_image', image_url: `data:image/png;base64,${PNG_B64}` },
      { type: 'input_text', text: 'x' },
    ]);
  });

  it('codex input_image parses into parts and round-trips through claude as an image block', () => {
    const r = codexAgent.parseRequest('/v1/responses', {
      model: 'm',
      input: [{ type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'see' },
        { type: 'input_image', image_url: `data:image/png;base64,${PNG_B64}` },
      ] }],
    });
    expect(r.messages[0].parts).toEqual([
      { type: 'text', text: 'see' },
      { type: 'image', mime: 'image/png', data: PNG_B64 },
    ]);
    const { body } = claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: r.messages } as any, 'tok');
    expect(JSON.parse(body).messages[0].content[1]).toEqual({
      type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
    });
  });

  it('agy inlineData parses into parts and round-trips into claude image blocks', () => {
    const r = agyAgent.parseRequest('/v1beta/models/g:generateContent', {
      contents: [{ role: 'user', parts: [{ text: 'see' }, { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }] }],
    });
    expect(r.messages[0].parts).toEqual([
      { type: 'text', text: 'see' },
      { type: 'image', mime: 'image/jpeg', data: 'AAAA' },
    ]);
    const { body } = claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: r.messages } as any, 'tok');
    expect(JSON.parse(body).messages[0].content).toEqual([
      { type: 'text', text: 'see' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
    ]);
  });

  it('agy backend rebuilds inlineData from parts', () => {
    const { body } = agyBackend.buildRequest({
      model: 'gemini-2.5-pro', stream: true,
      messages: [{ role: 'user', content: 'see', parts: [{ type: 'text', text: 'see' }, { type: 'image', mime: 'image/png', data: PNG_B64 }] }],
    } as any, 'key');
    expect(JSON.parse(body).contents[0].parts).toEqual([
      { text: 'see' }, { inlineData: { mimeType: 'image/png', data: PNG_B64 } },
    ]);
  });

  it('chat-completions image_url parses into parts and rebuilds as data: URLs', () => {
    const r = grokAgent.parseRequest('/v1/chat/completions', {
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'see' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } },
      ] }],
    });
    expect(r.messages[0].parts).toEqual([
      { type: 'text', text: 'see' },
      { type: 'image', mime: 'image/png', data: PNG_B64 },
    ]);
    const rebuilt = chatMessagesFromCommon(undefined, r.messages);
    expect(rebuilt[0].content).toEqual([
      { type: 'text', text: 'see' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } },
    ]);
  });

  it('agy backend emits image events for upstream inlineData parts', () => {
    const evs = agyBackend.parseStreamChunk(
      'data: {"candidates":[{"content":{"role":"model","parts":[{"inlineData":{"mimeType":"image/png","data":"AAAA"}}]}}]}\n\n',
    );
    expect(evs).toEqual([{ type: 'image', mime: 'image/png', data: 'AAAA' }]);
    // and the agy agent frames the event back as inlineData
    const out = stream(agyAgent, [{ type: 'image', mime: 'image/png', data: 'AAAA' }]);
    expect(out).toContain('"inlineData":{"mimeType":"image/png","data":"AAAA"}');
  });
});

// --- Phase 3: thinking ----------------------------------------------------------

describe('thinking (Phase 3)', () => {
  it('claude agent surfaces body.thinking as COMMON thinking', () => {
    const on = claudeAgent.parseRequest('/v1/messages', { messages: [], thinking: { type: 'enabled' } });
    expect(on.thinking).toBe('enabled');
    const off = claudeAgent.parseRequest('/v1/messages', { messages: [], thinking: { type: 'disabled' } });
    expect(off.thinking).toBe('disabled');
    const auto = claudeAgent.parseRequest('/v1/messages', { messages: [], thinking: { type: 'adaptive' } });
    expect(auto.thinking).toBe('auto');
  });

  it('claude backend keeps thinking enabled only for same-family sources', () => {
    const base = { model: 'claude-opus-4-8', stream: true, messages: [], thinking: 'enabled' } as any;
    const same = JSON.parse(claudeBackend.buildRequest({ ...base, sourceFamily: 'messages' }, 'tok').body);
    expect(same.thinking).toEqual({ type: 'enabled', budget_tokens: 10000 });
    const cross = JSON.parse(claudeBackend.buildRequest({ ...base, sourceFamily: 'responses' }, 'tok').body);
    expect(cross.thinking).toEqual({ type: 'disabled' });
    const unmarked = JSON.parse(claudeBackend.buildRequest({ ...base, thinking: undefined, sourceFamily: undefined } as any, 'tok').body);
    expect(unmarked.thinking).toEqual({ type: 'disabled' });
  });

  it('signed thinking parts replay only for same-family builds', () => {
    const msgs = [{
      role: 'assistant' as const, content: 'ok',
      parts: [
        { type: 'thinking' as const, text: 'prior', signature: 'SIG' },
        { type: 'text' as const, text: 'ok' },
      ],
    }];
    const same = JSON.parse(claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: msgs, sourceFamily: 'messages' } as any, 'tok').body);
    expect(same.messages[0].content[0]).toEqual({ type: 'thinking', thinking: 'prior', signature: 'SIG' });
    const cross = JSON.parse(claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: msgs, sourceFamily: 'responses' } as any, 'tok').body);
    expect(cross.messages[0].content).toEqual([{ type: 'text', text: 'ok' }]); // unsigned replay never leaves the proxy
  });

  it('redacted_thinking survives as an opaque signature-only block on same-family builds', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [{ role: 'assistant', content: [
        { type: 'redacted_thinking', data: 'ENC_BLOB' },
        { type: 'text', text: 'done' },
      ] }],
    });
    expect(r.messages[0].parts?.[0]).toEqual({ type: 'thinking', text: '', signature: 'ENC_BLOB', opaque: true });
    const same = JSON.parse(claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: r.messages, sourceFamily: 'messages' } as any, 'tok').body);
    expect(same.messages[0].content[0]).toEqual({ type: 'redacted_thinking', data: 'ENC_BLOB' });
    const cross = JSON.parse(claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: r.messages, sourceFamily: 'responses' } as any, 'tok').body);
    expect(cross.messages[0].content).toEqual([{ type: 'text', text: 'done' }]);
  });

  it('claude backend parses thinking + signature deltas into thinking_delta events', () => {
    const evs = claudeBackend.parseStreamChunk([
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"SIG1"}}',
      '',
    ].join('\n'));
    expect(evs).toEqual([
      { type: 'thinking_delta', text: 'hmm' },
      { type: 'thinking_delta', signature: 'SIG1' },
    ]);
  });

  it('claude agent frames thinking_delta as thinking blocks with signature_delta', () => {
    const out = stream(claudeAgent, [
      { type: 'thinking_delta', text: 'hmm' },
      { type: 'thinking_delta', signature: 'SIG1' },
      { type: 'text', text: 'answer' },
      { type: 'done' },
    ]);
    expect(out).toContain('"type":"thinking"');
    expect(out).toContain('"type":"thinking_delta","thinking":"hmm"');
    expect(out).toContain('"type":"signature_delta","signature":"SIG1"');
    // thinking block closes before the text block opens; both are distinct indices.
    expect(out).toMatch(/content_block_stop","index":0/);
    expect(out).toMatch(/content_block_start","index":1,"content_block":\{"type":"text"/);
    expect(out).toContain('"stop_reason":"end_turn"');
  });

  it('thinking-only streams still terminate with a valid message (no empty-text padding)', () => {
    const out = stream(claudeAgent, [{ type: 'thinking_delta', text: 'x' }, { type: 'done' }]);
    expect(out).toContain('message_stop');
    expect(out).not.toContain('"type":"text"'); // the thinking block itself satisfied content
  });

  it('agents without a thinking carrier drop thinking_delta safely — never a premature DONE', () => {
    // codex agent: thinking events produce no output and must NOT be treated as done.
    const c = ctx();
    expect(codexAgent.formatStreamChunk({ type: 'thinking_delta', text: 'hmm' }, c)).not.toContain('response.completed');
    const done = codexAgent.formatStreamChunk({ type: 'done' }, c);
    expect(done).toContain('response.completed');

    // grok agent frames thinking as reasoning_content deltas (its own extension field).
    const out = stream(grokAgent, [{ type: 'thinking_delta', text: 'hmm' }, { type: 'done' }]);
    expect(out).toContain('"reasoning_content":"hmm"');
    expect(out).toContain('data: [DONE]');

    // agy agent frames thinking as a thought:true part.
    const aout = stream(agyAgent, [{ type: 'thinking_delta', text: 'hmm' }, { type: 'done' }]);
    expect(aout).toContain('"thought":true');
  });

  it('codex reasoning summaries and grok reasoning_content parse into thinking_delta', () => {
    const codexEvs = codexBackend.parseStreamChunk(
      'data: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}\n\n',
    );
    expect(codexEvs).toEqual([{ type: 'thinking_delta', text: 'thinking...' }]);
    const grokEvs = grokBackend.parseStreamChunk(
      'data: {"choices":[{"delta":{"reasoning_content":"ponder","content":"hi"},"finish_reason":"stop"}]}\n\n',
    );
    expect(grokEvs).toEqual([
      { type: 'thinking_delta', text: 'ponder' },
      { type: 'text', text: 'hi' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  it('agy thought parts parse into thinking_delta and rebuild is dropped (CoT is output-only)', () => {
    const evs = agyBackend.parseStreamChunk(
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"cot","thought":true},{"text":"answer"}]}}]}\n\n',
    );
    expect(evs).toEqual([
      { type: 'thinking_delta', text: 'cot' },
      { type: 'text', text: 'answer' },
    ]);
    const r = agyAgent.parseRequest('/v1beta/models/g:generateContent', {
      contents: [{ role: 'model', parts: [{ text: 'cot', thought: true }, { text: 'answer' }] }],
    });
    expect(r.messages[0].parts?.[0]).toEqual({ type: 'thinking', text: 'cot' });
    expect(r.messages[0].content).toBe('answer'); // thought text stays out of the text fallback
    const { body } = agyBackend.buildRequest({ model: 'g', stream: true, messages: r.messages } as any, 'k');
    expect(JSON.parse(body).contents[0].parts).toEqual([{ text: 'answer' }]);
  });

  it('agy backend maps COMMON thinking onto thinkingConfig', () => {
    const req = { model: 'g', stream: true, messages: [] } as CommonRequest;
    const on = JSON.parse(agyBackend.buildRequest({ ...req, thinking: 'enabled' }, 'k').body);
    expect(on.generationConfig.thinkingConfig).toEqual({ includeThoughts: true });
    const off = JSON.parse(agyBackend.buildRequest({ ...req, thinking: 'disabled' }, 'k').body);
    expect(off.generationConfig.thinkingConfig).toEqual({ includeThoughts: false, thinkingBudget: 0 });
  });

  it('zai backend maps COMMON thinking onto its thinking field', () => {
    const req = { model: 'glm-5.2', stream: true, messages: [] } as CommonRequest;
    const off = JSON.parse(zaiBackend.buildRequest({ ...req, thinking: 'disabled' }, 'k').body);
    expect(off.thinking).toEqual({ type: 'disabled' });
    const on = JSON.parse(zaiBackend.buildRequest({ ...req, thinking: 'enabled' }, 'k').body);
    expect(on.thinking).toEqual({ type: 'enabled' });
  });
});

// --- Phase 4: native builtins ----------------------------------------------------

describe('native builtins (Phase 4)', () => {
  it('claude web_search_* parses as native web_search and maps onto codex web_search', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [], tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
    });
    expect(r.tools?.[0].native).toEqual({ kind: 'web_search', raw: { type: 'web_search_20250305', name: 'web_search', max_uses: 5 } });
    const { body } = codexBackend.buildRequest(
      { model: 'gpt-5.5', stream: true, messages: [], tools: r.tools } as any,
      JSON.stringify({ tokens: { access_token: 't' } }),
    );
    expect(JSON.parse(body).tools).toEqual([{ type: 'web_search' }]);
  });

  it('codex web_search parses as native and maps onto claude web_search_20250305', () => {
    const r = codexAgent.parseRequest('/v1/responses', {
      model: 'm', input: [], tools: [{ type: 'web_search' }],
    });
    expect(r.tools?.[0].native?.kind).toBe('web_search');
    const { body } = claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: [], tools: r.tools } as any, 'tok');
    expect(JSON.parse(body).tools).toEqual([{ type: 'web_search_20250305', name: 'web_search' }]);
  });

  it('gemini google_search parses as native web_search and round-trips', () => {
    const r = agyAgent.parseRequest('/v1beta/models/g:generateContent', {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [{ google_search: {} }, { url_context: {} }],
    });
    expect(r.tools?.map((t) => t.native?.kind)).toEqual(['web_search', 'gemini_builtin']);
    const { body } = agyBackend.buildRequest({ model: 'g', stream: true, messages: [], tools: r.tools } as any, 'k');
    expect(JSON.parse(body).tools).toEqual([{ google_search: {} }, { url_context: {} }]);
    // and onto claude as web_search + a dropped unknown (url_context has no anthropic kind)
    const cl = JSON.parse(claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: [], tools: r.tools } as any, 'tok').body);
    expect(cl.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search' }]);
  });

  it('unknown builtins never become fake function schemas on chat-completions backends', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [], tools: [{ type: 'computer_20250124', name: 'computer', display_width_px: 1024 }],
    });
    const grok = JSON.parse(grokBackend.buildRequest({ model: 'grok-build', stream: true, messages: [], tools: r.tools } as any, 'k').body);
    expect(grok.tools).toBeUndefined(); // native-only tool list -> dropped entirely
    const zai = JSON.parse(zaiBackend.buildRequest({ model: 'glm-5.2', stream: true, messages: [], tools: r.tools } as any, 'k').body);
    expect(zai.tools).toBeUndefined();
  });

  it('anthropic bash builtin crosses wire with its published input schema', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [], tools: [{ type: 'bash_20250124', name: 'bash' }],
    });
    const grok = JSON.parse(grokBackend.buildRequest({ model: 'grok-build', stream: true, messages: [], tools: r.tools } as any, 'k').body);
    expect(grok.tools).toHaveLength(1);
    expect(grok.tools[0].function.name).toBe('bash');
    expect(Object.keys(grok.tools[0].function.parameters.properties)).toEqual(['command', 'restart']);
  });

  it('anthropic builtins replay verbatim on a claude backend', () => {
    const r = claudeAgent.parseRequest('/v1/messages', {
      messages: [], tools: [{ type: 'text_editor_20250124', name: 'str_replace_editor' }],
    });
    const { body } = claudeBackend.buildRequest({ model: 'claude-opus-4-8', stream: true, messages: [], tools: r.tools } as any, 'tok');
    expect(JSON.parse(body).tools).toEqual([{ type: 'text_editor_20250124', name: 'str_replace_editor' }]);
  });
});
