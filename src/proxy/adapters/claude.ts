// Claude (Anthropic Messages) adapter — both agent and backend sides.
// Verified: claude-agent + codex-backend, and codex/grok-agent + claude-backend all return
// real answers. Backend uses Claude Code OAuth subscription inference (Bearer + claude-code beta).
//
// Tool calling wire (Anthropic Messages):
//   request tools:  [{ name, description, input_schema }]
//   assistant call: content:[{type:'tool_use', id, name, input}]
//   tool result:    user content:[{type:'tool_result', tool_use_id, content}]
//   streaming:      content_block_start{tool_use} -> content_block_delta{input_json_delta} ->
//                   content_block_stop, then message_delta{stop_reason:'tool_use'}.
import { isContextOverflowMessage } from '../types.js';
import { anthropicToolChoice, fitToolChoice, normalizeToolChoice } from '../tool-choice.js';
import { createHash } from 'node:crypto';
import { claudeStopReason } from '../finish-reason.js';
import type { AgentAdapter, BackendAdapter, CommonRequest, CommonEvent, CommonResponse, CommonMessage, CommonToolCall, CommonToolDef, CommonPart, StreamCtx } from '../types.js';
import { anthropicUsage, mergeUsage } from '../usage-events.js';
import { resolveChoice } from '../models.js';
import { sseEvent as anthEvent, sseHeaders, toText } from './util.js';
import { crossWireFunctionTool } from '../native-tools.js';

const ZERO_USAGE = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };

// Anthropic content blocks -> COMMON parts (text/image/thinking kept; unknown dropped).
function anthBlocksToParts(blocks: any[]): { parts: CommonPart[]; text: string } {
  const parts: CommonPart[] = [];
  let text = '';
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === 'text' && typeof b.text === 'string') { text += b.text; parts.push({ type: 'text', text: b.text }); }
    else if (b.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string') {
      parts.push({ type: 'image', mime: b.source.media_type || 'image/png', data: b.source.data });
    } else if (b.type === 'thinking') {
      parts.push({ type: 'thinking', text: b.thinking || '', signature: b.signature });
    } else if (b.type === 'redacted_thinking' && typeof b.data === 'string') {
      // Signature-only block: reinjection into Claude only, dropped cross-wire.
      parts.push({ type: 'thinking', text: '', signature: b.data, opaque: true });
    }
  }
  return { parts, text };
}

// parts carries the normalized form only when a message has non-text blocks;
// plain text stays in `content` alone (backward compat with text-only adapters).
const hasNonText = (parts: CommonPart[]) => parts.some((p) => p.type !== 'text');

// Anthropic messages (blocks incl. tool_use/tool_result) -> COMMON, keeping tool sessions intact.
function anthMessagesToCommon(messages: any[]): CommonMessage[] {
  const out: CommonMessage[] = [];
  for (const m of messages || []) {
    const content = m?.content;
    if (typeof content === 'string') { if (content) out.push({ role: m.role, content }); continue; }
    if (!Array.isArray(content)) { const t = toText(content); if (t) out.push({ role: m.role, content: t }); continue; }
    let text = '';
    const parts: CommonPart[] = [];
    const toolCalls: CommonToolCall[] = [];
    const toolResults: CommonMessage[] = [];
    for (const b of content) {
      if (!b) continue;
      if (b.type === 'text') { text += b.text || ''; parts.push({ type: 'text', text: b.text || '' }); }
      else if (b.type === 'image' || b.type === 'thinking' || b.type === 'redacted_thinking') {
        parts.push(...anthBlocksToParts([b]).parts);
      } else if (b.type === 'tool_use') toolCalls.push({ id: b.id || '', name: b.name || '', arguments: JSON.stringify(b.input ?? {}) });
      else if (b.type === 'tool_result') {
        // tool_result content may itself be blocks (text + image).
        const tr = Array.isArray(b.content) ? anthBlocksToParts(b.content) : { parts: [], text: toText(b.content) };
        toolResults.push({
          role: 'tool', content: tr.text, toolCallId: b.tool_use_id || '',
          isError: b.is_error === true || undefined,
          ...(hasNonText(tr.parts) ? { parts: tr.parts } : {}),
        });
      }
    }
    if (m.role === 'assistant') {
      if (text || parts.length || toolCalls.length) {
        out.push({
          role: 'assistant', content: text,
          toolCalls: toolCalls.length ? toolCalls : undefined,
          ...(hasNonText(parts) ? { parts } : {}),
        });
      }
    } else {
      // A user turn can carry tool_result blocks (from a prior tool_use) plus fresh text.
      for (const tr of toolResults) out.push(tr);
      if (text || parts.length) out.push({ role: 'user', content: text, ...(hasNonText(parts) ? { parts } : {}) });
    }
  }
  return out;
}

// Claude Code's gateway `/model` picker keeps ONLY models whose id matches /^(claude|anthropic)/i
// (verified in the 2.1.x binary: gatewayDiscovery filters, drops the rest, shows nothing if empty).
// So expose cross-provider backend models under a claude- prefix (display_name keeps the real
// name), and strip it back off when the agent sends the chosen id in a request.
const CLAUDE_ID_PREFIX = 'claude-asx-';
export const wrapModelId = (id: string) => (/^(claude|anthropic)/i.test(id) ? id : CLAUDE_ID_PREFIX + id);
const unwrapModelId = (id: string) => (typeof id === 'string' && id.startsWith(CLAUDE_ID_PREFIX) ? id.slice(CLAUDE_ID_PREFIX.length) : id);

/** Claude Code `--effort` / thinking / output_config → COMMON reasoningEffort. */
export function claudeRequestEffort(body: any): string | undefined {
  if (typeof body?.output_config?.effort === 'string') return body.output_config.effort;
  if (typeof body?.effort === 'string') return body.effort;
  if (typeof body?.thinking?.effort === 'string') return body.thinking.effort;
  const t = body?.thinking?.type;
  if (t === 'enabled' || t === 'adaptive') return 'high';
  if (t === 'disabled') return 'low';
  return undefined;
}

export const claudeAgent: AgentAdapter = {
  parseRequest(_path, body): CommonRequest {
    const tools = Array.isArray(body.tools)
      ? body.tools.filter((t: any) => t?.name).map((t: any) => ({
        name: t.name,
        description: t.description,
        parameters: t.input_schema,
        builtinType: t.type,
        // Provider builtins (bash_*, text_editor_*, web_search_*) keep their raw def so
        // same-family backends can replay it and cross backends can map what they know.
        ...(t.type ? { native: { kind: /^web_search/.test(t.type) ? 'web_search' : 'anthropic_builtin', raw: t } } : {}),
      }))
      : undefined;
    const thinkingType = body?.thinking?.type;
    return {
      model: unwrapModelId(body.model || 'claude'),
      system: typeof body.system === 'string' ? body.system : Array.isArray(body.system) ? toText(body.system) : undefined,
      messages: anthMessagesToCommon(body.messages),
      tools: tools && tools.length ? tools : undefined,
      toolChoice: normalizeToolChoice(body.tool_choice),
      parallelToolCalls: body.tool_choice?.disable_parallel_tool_use === true ? false : undefined,
      // Auto-mode server classifier request: opaque, echoed to Anthropic only.
      ...(Array.isArray(body.safeguards) ? { anthropicSafeguards: body.safeguards } : {}),
      stream: !!body.stream,
      maxTokens: body.max_tokens,
      temperature: body.temperature,
      reasoningEffort: claudeRequestEffort(body),
      thinking: thinkingType === 'enabled' ? 'enabled' : thinkingType === 'disabled' ? 'disabled' : thinkingType === 'adaptive' ? 'auto' : undefined,
    };
  },
  streamHeaders: sseHeaders,
  formatStreamChunk(ev: CommonEvent, ctx: StreamCtx): string {
    if (ctx.nextIndex == null) ctx.nextIndex = 0;
    if (!ctx.items) ctx.items = []; // holds emitted tool ids -> drives stop_reason
    let out = '';
    if (ctx.first) {
      ctx.first = false;
      out += anthEvent('message_start', { type: 'message_start', message: { id: ctx.id, type: 'message', role: 'assistant', model: ctx.model, content: [], stop_reason: null, usage: ZERO_USAGE } });
    }
    const closeText = (): string => {
      if (!ctx.textOpen) return '';
      ctx.textOpen = false;
      return anthEvent('content_block_stop', { type: 'content_block_stop', index: ctx.textIndex });
    };
    const openText = (): string => {
      if (ctx.textOpen) return '';
      ctx.textOpen = true;
      ctx.textIndex = ctx.nextIndex!++;
      return anthEvent('content_block_start', { type: 'content_block_start', index: ctx.textIndex, content_block: { type: 'text', text: '' } });
    };
    const closeThinking = (): string => {
      if (!ctx.thinkingOpen) return '';
      ctx.thinkingOpen = false;
      return anthEvent('content_block_stop', { type: 'content_block_stop', index: ctx.thinkingIndex });
    };
    const openThinking = (): string => {
      if (ctx.thinkingOpen) return '';
      ctx.thinkingOpen = true;
      ctx.thinkingIndex = ctx.nextIndex!++;
      ctx.thinkingAcc = '';
      return anthEvent('content_block_start', { type: 'content_block_start', index: ctx.thinkingIndex, content_block: { type: 'thinking', thinking: '' } });
    };
    const closeAny = (): string => closeText() + closeThinking();

    if (ev.type === 'text') {
      out += closeThinking() + openText();
      return out + anthEvent('content_block_delta', { type: 'content_block_delta', index: ctx.textIndex, delta: { type: 'text_delta', text: ev.text } });
    }
    if (ev.type === 'thinking_delta') {
      out += closeText() + openThinking();
      if (ev.text) {
        ctx.thinkingAcc = (ctx.thinkingAcc || '') + ev.text;
        out += anthEvent('content_block_delta', { type: 'content_block_delta', index: ctx.thinkingIndex, delta: { type: 'thinking_delta', thinking: ev.text } });
      }
      if (ev.signature) {
        out += anthEvent('content_block_delta', { type: 'content_block_delta', index: ctx.thinkingIndex, delta: { type: 'signature_delta', signature: ev.signature } });
      }
      return out;
    }
    if (ev.type === 'tool_call') {
      out += closeAny(); // close any open text/thinking block before the tool_use block
      const index = ctx.nextIndex!++;
      ctx.items!.push(ev.id);
      return out
        + anthEvent('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: ev.id, name: ev.name, input: {} } })
        + anthEvent('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: ev.arguments || '{}' } })
        + anthEvent('content_block_stop', { type: 'content_block_stop', index });
    }
    if (ev.type === 'web_search') {
      // Backend ran a server-side search: surface it the way Anthropic does
      // (server_tool_use + web_search_tool_result) so Claude Code's WebSearch
      // tool sees queries and links. Citation-only events after a search that
      // already listed results add nothing.
      if (!ev.query && !ev.results.length) return '';
      if (!ev.query && (ctx.webSearches || 0) > 0) return '';
      ctx.webSearches = (ctx.webSearches || 0) + 1;
      out += closeAny();
      const id = `${ASX_SEARCH_ID_PREFIX}${String(ev.id).replace(/[^A-Za-z0-9_]/g, '').slice(-24) || ctx.webSearches}`;
      const useIdx = ctx.nextIndex!++;
      const resIdx = ctx.nextIndex!++;
      return out
        + anthEvent('content_block_start', { type: 'content_block_start', index: useIdx, content_block: { type: 'server_tool_use', id, name: 'web_search', input: {} } })
        + anthEvent('content_block_delta', { type: 'content_block_delta', index: useIdx, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query: ev.query }) } })
        + anthEvent('content_block_stop', { type: 'content_block_stop', index: useIdx })
        + anthEvent('content_block_start', { type: 'content_block_start', index: resIdx, content_block: { type: 'web_search_tool_result', tool_use_id: id, content: webSearchResultBlocks(ev.results) } })
        + anthEvent('content_block_stop', { type: 'content_block_stop', index: resIdx });
    }
    // Backend token usage: merge the (cumulative) reports and put the real
    // counts on the final message_delta — Claude Code's per-session /
    // subagent token accounting reads the usage object, and an always-zero
    // value makes it re-estimate locally on every response.
    if (ev.type === 'usage') {
      ctx.usageAcc = ctx.usageAcc ? mergeUsage(ctx.usageAcc, ev.usage) : ev.usage;
      return '';
    }
    if (ev.type !== 'done' && ev.type !== 'error') return ''; // unknown events are dropped, never treated as stream end
    // done or error: surface error text, ensure at least one block, then close the message.
    if (ev.type === 'error') {
      // Anthropic's mid-stream error frame: Claude Code discards the partial
      // turn and retries, instead of keeping "[asx] error" text in the history.
      out += closeAny();
      if (isContextOverflowMessage(ev.message)) {
        return out + anthEvent('error', { type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: ${ev.message}` } });
      }
      const type = /rate.?limit|429/i.test(ev.message) ? 'rate_limit_error'
        : /invalid|400|not supported/i.test(ev.message) && !/idle|interrupt|ended unexpectedly/i.test(ev.message) ? 'invalid_request_error'
          : 'overloaded_error';
      return out + anthEvent('error', { type: 'error', error: { type, message: `[asx-gateway] ${ev.message}` } });
    }
    // Empty end_turn (backend returned only finish_reason / reasoning) still needs a text
    // block so Claude Code's print-mode agent loop materializes a result message. Without
    // any content block the stream is valid Anthropic SSE but Claude Code often exits with
    // unhandled "No messages returned" after Task/subagent turns. A thinking block alone
    // also satisfies the "at least one block" requirement (nextIndex was consumed).
    if (ctx.nextIndex === 0) {
      out += openText();
      out += anthEvent('content_block_delta', { type: 'content_block_delta', index: ctx.textIndex, delta: { type: 'text_delta', text: '' } });
    }
    out += closeAny();
    const stopReason = claudeStopReason(ev.type === 'done' ? ev.finishReason : undefined, ctx.items!.length > 0);
    // Real token counts from the backend (merged from its cumulative usage
    // reports). message_delta usage is additive to message_start's, so input
    // fields go on message_start (or zero when unknown) and only the output
    // count rides here, matching Anthropic's own split.
    const u = ctx.usageAcc;
    // Backends like zai report usage only on the final chunk — after
    // message_start went out with zeros. So the breakdown rides here. Fields
    // are disjoint buckets (clients sum them): COMMON `input` already includes
    // the cached portion, so subtract it back out of input_tokens.
    const usage: any = { output_tokens: u?.output ?? 0 };
    if (u?.input) usage.input_tokens = u.input - (u.cached ?? 0);
    if (u?.cached) usage.cache_read_input_tokens = u.cached;
    return out
      + anthEvent('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          // Auto-mode verdicts ride the same final delta Anthropic puts them on;
          // a turn without them latches Claude Code to local classification.
          ...(ctx.safeguardResults !== undefined ? { safeguard_results: ctx.safeguardResults } : {}),
        },
        usage,
      })
      + anthEvent('message_stop', { type: 'message_stop' });
  },
  formatResponse(resp: CommonResponse, _req: CommonRequest) {
    const content: any[] = [];
    // parts is the normalized form when present; content falls back to resp.text.
    for (const p of resp.parts || []) {
      if (p.type === 'web_search') {
        const id = `${ASX_SEARCH_ID_PREFIX}${String(p.id).replace(/[^A-Za-z0-9_]/g, '').slice(-24)}`;
        content.push({ type: 'server_tool_use', id, name: 'web_search', input: { query: p.query } });
        content.push({ type: 'web_search_tool_result', tool_use_id: id, content: webSearchResultBlocks(p.results) });
      } else if (p.type === 'text' && p.text) content.push({ type: 'text', text: p.text });
      else if (p.type === 'thinking') {
        const b: any = { type: 'thinking', thinking: p.text };
        if (p.signature) b.signature = p.signature;
        content.push(b);
      } else if (p.type === 'image') {
        content.push({ type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } });
      }
    }
    if (!content.length && resp.text) content.push({ type: 'text', text: resp.text });
    for (const tc of resp.toolCalls || []) {
      let input: any = {};
      try { input = tc.arguments ? JSON.parse(tc.arguments) : {}; } catch { input = {}; }
      content.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
    }
    if (!content.length) content.push({ type: 'text', text: '' });
    // Real backend token counts when the COMMON response carries them (the
    // streaming path reports usage on message_delta the same way).
    // Disjoint buckets like the streaming path: COMMON input includes the
    // cached portion, so subtract it out of input_tokens.
    const usage: any = { ...ZERO_USAGE, output_tokens: resp.usage?.output ?? 0 };
    if (resp.usage?.input) usage.input_tokens = resp.usage.input - (resp.usage.cached ?? 0);
    if (resp.usage?.cached) usage.cache_read_input_tokens = resp.usage.cached;
    return {
      id: 'msg_asx', type: 'message', role: 'assistant', content,
      stop_reason: claudeStopReason(resp.finishReason, (resp.toolCalls || []).length > 0),
      usage,
      ...(resp.safeguardResults !== undefined ? { safeguard_results: resp.safeguardResults } : {}),
    };
  },
  // Anthropic GET /v1/models shape. Claude Code only queries this when
  // CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1 (set by the proxy injector); the returned
  // backend models then appear in `/model` as "From gateway". Claude does no validation.
  formatModels(choices) {
    // id is claude-prefixed so it survives Claude Code's /^(claude|anthropic)/ picker filter;
    // display_name keeps the real backend name the user sees. The prefix is stripped in parseRequest.
    const data = choices.map((c) => ({ id: wrapModelId(c.id), type: 'model', display_name: c.id, created_at: '2025-01-01T00:00:00Z' }));
    return { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null };
  },
};

// Claude Code OAuth requires the first system block to be exactly this identity line.
export const CLAUDE_CODE_ID = "You are Claude Code, Anthropic's official CLI for Claude.";

// Faithful client version for the request fingerprint. The real client sends
// `User-Agent: claude-cli/<ver> (external, cli)` (openclaude src/utils/http.ts).
export const CLAUDE_CLI_VERSION = '2.1.281';
export const CLAUDE_CLI_USER_AGENT = `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`;

// The real client's billing block embeds a 3-char build fingerprint in
// cc_version: sha256(salt + msgText[4] + msgText[7] + msgText[20] + version)[:3]
// (openclaude getAttributionHeader / CLIProxyAPI computeFingerprint).
const BILLING_FINGERPRINT_SALT = '59cf53e54c78';

/** Text of the first user message — the billing fingerprint's seed material. */
function firstUserMessageText(messages: any[] | undefined): string {
  const m = (messages || []).find((x: any) => x?.role === 'user') || (messages || [])[0];
  const c = m?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const t = c.find((b: any) => b?.type === 'text' && typeof b?.text === 'string');
    if (t) return t.text;
    const s = c.find((b: any) => typeof b === 'string');
    if (s) return s;
  }
  return '';
}

export function claudeBillingFingerprint(messageText: string): string {
  const chars = [...String(messageText || '')]; // code points, matching Go runes
  const picked = [4, 7, 20].map((i) => (i < chars.length ? chars[i] : '0')).join('');
  return createHash('sha256').update(BILLING_FINGERPRINT_SALT + picked + CLAUDE_CLI_VERSION).digest('hex').slice(0, 3);
}

/** `x-anthropic-billing-header: cc_version=<ver>.<fp>; cc_entrypoint=cli;` — the
 * system block the real client prepends ahead of the identity block. The Bun-side
 * `cch` attestation field is deliberately omitted (faking it is worse). */
export function claudeBillingBlockText(messages: any[] | undefined): string {
  return `x-anthropic-billing-header: cc_version=${CLAUDE_CLI_VERSION}.${claudeBillingFingerprint(firstUserMessageText(messages))}; cc_entrypoint=cli;`;
}

/** Stable per-account device id (64-hex), seeded by the longest-lived credential bits. */
export function claudeDeviceId(cred: string): string {
  let seed = cred;
  try {
    const d = JSON.parse(cred);
    seed = d?.claudeAiOauth?.accountUuid || d?.claudeAiOauth?.account_uuid
      || d?.claudeAiOauth?.refreshToken || d?.claudeAiOauth?.accessToken
      || d?.token || cred;
  } catch { /* opaque token */ }
  return createHash('sha256').update(`asx:claude:device:${seed}`).digest('hex');
}

/** account_uuid the OAuth token belongs to (captured at refresh), '' when unknown. */
export function claudeAccountUuid(cred: string): string {
  try {
    const d = JSON.parse(cred);
    const o = d?.claudeAiOauth || d || {};
    return String(o.accountUuid || o.account_uuid || o.account?.uuid || '');
  } catch {
    return '';
  }
}

/** Deterministic uuid (v4-shaped) from a seed. */
export function claudeUuidFromSeed(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Session id pinned to the conversation: the first user message keeps it stable across turns. */
export function claudeSessionIdForMessages(messages: any[] | undefined): string {
  const first = (messages || []).find((m: any) => m?.role === 'user') || (messages || [])[0];
  return claudeUuidFromSeed(`asx:claude:session:${JSON.stringify(first ?? null)}`);
}

/** metadata.user_id value — a JSON string carrying device/account/session identity. */
export function claudeMetadataUserId(cred: string, sessionId: string): string {
  return JSON.stringify({
    device_id: claudeDeviceId(cred),
    account_uuid: claudeAccountUuid(cred),
    session_id: sessionId,
  });
}

/** Anthropic 400s when forced tool use is combined with thinking/effort — strip both. */
export function stripClaudeThinkingForForcedTools(body: any): any {
  const t = body?.tool_choice?.type;
  if (t !== 'any' && t !== 'tool') return body;
  const next = { ...body };
  delete next.thinking;
  if (next.output_config && typeof next.output_config === 'object') {
    next.output_config = { ...next.output_config };
    delete next.output_config.effort;
  }
  return next;
}

/**
 * Models that reject `thinking: {type:'disabled'}` / `{type:'enabled', budget_tokens}`
 * and only accept `thinking: {type:'adaptive'}` + `output_config.effort`:
 * Fable and every claude-<tier>-5+ generation (Opus 5.5 400s on `disabled`).
 */
export function claudeAdaptiveOnly(model: string): boolean {
  const id = (model || '').toLowerCase();
  if (/fable/.test(id)) return true;
  const m = /claude-(?:opus|sonnet|haiku)-(\d+)/.exec(id) || /claude-(\d+)(?:[-.]\d+)?-(?:opus|sonnet|haiku)/.exec(id);
  return !!m && Number(m[1]) >= 5;
}

/** Models that accept `output_config.effort` (Opus 4.5+ and the adaptive-only line). */
export function claudeSupportsEffort(model: string): boolean {
  if (claudeAdaptiveOnly(model)) return true;
  return /claude-opus-4[-.][5-9]/i.test(model || '');
}

const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
/** COMMON effort (codex minimal/none, grok, ...) -> an Anthropic `output_config.effort` value. */
export function claudeEffortValue(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  const e = effort.toLowerCase();
  if (CLAUDE_EFFORTS.has(e)) return e;
  if (e === 'none' || e === 'minimal') return 'low';
  return undefined;
}

// COMMON parts -> Anthropic content blocks. thinking parts are dropped on this
// cross-wire path: a replayed thinking block needs its provider signature, which
// only the same-family passthrough path can preserve.
function partsToAnthBlocks(parts: CommonPart[], replayThinking: boolean): any[] {
  const blocks: any[] = [];
  for (const p of parts) {
    if (p.type === 'text' && p.text) blocks.push({ type: 'text', text: p.text });
    else if (p.type === 'image') blocks.push({ type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } });
    else if (p.type === 'thinking' && replayThinking) {
      // Same-family replay only: a thinking block without its signature is a hard 400.
      if (p.opaque) {
        if (p.signature) blocks.push({ type: 'redacted_thinking', data: p.signature });
      } else if (p.signature) {
        blocks.push({ type: 'thinking', thinking: p.text, signature: p.signature });
      }
    }
  }
  return blocks;
}

// COMMON messages -> Anthropic messages, restoring tool_use/tool_result blocks. Consecutive
// tool results merge into one user turn (Anthropic wants results grouped after the tool_use turn).
function commonToAnthMessages(messages: CommonMessage[], replayThinking = false): any[] {
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const blocks = m.parts?.length ? partsToAnthBlocks(m.parts, replayThinking) : null;
    if (m.role === 'tool') {
      const block: any = {
        type: 'tool_result', tool_use_id: m.toolCallId || '',
        content: blocks && blocks.length ? blocks : (m.content ?? ''),
      };
      if (m.isError) block.is_error = true;
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') last.content.push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const content: any[] = blocks && blocks.length ? [...blocks] : (m.content ? [{ type: 'text', text: m.content }] : []);
      for (const tc of m.toolCalls) {
        let input: any = {};
        try { input = tc.arguments ? JSON.parse(tc.arguments) : {}; } catch { input = {}; }
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      out.push({ role: 'assistant', content });
      continue;
    }
    // Anthropic only allows user/assistant here — coerce anything else (e.g. a stray role) to user.
    out.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: blocks && blocks.length ? blocks : m.content,
    });
  }
  return out;
}

/**
 * `anthropic-beta` for Anthropic OAuth inference: the OAuth pair first, then
 * the agent's own values (auto-mode-classifier, dangerous-tool-use, …) in order,
 * deduped. Accepts the raw header or a split list. Never allowlist — Claude Code
 * adds betas every release.
 */
export function claudeBetaHeader(agentBeta: string | string[] | undefined): string {
  const list = Array.isArray(agentBeta) ? agentBeta : String(agentBeta || '').split(',');
  const agent = list.map((s) => s.trim()).filter(Boolean);
  return [...new Set(['claude-code-20250219', 'oauth-2025-04-20', ...agent])].join(',');
}

/** Ids of search blocks the gateway synthesized from another provider's search. */
export const ASX_SEARCH_ID_PREFIX = 'srvtoolu_asx_';

/**
 * Real Anthropic rejects replayed synthesized search blocks (no
 * encrypted_content), e.g. after a mid-session switch to a Claude model:
 * turn them into plain text before a Claude upstream sees them.
 */
export function stripSynthesizedSearchBlocks(messages: any[] | undefined): any[] | undefined {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m: any) => {
    if (!Array.isArray(m?.content)) return m;
    const content: any[] = [];
    for (const b of m.content) {
      if (b?.type === 'server_tool_use' && String(b.id || '').startsWith(ASX_SEARCH_ID_PREFIX)) { changed = true; continue; }
      if (b?.type === 'web_search_tool_result' && String(b.tool_use_id || '').startsWith(ASX_SEARCH_ID_PREFIX)) {
        changed = true;
        const lines = (Array.isArray(b.content) ? b.content : []).map((r: any) => `- ${r.title || r.url}: ${r.url}`);
        content.push({ type: 'text', text: `Web search results:\n${lines.join('\n')}` });
        continue;
      }
      content.push(b);
    }
    return content.length === m.content.length && !changed ? m : { ...m, content: content.length ? content : [{ type: 'text', text: '' }] };
  });
  return changed ? out : messages;
}

function webSearchResultBlocks(results: Array<{ url: string; title?: string }>): any[] {
  return results.map((r) => ({ type: 'web_search_result', url: r.url, title: r.title || r.url, encrypted_content: '', page_age: null }));
}

/**
 * Models that answered `tool_choice: type "tool" and "any" are not supported
 * for this model`. Learned at runtime (the gateway retries once with auto);
 * later requests downgrade forced tool use up front.
 */
export const CLAUDE_NO_FORCED_TOOL_CHOICE = new Set<string>();

export function isForcedToolChoiceUnsupported(status: number, errText: string | undefined): boolean {
  // errText is the raw JSON body, so the quotes may arrive escaped.
  return status === 400 && /tool_choice: type \\?"tool\\?" and \\?"any\\?" are not supported/.test(errText || '');
}

/**
 * Anthropic requires an object `input_schema` without top-level oneOf / anyOf /
 * allOf. Harness tools (grok's subagent / goal tools) use union schemas, so
 * merge the variants: properties unioned, `required` kept only where every
 * variant agrees (allOf: all of them), variant list noted in the description.
 */
export function claudeInputSchema(schema: any): any {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object', properties: {} };
  const out: any = { ...schema };
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (!Array.isArray(schema[key])) continue;
    const variants: any[] = schema[key].filter((v: any) => v && typeof v === 'object');
    delete out[key];
    const props: Record<string, any> = { ...(out.properties || {}) };
    const declarations = new Map<string, any[]>();
    for (const v of variants) {
      for (const [name, value] of Object.entries(v.properties || {})) {
        const values = declarations.get(name) || [];
        if (!values.some((entry) => JSON.stringify(entry) === JSON.stringify(value))) values.push(value);
        declarations.set(name, values);
      }
    }
    for (const [name, values] of declarations) {
      const branch = values.length === 1 ? values[0] : { [key === 'allOf' ? 'allOf' : 'anyOf']: values };
      // Root properties and separate root combinators are conjunctive.
      props[name] = Object.hasOwn(props, name) ? { allOf: [props[name], branch] } : branch;
    }
    const reqSets = variants.map((v) => new Set<string>(Array.isArray(v.required) ? v.required : []));
    const base = new Set<string>(Array.isArray(out.required) ? out.required : []);
    let required: string[];
    if (key === 'allOf') required = [...new Set([...base, ...reqSets.flatMap((r) => [...r])])];
    else {
      const common = reqSets.length ? [...reqSets[0]].filter((n) => reqSets.every((r) => r.has(n))) : [];
      required = [...new Set([...base, ...common])];
    }
    out.properties = props;
    if (required.length) out.required = required;
    else delete out.required;
    if (key !== 'allOf' && variants.length > 1) {
      const shapes = variants.map((v, i) => v.title || v.description || `shape ${i + 1}: ${Object.keys(v.properties || {}).join(', ')}`);
      out.description = [out.description, `Accepts one of: ${shapes.join(' | ')}`].filter(Boolean).join('\n');
    }
  }
  out.type = 'object';
  return out;
}

// Credential + URL surface shared by the COMMON path and the same-schema passthrough.
export const CLAUDE_API_BASE = 'https://api.anthropic.com';

export function claudeTokenFromCred(cred: string): string {
  try {
    const d = JSON.parse(cred);
    return d?.type === 'claude-code-oauth-token'
      ? d.token
      : d?.claudeAiOauth?.accessToken || d?.accessToken || d?.apiKey || cred;
  } catch {
    return cred;
  }
}

export const claudeBackend: BackendAdapter = {
  buildRequest(req: CommonRequest, cred: string) {
    const token = claudeTokenFromCred(cred);
    const choice = resolveChoice('claude', req.model);
    // Same-family COMMON fallback (passthrough handles the normal case) may replay
    // signed thinking blocks; any other source family must drop them.
    const sameFamily = req.sourceFamily === 'messages';
    // Session identity: conversation-pinned uuid shared by the header and metadata.
    const sessionId = claudeSessionIdForMessages(req.messages);
    // System head mirrors the real client: billing-header block, then the Claude
    // Code identity (ephemeral cache_control — it's the prompt-cache breakpoint).
    const system = [
      { type: 'text', text: claudeBillingBlockText(req.messages) },
      { type: 'text', text: CLAUDE_CODE_ID, cache_control: { type: 'ephemeral' } },
    ];
    if (req.system && req.system !== CLAUDE_CODE_ID) system.push({ type: 'text', text: req.system });
    const body: any = {
      model: choice.model,
      system,
      messages: commonToAnthMessages(req.messages, sameFamily),
      stream: true,
      max_tokens: req.maxTokens || 8192,
      // The API expects subscriber clients to send this identity triple.
      metadata: { user_id: claudeMetadataUserId(cred, sessionId) },
      // Auto-mode server classifier check (only a Messages agent sets it).
      ...(req.anthropicSafeguards !== undefined ? { safeguards: req.anthropicSafeguards } : {}),
    };
    // Extended thinking: a cross-provider agent (codex/grok) cannot store Anthropic
    // thinking blocks + signatures, and replaying a tool-use turn without them is a hard
    // 400 ("thinking blocks ... cannot be modified") — keep forcing it off on cross-wire
    // paths. A same-family fallback may honor an explicit request (the blocks it replays
    // carry their signatures); an unmarked request keeps the model default. Fable 5
    // and the claude-*-5+ line reject both `disabled` and budgeted `enabled` — they
    // only take `adaptive` + output_config.effort, so cross-wire we omit the field.
    // We also never send temperature/top_p/top_k — Opus 4.7/4.8 and Fable 5 reject them (400).
    if (claudeAdaptiveOnly(choice.model)) {
      if (sameFamily && (req.thinking === 'enabled' || req.thinking === 'auto')) body.thinking = { type: 'adaptive' };
    } else {
      if (sameFamily && req.thinking === 'enabled') {
        body.max_tokens = Math.max(body.max_tokens, 16384);
        body.thinking = { type: 'enabled', budget_tokens: 10000 };
      } else if (sameFamily && req.thinking == null) {
        // leave unset — model default
      } else {
        body.thinking = { type: 'disabled' };
      }
    }
    const effort = claudeSupportsEffort(choice.model) ? claudeEffortValue(req.reasoningEffort || choice.effort) : undefined;
    if (effort) body.output_config = { effort };
    const tools = (req.tools || [])
      .map((declared: CommonToolDef) => {
        if (declared.native?.kind === 'anthropic_builtin') return declared.native.raw as any;
        if (declared.native?.kind === 'web_search') return { type: 'web_search_20250305', name: 'web_search' };
        const t = crossWireFunctionTool(declared);
        if (!t) return null; // other providers' builtins — drop rather than fake a function schema
        return t.builtinType
          ? { type: t.builtinType, name: t.name } // built-in tool (bash/text_editor/...) — no input_schema
          : { name: t.name, description: t.description || '', input_schema: claudeInputSchema(t.parameters) };
      })
      .filter((t: any) => t && t.name);
    if (tools.length) {
      body.tools = tools;
      let tc = anthropicToolChoice(fitToolChoice(req.toolChoice, tools.map((t: any) => t.name))) || (req.parallelToolCalls === false ? { type: 'auto' } : undefined);
      // Some models (e.g. claude-opus-5-5) reject forced tool use outright.
      if (tc && (tc.type === 'any' || tc.type === 'tool') && CLAUDE_NO_FORCED_TOOL_CHOICE.has(choice.model)) tc = { type: 'auto' };
      // disable_parallel_tool_use is only valid on auto / any / tool.
      if (tc) body.tool_choice = req.parallelToolCalls === false && tc.type !== 'none' ? { ...tc, disable_parallel_tool_use: true } : tc;
    }
    // Anthropic 400s when thinking is combined with forced tool use (any/tool).
    if (body.tool_choice?.type === 'any' || body.tool_choice?.type === 'tool') {
      delete body.thinking;
      delete body.output_config;
    }
    return {
      // OAuth subscription inference (verified): Bearer token + claude-code beta, ?beta=true.
      url: `${CLAUDE_API_BASE}/v1/messages?beta=true`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': claudeBetaHeader(req.anthropicBeta),
        'anthropic-dangerous-direct-browser-access': 'true',
        'User-Agent': CLAUDE_CLI_USER_AGENT,
        'x-app': 'cli',
        'x-claude-code-session-id': sessionId,
      },
      body: JSON.stringify(body),
    };
  },
  createEventParser() {
    // Server-side tools (web_search) stream as server_tool_use (input via
    // input_json_delta at that block index) + web_search_tool_result. Keep their
    // input out of the client tool accumulator and pair query with results.
    const server = new Map<number, { id: string; name: string; json: string }>();
    const queries = new Map<string, string>();
    let finishReason: string | undefined;
    return (block: string): CommonEvent[] => {
      const out: CommonEvent[] = [];
      const rest: string[] = [];
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) { rest.push(line); continue; }
        let j: any; try { j = JSON.parse(line.slice(5).trim()); } catch { rest.push(line); continue; }
        if (j.type === 'message_delta' && typeof j.delta?.stop_reason === 'string') finishReason = j.delta.stop_reason;
        const idx = j.index ?? 0;
        if (j.type === 'content_block_start' && j.content_block?.type === 'server_tool_use') {
          server.set(idx, { id: j.content_block.id || '', name: j.content_block.name || '', json: j.content_block.input && Object.keys(j.content_block.input).length ? JSON.stringify(j.content_block.input) : '' });
          continue;
        }
        if (j.type === 'content_block_delta' && j.delta?.type === 'input_json_delta' && server.has(idx)) {
          server.get(idx)!.json += j.delta.partial_json || '';
          continue;
        }
        if (j.type === 'content_block_stop' && server.has(idx)) {
          const s = server.get(idx)!;
          let q = '';
          try { q = String(JSON.parse(s.json || '{}').query || ''); } catch {}
          queries.set(s.id, q);
          server.delete(idx);
          continue;
        }
        if (j.type === 'content_block_start' && j.content_block?.type === 'web_search_tool_result') {
          const b = j.content_block;
          const results = (Array.isArray(b.content) ? b.content : [])
            .filter((r: any) => r?.type === 'web_search_result' && r.url)
            .map((r: any) => ({ url: r.url, ...(r.title ? { title: r.title } : {}) }));
          out.push({ type: 'web_search', id: b.tool_use_id || `ws_${idx}`, query: queries.get(b.tool_use_id) || '', results });
          continue;
        }
        rest.push(line);
      }
      const events = rest.length ? [...out, ...claudeBackend.parseStreamChunk(rest.join('\n'))] : out;
      return events.map((event) => event.type === 'done' && finishReason ? { ...event, finishReason } : event);
    };
  },
  parseStreamChunk(block: string): CommonEvent[] {
    const out: CommonEvent[] = [];
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      let j: any; try { j = JSON.parse(payload); } catch { continue; }
      const u = anthropicUsage(j);
      if (u) out.push({ type: 'usage', usage: u });
      // Presence, not truthiness: an empty verdict list still has to come back.
      if (j.type === 'message_delta' && j.delta && typeof j.delta === 'object' && 'safeguard_results' in j.delta) {
        out.push({ type: 'safeguard_results', results: j.delta.safeguard_results });
      }
      if (j.type === 'content_block_start' && j.content_block?.type === 'tool_use') {
        out.push({ type: 'tool_call_delta', index: j.index ?? 0, id: j.content_block.id, name: j.content_block.name });
      } else if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta') {
        out.push({ type: 'text', text: j.delta.text });
      } else if (j.type === 'content_block_delta' && j.delta?.type === 'thinking_delta') {
        out.push({ type: 'thinking_delta', text: j.delta.thinking });
      } else if (j.type === 'content_block_delta' && j.delta?.type === 'signature_delta') {
        out.push({ type: 'thinking_delta', signature: j.delta.signature });
      } else if (j.type === 'content_block_delta' && j.delta?.type === 'input_json_delta' && typeof j.delta.partial_json === 'string') {
        out.push({ type: 'tool_call_delta', index: j.index ?? 0, argsDelta: j.delta.partial_json });
      } else if (j.type === 'message_stop') {
        out.push({ type: 'done', finishReason: 'stop' });
      } else if (j.type === 'error') {
        out.push({ type: 'error', message: j.error?.message || 'anthropic error' });
      }
    }
    return out;
  },
};
