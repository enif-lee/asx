import { describe, it, expect } from 'vitest';
import { normalizeToolChoice, chatToolChoice, responsesToolChoice, anthropicToolChoice, geminiToolConfig } from './tool-choice.js';
import { claudeAgent, claudeBackend, claudeInputSchema } from './adapters/claude.js';
import { codexBackend } from './adapters/codex.js';
import { grokAgent } from './adapters/grok.js';
import { agyAgent } from './adapters/agy.js';
import { secondarySurfaceAccepts } from './wire-family.js';

describe('COMMON tool_choice', () => {
  it('normalizes every wire shape', () => {
    expect(normalizeToolChoice('auto')).toBe('auto');
    expect(normalizeToolChoice('required')).toBe('required');
    expect(normalizeToolChoice({ type: 'function', function: { name: 'spawn' } })).toEqual({ type: 'tool', name: 'spawn' });
    expect(normalizeToolChoice({ type: 'function', name: 'spawn' })).toEqual({ type: 'tool', name: 'spawn' });
    expect(normalizeToolChoice({ type: 'custom', name: 'apply_patch' })).toEqual({ type: 'tool', name: 'apply_patch' });
    expect(normalizeToolChoice({ type: 'tool', name: 'x' })).toEqual({ type: 'tool', name: 'x' });
    expect(normalizeToolChoice({ type: 'any' })).toBe('required');
    expect(normalizeToolChoice({ type: 'none' })).toBe('none');
    expect(normalizeToolChoice(undefined)).toBeUndefined();
  });

  it('renders per backend wire', () => {
    const t = { type: 'tool' as const, name: 'spawn' };
    expect(chatToolChoice(t)).toEqual({ type: 'function', function: { name: 'spawn' } });
    expect(responsesToolChoice(t)).toEqual({ type: 'function', name: 'spawn' });
    expect(responsesToolChoice({ type: 'tool', name: 'apply_patch' }, new Set(['apply_patch']))).toEqual({ type: 'custom', name: 'apply_patch' });
    expect(anthropicToolChoice(t)).toEqual({ type: 'tool', name: 'spawn' });
    expect(anthropicToolChoice('required')).toEqual({ type: 'any' });
    expect(geminiToolConfig(t)).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['spawn'] } });
  });

  it('carries an OpenAI chat tool_choice to Claude and Codex backends', () => {
    const common = grokAgent.parseRequest('/v1/chat/completions', {
      model: 'm', messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'spawn', parameters: { type: 'object', properties: {} } } }],
      tool_choice: { type: 'function', function: { name: 'spawn' } },
    });
    const claudeBody = JSON.parse(String(claudeBackend.buildRequest({ ...common, model: 'claude-sonnet-5' }, JSON.stringify({ claudeAiOauth: { accessToken: 't' } })).body));
    expect(claudeBody.tool_choice).toMatchObject({ type: 'tool', name: 'spawn' });
    const codexBody = JSON.parse(String(codexBackend.buildRequest({ ...common, model: 'gpt-5.5' }, JSON.stringify({ tokens: { access_token: 't' } })).body));
    expect(codexBody.tool_choice).toEqual({ type: 'function', name: 'spawn' });
  });

  it('parses Gemini functionCallingConfig and Anthropic tool_choice', () => {
    const g = agyAgent.parseRequest('/v1beta/models/m:generateContent', { contents: [], toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['f'] } } });
    expect(g.toolChoice).toEqual({ type: 'tool', name: 'f' });
    const c = claudeAgent.parseRequest('/v1/messages', { messages: [], tool_choice: { type: 'any' } });
    expect(c.toolChoice).toBe('required');
  });
});

describe('Claude input_schema unions', () => {
  it('keeps conflicting property declarations from every union branch', () => {
    const schema = { anyOf: [
      { type: 'object', properties: { kind: { const: 'text' }, value: { type: 'string' } }, required: ['kind', 'value'] },
      { type: 'object', properties: { kind: { const: 'count' }, value: { type: 'integer' } }, required: ['kind', 'value'] },
    ] };
    const out = claudeInputSchema(schema);
    expect(out.properties.kind).toEqual({ anyOf: [{ const: 'text' }, { const: 'count' }] });
    expect(out.properties.value).toEqual({ anyOf: [{ type: 'string' }, { type: 'integer' }] });
    expect(out.required).toEqual(['kind', 'value']);
    expect(schema.anyOf).toHaveLength(2);
  });

  it('folds every root combinator and retains conjunctive property constraints', () => {
    const out = claudeInputSchema({
      allOf: [
        { properties: { count: { type: 'integer', minimum: 0 } }, required: ['count'] },
        { properties: { count: { type: 'integer', maximum: 5 } } },
      ],
      anyOf: [{ properties: { label: { type: 'string' } } }, { properties: { other: { type: 'boolean' } } }],
    });
    expect(out).not.toHaveProperty('allOf');
    expect(out).not.toHaveProperty('anyOf');
    expect(out.properties.count).toEqual({ allOf: [{ type: 'integer', minimum: 0 }, { type: 'integer', maximum: 5 }] });
    expect(out.required).toEqual(['count']);
    expect(out.properties.label).toEqual({ type: 'string' });
  });

  it('keeps root requirements whose properties are declared by a later combinator', () => {
    const out = claudeInputSchema({
      required: ['x'],
      anyOf: [{ properties: { a: { type: 'string' } } }, { properties: { b: { type: 'string' } } }],
      allOf: [{ properties: { x: { type: 'integer' } } }],
    });
    expect(out.required).toEqual(['x']);
    expect(out.properties.x).toEqual({ type: 'integer' });
  });

  it('merges top-level oneOf/anyOf into one object schema', () => {
    const s = claudeInputSchema({
      oneOf: [
        { type: 'object', properties: { task: { type: 'string' }, model: { type: 'string' } }, required: ['task'] },
        { type: 'object', properties: { task: { type: 'string' }, resume_from: { type: 'string' } }, required: ['task', 'resume_from'] },
      ],
    });
    expect(s.oneOf).toBeUndefined();
    expect(s.type).toBe('object');
    expect(Object.keys(s.properties).sort()).toEqual(['model', 'resume_from', 'task']);
    expect(s.required).toEqual(['task']);
    expect(s.description).toContain('Accepts one of');
    const all = claudeInputSchema({ allOf: [{ properties: { a: {} }, required: ['a'] }, { properties: { b: {} }, required: ['b'] }] });
    expect(all.required.sort()).toEqual(['a', 'b']);
    expect(claudeInputSchema(undefined)).toEqual({ type: 'object', properties: {} });
  });
});

describe('xAI responses secondary surface', () => {
  it('only passes bodies xAI can parse', () => {
    expect(secondarySurfaceAccepts('grok', 'responses', { tools: [{ type: 'web_search' }, { type: 'function', name: 'f' }], input: [{ type: 'message' }] })).toBe(true);
    expect(secondarySurfaceAccepts('grok', 'responses', { tools: [{ type: 'custom', name: 'apply_patch' }] })).toBe(false);
    expect(secondarySurfaceAccepts('grok', 'responses', { input: [{ type: 'reasoning', encrypted_content: 'x' }] })).toBe(false);
    expect(secondarySurfaceAccepts('claude', 'messages', { tools: [{ type: 'custom' }] })).toBe(true);
  });
});

describe('codex backend call ids', () => {
  it('synthesizes missing call ids and pairs id-less results in order', () => {
    const b = JSON.parse(String(codexBackend.buildRequest({
      model: 'gpt-5.5', stream: true, messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', toolCalls: [{ id: '', name: 'a', arguments: '{}' }, { id: '', name: 'b', arguments: '{}' }] },
        { role: 'tool', content: 'ra' },
        { role: 'tool', content: 'rb' },
      ],
    } as any, JSON.stringify({ tokens: { access_token: 't' } })).body));
    const calls = b.input.filter((i: any) => i.type === 'function_call');
    const outs = b.input.filter((i: any) => i.type === 'function_call_output');
    expect(calls.map((c: any) => c.call_id)).toEqual(['call_asx_1', 'call_asx_2']);
    expect(outs.map((o: any) => o.call_id)).toEqual(['call_asx_1', 'call_asx_2']);
  });
});

describe('forced tool_choice fallback', () => {
  it('detects the Anthropic rejection in a raw JSON body and downgrades learned models', async () => {
    const { isForcedToolChoiceUnsupported, CLAUDE_NO_FORCED_TOOL_CHOICE } = await import('./adapters/claude.js');
    const raw = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } });
    expect(isForcedToolChoiceUnsupported(400, raw)).toBe(true);
    expect(isForcedToolChoiceUnsupported(400, '{"error":"other"}')).toBe(false);
    CLAUDE_NO_FORCED_TOOL_CHOICE.add('claude-opus-5-5');
    const b = JSON.parse(String(claudeBackend.buildRequest({ model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'f', parameters: { type: 'object' } }], toolChoice: { type: 'tool', name: 'f' } } as any, 'tok').body));
    expect(b.tool_choice).toEqual({ type: 'auto' });
    CLAUDE_NO_FORCED_TOOL_CHOICE.clear();
  });
});

describe('Claude Code context window cap', () => {
  it('only lowers the 200k assumption', async () => {
    const { claudeContextCap } = await import('./inject.js');
    const w = new Map([['a', 128_000], ['b', 400_000]]);
    expect(claudeContextCap(['a', 'b'], w)).toBe(128_000);
    expect(claudeContextCap(['b'], w)).toBeUndefined();
    expect(claudeContextCap(['x'], w)).toBeUndefined();
  });
});

describe('tool-result images across wires', () => {
  const img = { type: 'image' as const, mime: 'image/png', data: 'AAAA' };
  const msgs: any[] = [
    { role: 'user', content: 'look' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'Read', arguments: '{}' }, { id: 'c2', name: 'Read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: '', parts: [img] },
    { role: 'tool', toolCallId: 'c2', content: 'text only' },
    { role: 'user', content: 'what colour?' },
  ];
  it('chat wire: images follow the contiguous tool messages as a user message', async () => {
    const { chatMessagesFromCommon } = await import('./adapters/util.js');
    const out = chatMessagesFromCommon(undefined, msgs);
    expect(out.map((m: any) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user', 'user']);
    expect(out[4].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } });
  });
  it('responses wire: images follow the function_call_outputs as input_image', async () => {
    const { messagesToInput } = await import('./adapters/codex.js');
    const out = messagesToInput(msgs, false);
    const kinds = out.map((i: any) => i.type + (i.role ? `:${i.role}` : ''));
    expect(kinds).toEqual(['message:user', 'function_call', 'function_call', 'function_call_output', 'function_call_output', 'message:user', 'message:user']);
    expect(out[5].content[1]).toEqual({ type: 'input_image', image_url: 'data:image/png;base64,AAAA' });
  });
  it('drops nameless tool calls and their results before dispatch', async () => {
    const { dropNamelessToolCalls } = await import('../gateway/server.js');
    const r = dropNamelessToolCalls({ messages: [
      { role: 'assistant', content: '', toolCalls: [{ id: 'x', name: '' }] },
      { role: 'tool', toolCallId: 'x', content: 'r' },
      { role: 'user', content: 'go' },
    ] } as any);
    expect(r.messages).toEqual([{ role: 'user', content: 'go' }]);
  });
});

describe('Claude Code slot roles', () => {
  it('fills OPUS/SONNET/HAIKU/FABLE by role from the backend account', async () => {
    const { pickClaudeSlotModels } = await import('./inject.js');
    expect(pickClaudeSlotModels(['edr.claude Claude Fable 5', 'edr.claude Claude Fable 5.1', 'edr.claude Claude Opus 5.5', 'edr.claude Claude Sonnet 5', 'ef.codex GPT 5.5']))
      .toEqual(['edr.claude Claude Opus 5.5', 'edr.claude Claude Sonnet 5', 'edr.claude Claude Sonnet 5', 'edr.claude Claude Fable 5']);
    expect(pickClaudeSlotModels(['ef.codex GPT 5.5', 'ef.codex GPT 5.6 Luna', 'ef.codex GPT 5.6 Sol', 'ef.codex GPT 5.6 Terra']))
      .toEqual(['ef.codex GPT 5.6 Sol', 'ef.codex GPT 5.5', 'ef.codex GPT 5.6 Luna', 'ef.codex GPT 5.6 Sol']);
    expect(pickClaudeSlotModels(['pg Grok 4.5', 'pg Grok 4.6', 'pg Grok 4.7', 'pg Grok 4.7 Fast']))
      .toEqual(['pg Grok 4.7', 'pg Grok 4.5', 'pg Grok 4.7 Fast', 'pg Grok 4.7']);
  });
});

describe('codex view_image output', () => {
  it('parses content-item function_call_output into image parts', async () => {
    const { codexAgent } = await import('./adapters/codex.js');
    const r = codexAgent.parseRequest('/v1/responses', { model: 'm', input: [
      { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,QUJD' }] },
    ] });
    const tool = r.messages.find((m) => m.role === 'tool')!;
    expect(tool.parts).toEqual([{ type: 'image', mime: 'image/png', data: 'QUJD' }]);
    expect(tool.content).toBe('');
  });
});

describe('codex sqlite state', () => {
  it('adopts scratch-only databases without touching the user copy', async () => {
    const fsm = await import('node:fs'); const osm = await import('node:os'); const pm = await import('node:path');
    const { adoptCodexSqlite } = await import('./inject.js');
    const user = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'cx-user-'));
    const scratch = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'cx-scratch-'));
    fsm.writeFileSync(pm.join(scratch, 'new_1.sqlite'), 'scratch-only');
    fsm.writeFileSync(pm.join(scratch, 'state_5.sqlite'), 'scratch-dup');
    fsm.writeFileSync(pm.join(user, 'state_5.sqlite'), 'user');
    fsm.writeFileSync(pm.join(user, 'state_5.sqlite-wal'), 'user-wal');
    fsm.symlinkSync(pm.join(user, 'state_5.sqlite-wal'), pm.join(scratch, 'state_5.sqlite-wal'));
    adoptCodexSqlite(scratch, user);
    expect(fsm.readFileSync(pm.join(user, 'new_1.sqlite'), 'utf8')).toBe('scratch-only');
    expect(fsm.readFileSync(pm.join(user, 'state_5.sqlite'), 'utf8')).toBe('user');
    expect(fsm.readFileSync(pm.join(user, 'state_5.sqlite-wal'), 'utf8')).toBe('user-wal');
    expect(fsm.readdirSync(scratch).filter((n) => n.includes('.sqlite'))).toEqual([]);
  });

  it('points Codex sqlite_home at the user home and never links sqlite files', async () => {
    const fsm = await import('node:fs'); const osm = await import('node:os'); const pm = await import('node:path');
    const { injectProxyEndpoint } = await import('./inject.js');
    const home = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'cx-home-'));
    fsm.mkdirSync(pm.join(home, '.codex'));
    fsm.writeFileSync(pm.join(home, '.codex', 'state_5.sqlite'), 'x');
    const tmp = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'cx-tmp-'));
    const env: NodeJS.ProcessEnv = { HOME: home };
    await injectProxyEndpoint('codex', env, 'http://127.0.0.1:1', tmp, 'codex', undefined, ['m']);
    const cfg = fsm.readFileSync(pm.join(env.CODEX_HOME!, 'config.toml'), 'utf8');
    expect(cfg).toContain(`sqlite_home = ${JSON.stringify(pm.join(home, '.codex'))}`);
    expect(fsm.existsSync(pm.join(env.CODEX_HOME!, 'state_5.sqlite'))).toBe(false);
  });
});

describe('codex prompt cache key', () => {
  it('shares one key across tool-less side calls with the same system prompt', async () => {
    const { codexCacheKey } = await import('./adapters/codex.js');
    const monitor = 'You are a security monitor for autonomous AI coding agents. '.repeat(50);
    const a = codexCacheKey(monitor, { messages: [{ role: 'user', content: 'transcript A' }] } as any);
    const b = codexCacheKey(monitor, { messages: [{ role: 'user', content: 'transcript B' }] } as any);
    expect(a).toBe(b);
    expect(codexCacheKey(monitor + 'x', { messages: [{ role: 'user', content: 'transcript A' }] } as any)).not.toBe(a);
    // Normal turns (with tools) stay keyed per conversation.
    const tools = [{ name: 'Bash' }];
    const s1 = codexCacheKey('sys', { tools, messages: [{ role: 'user', content: 'task 1' }] } as any);
    const s2 = codexCacheKey('sys', { tools, messages: [{ role: 'user', content: 'task 2' }] } as any);
    expect(s1).not.toBe(s2);
    expect(codexCacheKey('sys', { tools, messages: [{ role: 'user', content: 'task 1' }, { role: 'assistant', content: 'x' }] } as any)).toBe(s1);
  });
});
