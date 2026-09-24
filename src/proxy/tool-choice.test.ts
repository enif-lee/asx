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
