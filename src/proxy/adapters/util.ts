// Shared helpers for the wire-format adapters.
import type { CommonMessage, CommonToolDef, CommonEvent } from '../types.js';
import { crossWireTools } from '../native-tools.js';

// SSE line builders.
export const sseData = (obj: any): string => `data: ${JSON.stringify(obj)}\n\n`;
export const sseEvent = (event: string, data: any): string => `event: ${event}\n${sseData(data)}`;

// Headers for a streaming (SSE) response — identical for every agent.
export const sseHeaders = (): Record<string, string> => ({
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
});

// Flatten message content (string | content-block array) to plain text.
export function toText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => c?.text ?? (typeof c === 'string' ? c : '')).join('');
  return content == null ? '' : String(content);
}

// OpenAI-style content arrays -> COMMON parts. Accepts both `image_url` (data: URL or
// bare base64) and `input_image` shapes; unknown part types are dropped.
export function chatContentParts(content: any): { parts?: import('../types.js').CommonPart[]; text: string } {
  if (typeof content === 'string' || !Array.isArray(content)) return { text: toText(content) };
  const parts: import('../types.js').CommonPart[] = [];
  let text = '';
  for (const c of content) {
    if (!c) continue;
    if (typeof c === 'string') { text += c; parts.push({ type: 'text', text: c }); continue; }
    if (typeof c.text === 'string' && (!c.type || c.type === 'text' || c.type === 'input_text' || c.type === 'output_text')) {
      text += c.text; parts.push({ type: 'text', text: c.text });
      continue;
    }
    const img = c.type === 'image_url' ? c.image_url?.url
      : c.type === 'input_image' ? (c.image_url ?? c.url)
      : undefined;
    if (typeof img === 'string' && img) {
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(img);
      parts.push(m
        ? { type: 'image', mime: m[1] || 'image/png', data: m[2] }
        : { type: 'image', mime: 'image/png', data: img });
    }
    // everything else (audio, file, refusals) — no COMMON carrier, dropped
  }
  return { parts: parts.some((p) => p.type !== 'text') ? parts : undefined, text };
}

// COMMON parts -> OpenAI-style content array (images become data: URLs).
export function chatContentFromParts(parts: import('../types.js').CommonPart[] | undefined, fallback: string | null): any {
  if (!parts?.length) return fallback;
  const blocks: any[] = [];
  for (const p of parts) {
    if (p.type === 'text' && p.text) blocks.push({ type: 'text', text: p.text });
    else if (p.type === 'image') blocks.push({ type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } });
    // thinking parts never survive a chat-completions build — dropped
  }
  return blocks.length ? blocks : fallback;
}

// --- OpenAI Chat Completions helpers (shared by grok + zai backends and the grok agent) ---

// COMMON messages -> Chat Completions messages, restoring assistant tool_calls and role=tool
// results so a multi-turn tool session survives the round trip.
export function chatMessagesFromCommon(system: string | undefined, messages: CommonMessage[], opts: { images?: boolean } = {}): any[] {
  const allowImages = opts.images !== false;
  const out: any[] = [];
  if (system) out.push({ role: 'system', content: system });
  // Chat tool messages are text-only. Images a tool returned (Claude Read on a
  // png, Codex view_image) ride a user message right after the tool results —
  // placed after the whole run so tool messages stay contiguous.
  let pendingImages: any[] = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    out.push({ role: 'user', content: [{ type: 'text', text: 'Image(s) returned by the tool call(s) above:' }, ...pendingImages] });
    pendingImages = [];
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const hasImage = m.parts?.some((p) => p.type === 'image');
      out.push({ role: 'tool', tool_call_id: m.toolCallId || '', content: m.content || (hasImage ? (allowImages ? '(image attached below)' : '(image omitted: this model does not accept images)') : '') });
      if (allowImages) {
        for (const p of m.parts || []) {
          if (p.type === 'image') pendingImages.push({ type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } });
        }
      }
      continue;
    }
    flushImages();
    if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: m.parts?.length ? chatContentFromParts(m.parts, m.content || null) : (m.content || null),
        tool_calls: m.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments || '{}' } })),
      });
      continue;
    }
    out.push({ role: m.role, content: m.parts?.length ? chatContentFromParts(m.parts, m.content) : m.content });
  }
  flushImages();
  return out;
}

// COMMON tool defs -> Chat Completions `tools`. Provider-native builtins that have no
// function shape are dropped — never faked into `{type:'function'}` schemas.
export function chatToolsFromCommon(tools?: CommonToolDef[]): any[] | undefined {
  if (!tools || !tools.length) return undefined;
  const out = (crossWireTools(tools) || [])
    .map((t) => {
      const fn: any = { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } };
      if (t.strict != null) fn.strict = t.strict;
      return { type: 'function', function: fn };
    });
  return out.length ? out : undefined;
}

// Chat Completions request messages -> COMMON (assistant tool_calls, role=tool results).
export function chatMessagesToCommon(messages: any[]): CommonMessage[] {
  const out: CommonMessage[] = [];
  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === 'tool') {
      const { parts, text } = chatContentParts(m.content);
      out.push({ role: 'tool', content: text, toolCallId: m.tool_call_id || '', toolName: m.name, ...(parts ? { parts } : {}) });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const { parts, text } = chatContentParts(m.content);
      out.push({
        role: 'assistant',
        content: text,
        toolCalls: m.tool_calls.map((tc: any) => ({
          id: tc.id || '',
          name: tc.function?.name || '',
          arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
        })),
        ...(parts ? { parts } : {}),
      });
      continue;
    }
    const { parts, text } = chatContentParts(m.content);
    out.push({ role: m.role, content: text, ...(parts ? { parts } : {}) });
  }
  return out;
}

// Chat Completions request tools -> COMMON tool defs.
export function chatToolsToCommon(tools: any): CommonToolDef[] | undefined {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const out: CommonToolDef[] = [];
  for (const t of tools) {
    const fn = t?.function || t;
    if (!fn?.name) continue;
    out.push({ name: fn.name, description: fn.description, parameters: fn.parameters, strict: fn.strict });
  }
  return out.length ? out : undefined;
}

// Chat Completions streaming `delta.tool_calls[]` fragments -> COMMON tool_call_delta events.
export function parseChatToolDeltas(toolCalls: any[]): CommonEvent[] {
  const out: CommonEvent[] = [];
  for (const tc of toolCalls || []) {
    if (!tc) continue;
    out.push({
      type: 'tool_call_delta',
      index: tc.index ?? 0,
      id: tc.id,
      name: tc.function?.name,
      argsDelta: typeof tc.function?.arguments === 'string' ? tc.function.arguments : undefined,
    });
  }
  return out;
}

// Many backends (Grok Chat Completions especially) emit whole numbers as JSON floats in the
// tool-call arguments *text* (`"timeout_ms": 30000.0`). Strict agents like Codex deserialize
// integer schema fields as i64 and reject that form with:
//   failed to parse function arguments: invalid type: floating point `30000.0`, expected i64
// A JSON.parse → JSON.stringify round-trip rewrites whole floats as bare integers
// (`30000.0` → `30000`) while leaving true fractions and non-JSON fragments alone.
export function normalizeToolArguments(args: string | undefined | null): string {
  if (args == null || args === '') return args ?? '';
  try {
    return JSON.stringify(JSON.parse(args));
  } catch {
    return args; // partial/malformed stream fragment — don't touch
  }
}
