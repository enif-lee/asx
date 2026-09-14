import { describe, expect, it } from 'vitest';
import { anthropicUsage, chatUsage, geminiUsage, mergeUsage, newUsageAcc, responsesUsage } from './usage-events.js';

describe('chatUsage (OpenAI chat wire)', () => {
  it('reads prompt/completion plus cached and reasoning details', () => {
    expect(chatUsage({
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 60 },
      completion_tokens_details: { reasoning_tokens: 5 },
    })).toEqual({ input: 100, output: 20, cached: 60, reasoning: 5 });
  });
  it('tolerates missing detail blocks', () => {
    expect(chatUsage({ prompt_tokens: 10, completion_tokens: 3 })).toEqual({ input: 10, output: 3 });
  });
  it('returns null without token fields', () => {
    expect(chatUsage({})).toBeNull();
    expect(chatUsage(null)).toBeNull();
  });
});

describe('responsesUsage (codex)', () => {
  it('reads response.completed usage', () => {
    expect(responsesUsage({
      type: 'response.completed',
      response: {
        usage: {
          input_tokens: 50, output_tokens: 12, total_tokens: 62,
          input_tokens_details: { cached_tokens: 10 },
          output_tokens_details: { reasoning_tokens: 4 },
        },
      },
    })).toEqual({ input: 50, output: 12, cached: 10, reasoning: 4 });
  });
  it('ignores other response event types', () => {
    expect(responsesUsage({ type: 'response.output_text.delta', delta: 'hi' })).toBeNull();
  });
});

describe('anthropicUsage (claude)', () => {
  it('sums input + cache creation + cache read on message_start', () => {
    expect(anthropicUsage({
      type: 'message_start',
      message: { usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 5 } },
    })).toEqual({ input: 150, output: 5, cached: 30 });
  });
  it('reads cumulative output on message_delta', () => {
    expect(anthropicUsage({ type: 'message_delta', usage: { output_tokens: 42 } }))
      .toEqual({ input: 0, output: 42 });
  });
  it('merges start + delta into one request total', () => {
    const start = anthropicUsage({ type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1 } } })!;
    const delta = anthropicUsage({ type: 'message_delta', usage: { output_tokens: 42 } })!;
    expect(mergeUsage(mergeUsage(newUsageAcc(), start), delta)).toEqual({ input: 100, output: 42 });
  });
});

describe('geminiUsage (agy)', () => {
  it('reads usageMetadata with cached and thought counts', () => {
    expect(geminiUsage({
      promptTokenCount: 200, candidatesTokenCount: 40, totalTokenCount: 240,
      cachedContentTokenCount: 120, thoughtsTokenCount: 8,
    })).toEqual({ input: 200, output: 40, cached: 120, reasoning: 8 });
  });
  it('returns null without token fields', () => {
    expect(geminiUsage({ candidates: [] })).toBeNull();
  });
});

describe('mergeUsage', () => {
  it('takes the max per field and keeps missing fields absent', () => {
    expect(mergeUsage({ input: 10, output: 5, cached: 2 }, { input: 8, output: 9 }))
      .toEqual({ input: 10, output: 9, cached: 2 });
  });
});

describe('backend parsers emit usage events', () => {
  it('grok/zai read the final chat usage chunk', async () => {
    const { grokBackend } = await import('./adapters/grok.js');
    const { zaiBackend } = await import('./adapters/zai.js');
    const block = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":60}}}',
    ].join('\n');
    for (const b of [grokBackend, zaiBackend]) {
      const evs = b.parseStreamChunk(block);
      expect(evs.filter((e) => e.type === 'text')).toHaveLength(1);
      expect(evs.filter((e) => e.type === 'usage')).toEqual([
        { type: 'usage', usage: { input: 100, output: 20, cached: 60 } },
      ]);
    }
  });

  it('codex reads response.completed usage', async () => {
    const { codexBackend } = await import('./adapters/codex.js');
    const evs = codexBackend.parseStreamChunk(
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":50,"output_tokens":12,"input_tokens_details":{"cached_tokens":10},"output_tokens_details":{"reasoning_tokens":4}}}}',
    );
    expect(evs).toContainEqual({ type: 'done', finishReason: 'stop' });
    expect(evs).toContainEqual({ type: 'usage', usage: { input: 50, output: 12, cached: 10, reasoning: 4 } });
  });

  it('claude reads message_start and message_delta', async () => {
    const { claudeBackend } = await import('./adapters/claude.js');
    const start = claudeBackend.parseStreamChunk(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_creation_input_tokens":20,"cache_read_input_tokens":30,"output_tokens":2}}}',
    );
    const delta = claudeBackend.parseStreamChunk(
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}',
    );
    expect(start).toContainEqual({ type: 'usage', usage: { input: 150, output: 2, cached: 30 } });
    expect(delta).toContainEqual({ type: 'usage', usage: { input: 0, output: 42 } });
  });

  it('agy reads usageMetadata', async () => {
    const { agyBackend } = await import('./adapters/agy.js');
    const evs = agyBackend.parseStreamChunk(
      'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":200,"candidatesTokenCount":40,"cachedContentTokenCount":120}}',
    );
    expect(evs.filter((e) => e.type === 'text')).toHaveLength(1);
    expect(evs).toContainEqual({ type: 'usage', usage: { input: 200, output: 40, cached: 120 } });
  });
});
