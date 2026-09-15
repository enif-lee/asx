// Upstream token-usage extractors, one per wire family.
//
// Every extractor normalizes to CommonUsage:
//   input     — total input tokens (cache-read portion included)
//   output    — total output tokens (reasoning included)
//   cached    — input tokens served from cache (subset of input)
//   reasoning — output tokens spent on reasoning (subset of output)
//
// Streams may report usage several times (Anthropic sends message_start and
// message_delta; Gemini repeats usageMetadata per chunk). Counts are cumulative
// on every wire, so callers merge with mergeUsage (max per field).
import type { CommonUsage } from './types.js';

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** OpenAI Chat Completions `usage` object (grok, zai, xAI, OpenAI). */
export function chatUsage(u: any): CommonUsage | null {
  if (!u || typeof u !== 'object') return null;
  const input = num(u.prompt_tokens);
  const output = num(u.completion_tokens);
  if (input == null && output == null) return null;
  const out: CommonUsage = { input: input ?? 0, output: output ?? 0 };
  const cached = num(u.prompt_tokens_details?.cached_tokens);
  if (cached != null) out.cached = cached;
  const reasoning = num(u.completion_tokens_details?.reasoning_tokens);
  if (reasoning != null) out.reasoning = reasoning;
  return out;
}

/**
 * OpenAI Responses API `response.completed` envelope (codex):
 * `{ type: 'response.completed', response: { usage: {...} } }`.
 * `input_tokens` already includes the cached portion.
 */
export function responsesUsage(j: any): CommonUsage | null {
  if (!j || typeof j !== 'object' || j.type !== 'response.completed') return null;
  const u = j.response?.usage;
  if (!u || typeof u !== 'object') return null;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input == null && output == null) return null;
  const out: CommonUsage = { input: input ?? 0, output: output ?? 0 };
  const cached = num(u.input_tokens_details?.cached_tokens);
  if (cached != null) out.cached = cached;
  const reasoning = num(u.output_tokens_details?.reasoning_tokens);
  if (reasoning != null) out.reasoning = reasoning;
  return out;
}

/**
 * Anthropic Messages SSE (claude). `message_start` carries the full input
 * breakdown (`input_tokens` excludes cache tokens); `message_delta` carries
 * the cumulative `output_tokens`. Merge both with mergeUsage.
 */
export function anthropicUsage(j: any): CommonUsage | null {
  if (!j || typeof j !== 'object') return null;
  if (j.type === 'message_start') {
    const u = j.message?.usage;
    if (!u || typeof u !== 'object') return null;
    const plain = num(u.input_tokens) ?? 0;
    const created = num(u.cache_creation_input_tokens) ?? 0;
    const read = num(u.cache_read_input_tokens) ?? 0;
    if (plain + created + read <= 0 && num(u.output_tokens) == null) return null;
    const out: CommonUsage = { input: plain + created + read, output: num(u.output_tokens) ?? 0 };
    if (read > 0) out.cached = read;
    return out;
  }
  if (j.type === 'message_delta') {
    const output = num(j.usage?.output_tokens);
    if (output == null) return null;
    return { input: 0, output };
  }
  return null;
}

/**
 * Gemini `usageMetadata` (agy/gemini). `promptTokenCount` already includes
 * `cachedContentTokenCount`; repeated per chunk and cumulative.
 */
export function geminiUsage(u: any): CommonUsage | null {
  if (!u || typeof u !== 'object') return null;
  const input = num(u.promptTokenCount);
  const output = num(u.candidatesTokenCount ?? u.candidates_token_count);
  if (input == null && output == null) return null;
  const out: CommonUsage = { input: input ?? 0, output: output ?? 0 };
  const cached = num(u.cachedContentTokenCount ?? u.cached_content_token_count);
  if (cached != null) out.cached = cached;
  const reasoning = num(u.thoughtsTokenCount ?? u.thoughts_token_count);
  if (reasoning != null) out.reasoning = reasoning;
  return out;
}

/** Merge cumulative usage reports: max per field (missing fields stay absent). */
export function mergeUsage(acc: CommonUsage, next: CommonUsage): CommonUsage {
  const out: CommonUsage = {
    input: Math.max(acc.input, next.input),
    output: Math.max(acc.output, next.output),
  };
  const cached = Math.max(acc.cached ?? -1, next.cached ?? -1);
  if (cached >= 0) out.cached = cached;
  const reasoning = Math.max(acc.reasoning ?? -1, next.reasoning ?? -1);
  if (reasoning >= 0) out.reasoning = reasoning;
  return out;
}

/** Fresh zero accumulator for folding a stream's usage events. */
export function newUsageAcc(): CommonUsage {
  return { input: 0, output: 0 };
}
