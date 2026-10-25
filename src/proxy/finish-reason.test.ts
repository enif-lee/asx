import { describe, expect, it } from 'vitest';
import { claudeAgent, claudeBackend } from './adapters/claude.js';
import { codexAgent, codexBackend } from './adapters/codex.js';
import { agyAgent, agyBackend } from './adapters/agy.js';
import { grokAgent } from './adapters/grok.js';
import { forEachUpstreamEvent, startProxy } from './server.js';
import type { BackendAdapter, CommonEvent, CommonRequest, StreamCtx } from './types.js';

const req: CommonRequest = { model: 'test', messages: [], stream: false };
const ctx = (): StreamCtx => ({ id: 'test', created: 1, model: 'test', first: true });
const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

async function parse(backend: BackendAdapter, frames: unknown[]) {
  const events: CommonEvent[] = [];
  await forEachUpstreamEvent(new Response(frames.map(data).join('')).body!, backend, (event) => { events.push(event); });
  return events;
}

describe('upstream terminal reasons', () => {
  it('retains Claude stop reasons until message_stop and isolates concurrent parsers', async () => {
    const frames = (reason: string) => [
      { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    const [limited, refused] = await Promise.all([
      parse(claudeBackend, frames('max_tokens')), parse(claudeBackend, frames('refusal')),
    ]);
    expect(limited.filter((e) => e.type === 'done')).toEqual([{ type: 'done', finishReason: 'max_tokens' }]);
    expect(refused).toContainEqual({ type: 'done', finishReason: 'refusal' });
    expect(limited.some((e) => e.type === 'usage')).toBe(true);
  });

  it.each(['max_output_tokens', 'content_filter'])('retains Codex incomplete reason %s', async (reason) => {
    expect(await parse(codexBackend, [{ type: 'response.incomplete', response: { incomplete_details: { reason } } }]))
      .toContainEqual({ type: 'done', finishReason: reason });
  });

  it.each(['max_messages', 'steered', undefined])('keeps Responses-only incomplete states: %s', async (reason) => {
    const events = await parse(codexBackend, [{ type: 'response.incomplete', response: { incomplete_details: { reason } } }]);
    const done = events.find((e) => e.type === 'done')!;
    const response = codexAgent.formatResponse({ text: '', finishReason: done.finishReason }, req);
    expect(response.status).toBe('incomplete');
    if (reason) expect(response.incomplete_details).toEqual({ reason });
  });

  it.each([false, true])('surfaces Gemini prompt blocks (Code Assist envelope: %s)', async (wrapped) => {
    const response = { promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'Blocked prompt' }, usageMetadata: { promptTokenCount: 3 } };
    const events = await parse(agyBackend, [wrapped ? { response } : response]);
    expect(events).toContainEqual({ type: 'error', message: 'Gemini blocked the prompt: SAFETY - Blocked prompt' });
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(events.some((e) => e.type === 'usage')).toBe(true);
  });

  it('does not treat unspecified prompt feedback or feedback alongside candidates as a blocked prompt', async () => {
    for (const response of [
      { promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' } },
      { promptFeedback: { blockReason: 'SAFETY' }, candidates: [{ finishReason: 'STOP' }] },
    ]) expect((await parse(agyBackend, [response])).some((e) => e.type === 'error')).toBe(false);
  });

  it.each([
    { candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] },
    { error: { message: 'upstream rejected the request' } },
  ])('surfaces Gemini failure payloads: %j', async (frame) => {
    expect((await parse(agyBackend, [frame])).some((e) => e.type === 'error')).toBe(true);
  });
});

describe('standalone non-stream proxy errors', () => {
  it.each([
    { source: 'claude', path: '/v1/messages', body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 } },
    { source: 'codex', path: '/v1/responses', body: { input: 'hi' } },
    { source: 'grok', path: '/v1/chat/completions', body: { messages: [{ role: 'user', content: 'hi' }] } },
  ])('returns a real error to $source instead of an empty success', async ({ source, path, body }) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(data({ promptFeedback: { blockReason: 'SAFETY' } }), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
    const proxy = await startProxy({ sourceProvider: source, targetProvider: 'agy', targetCredential: { raw: 'test-key' }, refreshModels: false });
    try {
      const response = await originalFetch(`${proxy.url}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, model: 'gemini-3.6-flash', stream: false }),
      });
      expect(response.status).toBe(502);
      const result = await response.json();
      expect(result.error.message).toContain('Gemini blocked the prompt: SAFETY');
      if (source === 'claude') expect(result).toMatchObject({ type: 'error', error: { type: 'api_error' } });
    } finally {
      proxy.stop();
      globalThis.fetch = originalFetch;
    }
  });
});

describe('terminal reasons across agent wires', () => {
  it.each(['length', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens', 'model_context_window_exceeded'])('preserves truncation from %s in streamed and accumulated responses', (reason) => {
    expect(claudeAgent.formatStreamChunk({ type: 'done', finishReason: reason }, ctx()))
      .toContain(`"stop_reason":"${reason === 'model_context_window_exceeded' ? reason : 'max_tokens'}"`);
    expect(claudeAgent.formatResponse({ text: 'partial', finishReason: reason }, req).stop_reason)
      .toBe(reason === 'model_context_window_exceeded' ? reason : 'max_tokens');
    expect(grokAgent.formatStreamChunk({ type: 'done', finishReason: reason }, ctx())).toContain('"finish_reason":"length"');
    expect(grokAgent.formatResponse({ text: 'partial', finishReason: reason }, req).choices[0].finish_reason).toBe('length');
    expect(agyAgent.formatStreamChunk({ type: 'done', finishReason: reason }, ctx())).toContain('"finishReason":"MAX_TOKENS"');
    expect(agyAgent.formatResponse({ text: 'partial', finishReason: reason }, req).candidates[0].finishReason).toBe('MAX_TOKENS');
    const sse = codexAgent.formatStreamChunk({ type: 'done', finishReason: reason }, ctx());
    expect(sse).toContain('event: response.incomplete');
    expect(sse).toContain('"incomplete_details":{"reason":"max_output_tokens"}');
    expect(sse).not.toContain('event: response.completed');
    expect(codexAgent.formatResponse({ text: 'partial', finishReason: reason }, req))
      .toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
  });

  it.each(['refusal', 'content_filter', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'])('preserves filtering from %s', (reason) => {
    expect(claudeAgent.formatResponse({ text: '', finishReason: reason }, req).stop_reason).toBe('refusal');
    expect(claudeAgent.formatStreamChunk({ type: 'done', finishReason: reason }, ctx())).toContain('"stop_reason":"refusal"');
    expect(grokAgent.formatResponse({ text: '', finishReason: reason }, req).choices[0].finish_reason).toBe('content_filter');
    expect(grokAgent.formatStreamChunk({ type: 'done', finishReason: reason }, ctx())).toContain('"finish_reason":"content_filter"');
    expect(codexAgent.formatResponse({ text: '', finishReason: reason }, req))
      .toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } });
  });

  it('keeps Claude server-tool pauses and does not let tool calls hide truncation', () => {
    expect(claudeAgent.formatResponse({ text: '', finishReason: 'pause_turn' }, req).stop_reason).toBe('pause_turn');
    const response = { text: '', toolCalls: [{ id: 't', name: 'tool', arguments: '{}' }], finishReason: 'max_tokens' };
    expect(claudeAgent.formatResponse(response, req).stop_reason).toBe('max_tokens');
    expect(grokAgent.formatResponse(response, req).choices[0].finish_reason).toBe('length');
  });

  it('retains native Gemini finish reasons that have no cross-wire equivalent', () => {
    for (const reason of ['OTHER', 'LANGUAGE', 'NO_IMAGE', 'UNEXPECTED_TOOL_CALL']) {
      expect(agyAgent.formatResponse({ text: '', finishReason: reason }, req).candidates[0].finishReason).toBe(reason);
      expect(agyAgent.formatStreamChunk({ type: 'done', finishReason: reason }, ctx())).toContain(`"finishReason":"${reason}"`);
    }
  });
});
