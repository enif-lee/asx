// Cursor agent RPC wire helpers (schema reverse-engineered from the cursor-agent
// bundle + live traffic capture; field numbers are exact, not guesses).
//
// Upstream: POST https://<agent-host>/agent.v1.AgentService/Run  (HTTP/2 ONLY,
// Connect bidi-streaming: one gzipped AgentClientMessage frame, half-close,
// then read the AgentServerMessage stream).
//
//   AgentClientMessage {1: run_request}
//   AgentRunRequest {
//     1 conversation_state, 2 action, 3 model_details, 4 mcp_tools,
//     5 conversation_id, 8 custom_system_prompt, 9 requested_model,
//     13 harness, 16 conversation_group_id, 25 run_id, 26 agent_session_id }
//   RequestedModel {1 model_id, 3 parameters[] {1 id, 2 value}, 8 is_variant}
//
// Effort is a RequestedModel parameter (id "effort"), exactly like the CLI's
// `--model 'base[effort=high,thinking=true]'` bracket syntax. Legacy suffixed
// slugs (`base-high`, `base-thinking-high`) are translated to parameters.

import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import http2 from 'node:http2';

// --- protobuf minimal codec --------------------------------------------------

export function encodeVarint(n: number): Uint8Array {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Uint8Array.from(out);
}

export function concat(...parts: Uint8Array<ArrayBufferLike>[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Encode one protobuf field. wire: 0 = varint/bool/enum, 1 = fixed64/double, 2 = length-delimited, 5 = fixed32. */
export function encodeField(num: number, wire: 0 | 1 | 2 | 5, value: number | string | Uint8Array): Uint8Array {
  const tag = encodeVarint((num << 3) | wire);
  if (wire === 0) return concat(tag, encodeVarint(value as number));
  if (wire === 1) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, value as number, true);
    return concat(tag, b);
  }
  if (wire === 5) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, value as number, true);
    return concat(tag, b);
  }
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : (value as Uint8Array);
  return concat(tag, encodeVarint(bytes.length), bytes);
}

const encStr = (num: number, s: string): Uint8Array => encodeField(num, 2, s);
const encVar = (num: number, n: number): Uint8Array => encodeField(num, 0, n);
const encBool = (num: number, b: boolean): Uint8Array => encodeField(num, 0, b ? 1 : 0);
const encMsg = (num: number, m: Uint8Array): Uint8Array => encodeField(num, 2, m);

/** Minimal protobuf walker: yields top-level (field, wire, value) triples. */
export function decodeFields(buf: Uint8Array): Array<{ field: number; wire: number; value: number | Uint8Array }> {
  const out: Array<{ field: number; wire: number; value: number | Uint8Array }> = [];
  let o = 0;
  const readVarint = (): number => {
    let shift = 0;
    let result = 0;
    for (;;) {
      if (o >= buf.length) throw new Error('truncated varint');
      const b = buf[o++];
      result |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80)) break;
    }
    return result >>> 0;
  };
  while (o < buf.length) {
    const tag = readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      out.push({ field, wire, value: readVarint() });
    } else if (wire === 2) {
      const len = readVarint();
      const bytes = buf.slice(o, o + len);
      o += len;
      out.push({ field, wire, value: bytes });
    } else if (wire === 5) {
      o += 4;
    } else if (wire === 1) {
      o += 8;
    } else {
      break;
    }
  }
  return out;
}

export function fieldBytes(msg: Uint8Array, num: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const f of decodeFields(msg)) {
    if (f.field === num && f.wire === 2) out.push(f.value as Uint8Array);
  }
  return out;
}

export function fieldVarint(msg: Uint8Array, num: number): number | undefined {
  for (const f of decodeFields(msg)) {
    if (f.field === num && f.wire === 0) return f.value as number;
  }
  return undefined;
}

export function fieldString(msg: Uint8Array, num: number): string | undefined {
  const b = fieldBytes(msg, num)[0];
  return b ? new TextDecoder().decode(b) : undefined;
}

// --- google.protobuf.Value decoding (MCP tool args) ---------------------------

function decodeDoubleLE(bytes: Uint8Array): number {
  const b = bytes.length >= 8 ? bytes.slice(0, 8) : concat(bytes, new Uint8Array(8 - bytes.length));
  return new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, true);
}

/** Decode a google.protobuf.Value message into plain JSON. */
export function decodeProtobufValue(msg: Uint8Array): unknown {
  let o = 0;
  const readVarint = (): number => {
    let shift = 0;
    let result = 0;
    for (;;) {
      if (o >= msg.length) throw new Error('truncated varint');
      const b = msg[o++];
      result |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80)) break;
    }
    return result >>> 0;
  };
  const readBytes = (len: number): Uint8Array => {
    const b = msg.slice(o, o + len);
    o += len;
    return b;
  };
  const dec = new TextDecoder();
  while (o < msg.length) {
    const tag = readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) { readVarint(); return null; } // null_value
    if (field === 2 && wire === 1) return decodeDoubleLE(readBytes(8)); // number_value
    if (field === 3 && wire === 2) return dec.decode(readBytes(readVarint())); // string_value
    if (field === 4 && wire === 0) return readVarint() !== 0; // bool_value
    if (field === 5 && wire === 2) { // struct_value
      const len = readVarint();
      const sub = readBytes(len);
      const obj: Record<string, unknown> = {};
      for (const entry of fieldBytes(sub, 1)) {
        const k = fieldString(entry, 1) ?? '';
        const v = fieldBytes(entry, 2)[0];
        obj[k] = v ? decodeProtobufValue(v) : null;
      }
      return obj;
    }
    if (field === 6 && wire === 2) { // list_value
      const len = readVarint();
      const sub = readBytes(len);
      return fieldBytes(sub, 1).map((v) => decodeProtobufValue(v));
    }
    // Skip unknown.
    if (wire === 0) readVarint();
    else if (wire === 2) { const len = readVarint(); o += len; }
    else if (wire === 5) o += 4;
    else if (wire === 1) o += 8;
    else break;
  }
  return null;
}

/** Decode a map<string, Value> field (repeated entries) into a plain object. */
export function decodeValueMap(msg: Uint8Array, num: number): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const entry of fieldBytes(msg, num)) {
    const k = fieldString(entry, 1) ?? '';
    const v = fieldBytes(entry, 2)[0];
    obj[k] = v ? decodeProtobufValue(v) : null;
  }
  return obj;
}

// --- Connect framing ----------------------------------------------------------

export interface ConnectFrame { compressed: boolean; payload: Uint8Array }
export interface ConnectError { code: string; message: string }

/** Split a byte stream into Connect frames (tolerates partial tails). Flag-0x02 error frames are parsed, not yielded. */
export function splitFrames(buf: Uint8Array): { frames: ConnectFrame[]; errors: ConnectError[]; rest: Uint8Array } {
  const frames: ConnectFrame[] = [];
  const errors: ConnectError[] = [];
  let o = 0;
  while (o + 5 <= buf.length) {
    const flag = buf[o];
    const compressed = flag === 0x01;
    if (flag !== 0x00 && flag !== 0x01 && flag !== 0x02) break;
    const len = (buf[o + 1] << 24) | (buf[o + 2] << 16) | (buf[o + 3] << 8) | buf[o + 4];
    if (len < 0 || o + 5 + len > buf.length) break;
    let payload = buf.slice(o + 5, o + 5 + len);
    o += 5 + len;
    if (flag === 0x02) {
      // Connect end trailer. A successful unary ends with `{}`; only `{error:...}` is a failure.
      try {
        const parsed = JSON.parse(new TextDecoder().decode(payload));
        if (parsed?.error) {
          errors.push({ code: String(parsed.error.code || 'unknown'), message: String(parsed.error.message || '') });
        }
      } catch {
        const raw = new TextDecoder().decode(payload.slice(0, 300)).trim();
        if (raw) errors.push({ code: 'unknown', message: raw });
      }
      continue;
    }
    if (compressed) {
      try { payload = gunzipSync(payload); } catch { o -= 5 + len; break; }
    }
    frames.push({ compressed, payload });
  }
  return { frames, errors, rest: buf.slice(o) };
}

export function frameMessage(payload: Uint8Array, compress = false): Uint8Array {
  let body = payload;
  let magic = 0x00;
  if (compress) {
    body = gzipSync(payload);
    magic = 0x01;
  }
  const header = new Uint8Array(5);
  header[0] = magic;
  const len = body.length;
  header[1] = (len >>> 24) & 0xff;
  header[2] = (len >>> 16) & 0xff;
  header[3] = (len >>> 8) & 0xff;
  header[4] = len & 0xff;
  return concat(header, body);
}

// --- endpoint + headers ---------------------------------------------------------

export const CURSOR_AGENT_HOST = 'agentn.global.api5.cursor.sh';
export const CURSOR_RUN_PATH = '/agent.v1.AgentService/Run';

export function cursorAgentBaseUrl(): string {
  const o = (process.env.ASX_CURSOR_AGENT_URL || '').trim().replace(/\/+$/, '');
  return o || `https://${CURSOR_AGENT_HOST}`;
}

/** CLI version string for x-cursor-client-version. Override with ASX_CURSOR_CLIENT_VERSION. */
export function cursorClientVersion(): string {
  const v = (process.env.ASX_CURSOR_CLIENT_VERSION || '').trim();
  return v || 'cli-2026.09.10-fd3934a';
}

/** Exact header set the real CLI sends on Run (captured live). No checksum. */
export function cursorRunHeaders(token: string, requestId = randomUUID()): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/connect+proto',
    'Connect-Protocol-Version': '1',
    'connect-accept-encoding': 'gzip,br',
    'connect-content-encoding': 'gzip',
    'User-Agent': 'connect-es/1.6.1',
    'x-cursor-client-type': 'cli',
    'x-cursor-client-version': cursorClientVersion(),
    'x-ghost-mode': 'true',
    'x-request-id': requestId,
  };
}

// --- model reference parsing ----------------------------------------------------

export interface CursorModelRef {
  /** Base model id (variant suffixes stripped, brackets removed). */
  base: string;
  /** Explicit bracket params: `base[effort=high,thinking=true]`. */
  params: Record<string, string>;
  /** True when the raw string carried bracket overrides. */
  hasBrackets: boolean;
}

/**
 * Parse a cursor model reference:
 *   `claude-opus-5`                              -> base only
 *   `claude-opus-5[effort=high,thinking=true]`   -> base + params (CLI syntax)
 *   `claude-opus-5-high`                         -> base (legacy suffix; see splitCursorVariant)
 */
export function parseCursorModelRef(ref: string): CursorModelRef {
  const s = (ref || '').trim();
  const open = s.indexOf('[');
  if (open === -1) return { base: s, params: {}, hasBrackets: false };
  const close = s.lastIndexOf(']');
  const base = s.slice(0, open).trim();
  const params: Record<string, string> = {};
  if (close > open) {
    for (const part of s.slice(open + 1, close).split(',')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k) params[k] = v;
    }
  }
  return { base, params, hasBrackets: true };
}

/** Effort tokens used in legacy suffixed slugs (longest first). */
const CURSOR_EFFORTS = ['extra-high', 'xhigh', 'minimal', 'medium', 'high', 'low', 'none', 'max'] as const;

export interface CursorVariantSplit {
  base: string;
  effort?: string;
  thinking?: boolean;
  fast?: boolean;
}

/**
 * Split a legacy variant slug into base + parameters.
 *   `claude-opus-5-high`              -> opus-5 + effort=high
 *   `claude-opus-5-thinking-high`     -> opus-5 + thinking + effort=high
 *   `gpt-5.6-sol-low-fast`            -> sol + effort=low + fast
 *   `grok-4.5-fast-medium`            -> grok-4.5 + fast + effort=medium
 *   `claude-4.6-sonnet-medium-thinking` (old order) -> base + effort=medium + thinking
 *   `claude-4.5-sonnet-thinking`      -> base + thinking (no effort)
 * Names like `gemini-3.8-flash` are untouched (flash != fast, no effort token).
 */
export function splitCursorVariant(slug: string): CursorVariantSplit {
  let s = (slug || '').trim();
  let fast = false;
  let thinking = false;
  // Trailing -fast (but never -flash).
  if (/-fast$/i.test(s) && !/-flash$/i.test(s)) {
    fast = true;
    s = s.slice(0, -'-fast'.length);
  }
  // New order: -thinking-<effort> at the end.
  let m = s.match(/-thinking-([a-z-]+)$/i);
  if (m && (CURSOR_EFFORTS as readonly string[]).includes(m[1].toLowerCase())) {
    thinking = true;
    const effort = m[1].toLowerCase();
    s = s.slice(0, -(('-thinking-' + m[1]).length));
    // Infix -fast- (grok-4.5-fast-medium): strip after effort split.
    if (/-fast$/i.test(s)) { fast = true; s = s.slice(0, -'-fast'.length); }
    return { base: s, effort, thinking, fast: fast || undefined };
  }
  // Old order: trailing -thinking, effort before it.
  if (/-thinking$/i.test(s)) {
    thinking = true;
    s = s.slice(0, -'-thinking'.length);
  }
  for (const e of CURSOR_EFFORTS) {
    if (s.toLowerCase().endsWith(`-${e}`)) {
      const base = s.slice(0, -(e.length + 1));
      if (!base) break;
      if (/-fast$/i.test(base)) {
        return { base: base.slice(0, -'-fast'.length), effort: e, thinking: thinking || undefined, fast: true };
      }
      return { base, effort: e, thinking: thinking || undefined, fast: fast || undefined };
    }
  }
  if (/-fast$/i.test(s)) { fast = true; s = s.slice(0, -'-fast'.length); }
  return { base: s, thinking: thinking || undefined, fast: fast || undefined };
}

// --- agent.v1 request builders ----------------------------------------------------

export const AGENT_MODE = { AGENT: 1, ASK: 2, PLAN: 3 } as const;

export interface CursorHistoryToolCall { id: string; name: string; argsJson: string }

function encodeTextContent(text: string): Uint8Array {
  return encMsg(1, encStr(1, text)); // UserContent/AssistantContent/ToolResultContent {1: text {1: text}}
}

function encodeHistoryUser(content: string): Uint8Array {
  return encMsg(1, encMsg(1, encodeTextContent(content))); // HistoryMessage{1: user{1: content{1: text}}}
}

function encodeHistoryAssistant(text: string, toolCalls: CursorHistoryToolCall[] = []): Uint8Array {
  const parts: Uint8Array[] = [];
  if (text) parts.push(encMsg(1, encodeTextContent(text))); // AssistantMessage{1: content}
  for (const t of toolCalls) {
    const tc = concat(encStr(1, t.id), encStr(2, t.name), encStr(3, t.argsJson));
    parts.push(encMsg(1, encMsg(4, tc))); // content{4: tool_call}
  }
  return encMsg(2, concat(...parts)); // HistoryMessage{2: assistant}
}

function encodeHistoryTool(toolCallId: string, toolName: string, content: string, isError = false): Uint8Array {
  const parts = [encStr(1, toolCallId), encStr(2, toolName), encMsg(3, encodeTextContent(content))];
  if (isError) parts.push(encBool(4, true));
  return encMsg(3, concat(...parts)); // HistoryMessage{3: tool}
}

export interface CursorToolDef { name: string; description?: string; parameters?: unknown }

function encodeMcpTools(tools: CursorToolDef[]): Uint8Array {
  const defs: Uint8Array[] = [];
  for (const t of tools) {
    const schema = (t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} });
    defs.push(encMsg(1, concat(
      encStr(1, t.name),
      encStr(2, t.description || ''),
      // NOTE: field 3 (input_schema) intentionally omitted — it is not a Struct
      // and the server rejects Struct bytes here. input_schema_json carries it.
      encStr(4, 'asx'), // provider_identifier
      encStr(5, t.name), // tool_name
      encStr(6, JSON.stringify(schema)), // input_schema_json
    )));
  }
  return concat(...defs); // McpTools{1: mcp_tools[]}
}

function encodeRequestedModel(modelId: string, params: Record<string, string>, isVariant: boolean): Uint8Array {
  const parts: Uint8Array[] = [encStr(1, modelId)];
  for (const [k, v] of Object.entries(params)) {
    if (v === '') continue;
    parts.push(encMsg(3, concat(encStr(1, k), encStr(2, v))));
  }
  if (isVariant) parts.push(encBool(8, true));
  return concat(...parts);
}

export interface CursorRunInput {
  modelId: string;
  /** RequestedModel parameters (effort/thinking/fast/context). Empty = server defaults. */
  modelParams?: Record<string, string>;
  /** True when modelId is a legacy variant slug sent verbatim. */
  isVariantString?: boolean;
  // NOTE: no system field — AgentRunRequest.custom_system_prompt is an
  // internal-only CLI-options channel ("unknown option '--system-prompt'" for
  // normal prompts). The backend folds system text into the user message.
  messages: Array<{
    role: 'user' | 'assistant' | 'tool';
    content: string;
    toolCalls?: CursorHistoryToolCall[];
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
  }>;
  tools?: CursorToolDef[];
  conversationId?: string;
  runId?: string;
  /** Include full history in the action (default true). Fresh-convo style omits it. */
  includeHistory?: boolean;
}

/**
 * Build one gzipped AgentClientMessage frame for AgentService/Run.
 * Stateless per turn: full history rides the action; conversation_state is empty.
 */
export function buildAgentRunFrame(input: CursorRunInput): Uint8Array {
  const history: Uint8Array[] = [];
  for (const m of input.messages) {
    if (m.role === 'user') history.push(encodeHistoryUser(m.content));
    else if (m.role === 'assistant') history.push(encodeHistoryAssistant(m.content, m.toolCalls || []));
    else history.push(encodeHistoryTool(m.toolCallId || '', m.toolName || '', m.content, m.isError));
  }
  // The new user message mirrors the latest user turn (CLI semantics: the action
  // carries the fresh message, history carries context).
  let latestUser = '';
  for (let i = input.messages.length - 1; i >= 0; i--) {
    if (input.messages[i].role === 'user') { latestUser = input.messages[i].content; break; }
  }
  const hasTools = (input.tools?.length || 0) > 0;
  const userMessage = concat(
    encStr(1, latestUser),
    encStr(2, randomUUID()), // message_id
    encMsg(3, new Uint8Array(0)), // selected_context (CLI sends it explicitly empty)
    encVar(4, hasTools ? AGENT_MODE.AGENT : AGENT_MODE.ASK), // mode
  );
  const action = encMsg(2, encMsg(1, concat(
    encMsg(1, userMessage), // user_message_action{1: user_message}
    ...((input.includeHistory !== false && history.length) ? [encMsg(7, concat(...history))] : []),
  )));
  const modelId = input.modelId;
  const runRequest = concat(
    encMsg(1, new Uint8Array(0)), // conversation_state (empty: stateless turn)
    action, // 2
    // NOTE: no model_details(3)/harness(13)/agent_session_id(26): the CLI omits
    // them on fresh runs; the server rejects unknown combinations (bisected).
    ...(hasTools ? [encMsg(4, encodeMcpTools(input.tools || []))] : [encMsg(4, new Uint8Array(0))]),
    encStr(5, input.conversationId || randomUUID()),
    encMsg(9, encodeRequestedModel(modelId, input.modelParams || {}, input.isVariantString || false)),
    encVar(12, 0), // exclude_workspace_context (CLI sends explicit false)
    encStr(16, input.conversationId || randomUUID()), // conversation_group_id
    encStr(25, input.runId || randomUUID()),
  );
  const clientMessage = encMsg(1, runRequest); // AgentClientMessage{1: run_request}
  return frameMessage(clientMessage, true); // CLI gzips (connect-content-encoding: gzip)
}

// --- agent.v1 response parsing ------------------------------------------------------

export interface CursorRunText { kind: 'text'; text: string }
export interface CursorRunTool {
  kind: 'tool';
  callId: string;
  name: string;
  /** Complete JSON args (MCP calls arrive whole; native deltas accumulate). */
  argsJson: string;
  /** True when argsJson is a delta fragment to append. */
  isDelta: boolean;
}
export interface CursorRunDone { kind: 'done' }
export type CursorRunItem = CursorRunText | CursorRunTool | CursorRunDone;

function parseMcpToolCall(mcpCall: Uint8Array): { name: string; argsJson: string } | null {
  const args = fieldBytes(mcpCall, 1)[0]; // McpArgs
  if (!args) return null;
  const name = fieldString(args, 5) || fieldString(args, 1) || '';
  const map = decodeValueMap(args, 2);
  return { name, argsJson: JSON.stringify(map) };
}

/** ToolCall oneof member numbers we translate (15 = mcp_tool_call). */
const TOOLCALL_MCP = 15;

/**
 * Parse one AgentServerMessage payload into run items.
 * Unknown / native-tool updates are skipped (dlog at the call site as needed).
 */
export function parseAgentServerMessage(payload: Uint8Array): CursorRunItem[] {
  const out: CursorRunItem[] = [];
  let updates: Uint8Array[];
  try {
    updates = fieldBytes(payload, 1); // interaction_update
  } catch {
    return out;
  }
  for (const u of updates) {
    let fields: ReturnType<typeof decodeFields>;
    try {
      fields = decodeFields(u);
    } catch {
      continue;
    }
    for (const f of fields) {
      if (f.wire !== 2) continue;
      const body = f.value as Uint8Array;
      try {
        if (f.field === 1) { // text_delta {1: text}
          const text = fieldString(body, 1);
          if (text) out.push({ kind: 'text', text });
        } else if (f.field === 7 || f.field === 2) {
          // partial_tool_call / tool_call_started {1: call_id, 2: tool_call, 3: args_text_delta, 4: model_call_id}
          const callId = fieldString(body, 1) || '';
          const toolCall = fieldBytes(body, 2)[0];
          const mcp = toolCall ? fieldBytes(toolCall, TOOLCALL_MCP)[0] : undefined;
          if (mcp) {
            const parsed = parseMcpToolCall(mcp);
            if (parsed && parsed.name) {
              out.push({ kind: 'tool', callId, name: parsed.name, argsJson: parsed.argsJson, isDelta: false });
              continue;
            }
          }
          // Native (non-MCP) tool call the proxy cannot execute: note it once
          // (on started), never emit a nameless tool delta (poisons agents).
          if (callId && toolCall && !mcp && f.field === 2) {
            out.push({ kind: 'text', text: `\n[cursor] model requested a native tool call (${callId.split('\n')[0]}) the proxy cannot execute; continuing as text.\n` });
          }
        } else if (f.field === 14) { // turn_ended
          out.push({ kind: 'done' });
        }
        // thinking_delta(4), token_delta(8), heartbeats(13), checkpoints: ignored.
      } catch {
        continue;
      }
    }
  }
  return out;
}

/**
 * Per-stream incremental parser: Connect frames -> run items.
 * Tool deltas for the same call id accumulate; each call id maps to a stable
 * numeric index for the proxy's tool accumulator.
 */
export class CursorRunParser {
  private buf: Uint8Array = new Uint8Array(0);
  private callIndex = new Map<string, number>();
  private nextIndex = 0;
  private done = false;
  /** Last emission per index, to suppress exec/transcript double-delivery. */
  private lastEmitted = new Map<number, string>();

  push(chunk: Uint8Array): Array<
    | { type: 'text'; text: string }
    | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argsDelta?: string }
    | { type: 'done' }
    | { type: 'error'; message: string }
  > {
    const out: Array<
      | { type: 'text'; text: string }
      | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argsDelta?: string }
      | { type: 'done' }
      | { type: 'error'; message: string }
    > = [];
    this.buf = concat(this.buf, chunk);
    const { frames, errors, rest } = splitFrames(this.buf);
    this.buf = rest;
    for (const e of errors) {
      // The server terminates some streams with an empty flag-0x02 frame ("{}"):
      // no code and no message means benign end-of-stream, not a failure.
      if (e.code === 'unknown' && !e.message) continue;
      out.push({ type: 'error', message: `cursor upstream: [${e.code}] ${e.message}`.slice(0, 500) });
    }
    for (const f of frames) {
      for (const item of parseAgentServerMessage(f.payload)) {
        if (item.kind === 'text') {
          // Server text_deltas are true incremental deltas (verified live).
          if (item.text) out.push({ type: 'text', text: item.text });
        } else if (item.kind === 'tool') {
          // Server joins two ids with \n (client call id + model call id); the
          // first is the stable per-call key.
          const callKey = item.callId.split('\n')[0] || item.callId;
          let idx = this.callIndex.get(callKey);
          if (idx === undefined) {
            idx = this.nextIndex++;
            this.callIndex.set(callKey, idx);
          }
          // The same call arrives twice (exec capture + transcript): suppress
          // exact replays so the accumulator does not double args JSON.
          const sig = `${item.name || ''}\n${item.argsJson || ''}`;
          if (sig.trim() && this.lastEmitted.get(idx) === sig) continue;
          this.lastEmitted.set(idx, sig);
          out.push({
            type: 'tool_call_delta',
            index: idx,
            ...(callKey ? { id: callKey } : {}),
            ...(item.name ? { name: item.name } : {}),
            ...(item.argsJson ? { argsDelta: item.argsJson } : {}),
          });
        } else if (item.kind === 'done' && !this.done) {
          this.done = true;
          out.push({ type: 'done' });
        }
      }
    }
    return out;
  }

  flush(): Array<{ type: 'done' }> {
    if (this.done) return [];
    this.done = true;
    return [{ type: 'done' }];
  }
}

// --- AvailableModels exact parsing ----------------------------------------------------
// Response: {1 model_names[], 2 models[]}
// AvailableModel: {1 name, 5 supports_agent, 17 client_display_name,
//   18 server_model_name, 29 parameter_definitions[] {1 id},
//   30 variants[] {9 variant_string_representation, 11 legacy_slug}, 36 legacy_slugs[]}

export interface CursorModelMeta {
  name: string;
  supportsAgent: boolean;
  serverName?: string;
  displayName?: string;
  /** Parameter ids the model accepts (effort/thinking/fast/context). */
  paramIds: string[];
  /** Full variant strings (`base[k=v,...]`) offered for this model. */
  variants: string[];
  /** Legacy suffixed slugs (`base-high`, `base-thinking-high`). */
  legacySlugs: string[];
}

export function parseAvailableModels(payload: Uint8Array): CursorModelMeta[] {
  const out: CursorModelMeta[] = [];
  let models: Uint8Array[];
  try {
    models = fieldBytes(payload, 2);
  } catch {
    return out;
  }
  for (const m of models) {
    try {
      const name = fieldString(m, 1);
      if (!name) continue;
      const supportsRaw = fieldVarint(m, 5);
      const paramIds: string[] = [];
      for (const p of fieldBytes(m, 29)) {
        const id = fieldString(p, 1);
        if (id) paramIds.push(id);
      }
      const variants: string[] = [];
      const legacySlugs: string[] = [];
      for (const v of fieldBytes(m, 30)) {
        const vs = fieldString(v, 9);
        if (vs) variants.push(vs);
        const ls = fieldString(v, 11);
        if (ls) legacySlugs.push(ls);
      }
      for (const lb of fieldBytes(m, 36)) {
        const s = new TextDecoder().decode(lb);
        if (s) legacySlugs.push(s);
      }
      out.push({
        name,
        supportsAgent: supportsRaw === undefined ? true : supportsRaw !== 0,
        serverName: fieldString(m, 18),
        displayName: fieldString(m, 17),
        paramIds,
        variants,
        legacySlugs,
      });
    } catch {
      continue;
    }
  }
  return out;
}

/** AvailableModelsRequest body the CLI sends: {5 use_model_parameters, 7 do_not_use_markdown}. */
export function buildAvailableModelsRequest(): Uint8Array {
  return concat(encBool(5, true), encBool(7, true));
}

// --- managed bidi turn ----------------------------------------------------------
// The Run stream is a conversation, not a plain response: after run_request the
// server asks for request context (workspace snapshot) via exec_server_message
// and waits. Tool calls for client-side (MCP) tools also arrive as exec
// messages. This loop answers the context handshake, converts MCP exec calls
// into stream updates, and returns a plain update stream the response parser
// consumes. Native exec calls the proxy cannot run end the turn with a note.

export interface BidiTurnOpts {
  stallTimeoutMs?: number;
  maxTurnMs?: number;
  /** Reject (vs empty-success) the request-context handshake (experiments). */
  rejectContext?: boolean;
  onLog?: (msg: string) => void;
}

function bidiStallMs(): number {
  const v = Number.parseInt(process.env.ASX_CURSOR_STALL_TIMEOUT_MS || '', 10);
  return Number.isFinite(v) && v > 0 ? v : 180_000;
}

function bidiMaxMs(): number {
  const v = Number.parseInt(process.env.ASX_CURSOR_MAX_TURN_MS || '', 10);
  return Number.isFinite(v) && v > 0 ? v : 600_000;
}

/** Build the exec reply accepting request context with an empty snapshot. */
export function buildRequestContextReply(execMsg: Uint8Array, reject = false): Uint8Array | null {
  if (fieldBytes(execMsg, 10).length === 0) return null; // not a context request
  // id/exec_id are proto3-optional (T:13 = uint32 varint): the server omits them
  // when empty and the reply correlates implicitly. Echo only when present.
  const id = fieldVarint(execMsg, 1);
  const execId = fieldString(execMsg, 15);
  const result = reject
    ? encMsg(3, encStr(1, 'asx proxy has no workspace context')) // rejected{reason}
    : encMsg(1, encMsg(1, new Uint8Array(0))); // success{request_context: {}}
  const execReply = concat(
    ...(id !== undefined ? [encVar(1, id)] : []),
    ...(execId ? [encStr(15, execId)] : []),
    encMsg(10, result), // request_context_result
  );
  return frameMessage(encMsg(2, execReply), false); // AgentClientMessage{2: exec_client_message}
}

/** The control frame the CLI sends after its exec reply (stream_close, empty). */
export function buildStreamCloseControl(): Uint8Array {
  return frameMessage(encMsg(5, encMsg(1, new Uint8Array(0))), false);
}

export interface CapturedMcpCall { callId: string; toolCallBytes: Uint8Array }

/**
 * Extract an MCP tool call from an exec_server_message (field 11 mcp_args),
 * rewrapped as a ToolCall{15: mcp_tool_call} for the update parser.
 */
export function captureExecMcpCall(execMsg: Uint8Array): CapturedMcpCall | null {
  const mcpArgs = fieldBytes(execMsg, 11)[0];
  if (!mcpArgs) return null;
  const callId = fieldString(mcpArgs, 3) || fieldString(execMsg, 15) || randomUUID();
  const toolCall = encMsg(15, encMsg(1, mcpArgs)); // ToolCall{15: mcp_tool_call{1: args}}
  return { callId, toolCallBytes: toolCall };
}

/** Build KV replies for one kv_server_message. Stateless per turn: an in-memory
 * blob map answers gets; sets are acked (and cached for later gets in the turn). */
export function buildKvReplies(
  kvMsg: Uint8Array,
  store: Map<string, Uint8Array>,
): Uint8Array[] {
  const out: Uint8Array[] = [];
  const id = fieldVarint(kvMsg, 1);
  const idPart = id !== undefined ? [encVar(1, id)] : [];
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
  for (const set of fieldBytes(kvMsg, 3)) {
    const bid = fieldBytes(set, 1)[0];
    const data = fieldBytes(set, 2)[0];
    if (bid && data) store.set(b64(bid), data);
    const reply = concat(...idPart, encMsg(3, new Uint8Array(0))); // set_blob_result{}
    out.push(frameMessage(encMsg(3, reply), false)); // AgentClientMessage{3: kv_client_message}
  }
  for (const get of fieldBytes(kvMsg, 2)) {
    const bid = fieldBytes(get, 1)[0];
    const hit = bid ? store.get(b64(bid)) : undefined;
    const result = hit ? encMsg(1, hit) : new Uint8Array(0); // blob_data or miss
    const reply = concat(...idPart, encMsg(2, result)); // get_blob_result
    out.push(frameMessage(encMsg(3, reply), false));
  }
  return out;
}

/** Synthesize an interaction_update partial_tool_call frame from a captured call. */
export function synthPartialToolCall(call: CapturedMcpCall): Uint8Array {
  const partial = concat(
    encStr(1, call.callId),
    encMsg(2, call.toolCallBytes),
    encStr(4, call.callId),
  );
  return frameMessage(encMsg(1, encMsg(7, partial)), false); // server{1: update{7: partial_tool_call}}
}

/** Synthesize a turn_ended frame to close a turn early. */
export function synthTurnEnded(): Uint8Array {
  return frameMessage(encMsg(1, encMsg(14, new Uint8Array(0))), false);
}

/** Synthesize a Connect error frame (flag 0x02). */
export function synthErrorFrame(code: string, message: string): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify({ error: { code, message } }));
  const header = new Uint8Array(5);
  header[0] = 0x02;
  header[1] = (payload.length >>> 24) & 0xff;
  header[2] = (payload.length >>> 16) & 0xff;
  header[3] = (payload.length >>> 8) & 0xff;
  header[4] = payload.length & 0xff;
  return concat(header, payload);
}

function synthTextFrame(text: string): Uint8Array {
  return frameMessage(encMsg(1, encMsg(1, encStr(1, text))), false); // update{1: text_delta{1: text}}
}

/**
 * Run one managed bidi turn: send the run frame, answer the request-context
 * handshake, translate exec MCP calls into stream updates, and return a
 * fetch-compatible Response over the resulting update stream.
 */
export async function runAgentTurn(req: {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}, opts: BidiTurnOpts = {}): Promise<Response> {
  const u = new URL(req.url);
  const session = http2.connect(u.origin);
  const log = opts.onLog || (() => {});
  const h2headers: Record<string, string> = { ':method': 'POST', ':path': u.pathname + u.search };
  for (const [k, v] of Object.entries(req.headers)) {
    if (H2_HOP_HEADERS.has(k.toLowerCase())) continue;
    h2headers[k.toLowerCase()] = v;
  }
  const stream = session.request(h2headers, { endStream: false });
  const ttfbMs = cursorTtfbMs();
  const resHeaders = await new Promise<Record<string, string | string[]>>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('cursor upstream timed out waiting for response headers');
      try { stream.destroy(err); } catch { /* noop */ }
      try { session.destroy(err); } catch { /* noop */ }
      reject(err);
    }, ttfbMs);
    stream.on('response', (headers) => {
      clearTimeout(timer);
      resolve(headers as Record<string, string | string[]>);
    });
    stream.on('error', (e) => {
      clearTimeout(timer);
      try { session.destroy(e as Error); } catch { /* noop */ }
      reject(e);
    });
  });
  const statusRaw = (resHeaders as any)[':status'];
  const status = typeof statusRaw === 'number' ? statusRaw : Number.parseInt(String(statusRaw), 10) || 200;
  const outHeaders = new Headers();
  for (const [k, v] of Object.entries(resHeaders)) {
    if (k.startsWith(':')) continue;
    if (Array.isArray(v)) {
      for (const one of v) outHeaders.append(k, String(one));
    } else if (v !== undefined) {
      outHeaders.set(k, String(v));
    }
  }

  const stallMs = opts.stallTimeoutMs ?? bidiStallMs();
  const maxMs = opts.maxTurnMs ?? bidiMaxMs();
  const startedAt = Date.now();
  const blobStore = new Map<string, Uint8Array>();
  let buf: Uint8Array = new Uint8Array(0);
  let finished = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const pending: Uint8Array[] = [];

  const emit = (bytes: Uint8Array) => {
    if (finished) return;
    if (ctrl) {
      try { ctrl.enqueue(bytes); } catch { /* closed */ }
    } else {
      pending.push(bytes);
    }
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (maxTimer) clearTimeout(maxTimer);
    try { stream.close(); } catch { /* noop */ }
    try { session.close(); } catch { /* noop */ }
    if (ctrl) {
      try { ctrl.close(); } catch { /* noop */ }
    }
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      log(`[cursor-bidi] stall: no frames for ${stallMs}ms, ending turn`);
      emit(synthErrorFrame('timeout', 'cursor turn stalled: no response from upstream'));
      emit(synthTurnEnded());
      finish();
    }, stallMs);
  };
  maxTimer = setTimeout(() => {
    log(`[cursor-bidi] max turn time ${maxMs}ms reached, ending turn`);
    emit(synthTurnEnded());
    finish();
  }, maxMs);

  const endTurnEarly = (note?: string) => {
    if (note) emit(synthTextFrame(note));
    emit(synthTurnEnded());
    finish();
  };

  const handlePayload = (payload: Uint8Array) => {
    // KV blob sync (server state store): answer inline, never forward.
    let kvMsgs: Uint8Array[] = [];
    try {
      kvMsgs = fieldBytes(payload, 4); // kv_server_message
    } catch { /* noop */ }
    for (const kv of kvMsgs) {
      for (const reply of buildKvReplies(kv, blobStore)) {
        try { stream.write(reply); } catch { /* stream gone */ }
      }
    }
    if (kvMsgs.length > 0) return true; // consumed
    let execMsgs: Uint8Array[] = [];
    try {
      execMsgs = fieldBytes(payload, 2); // exec_server_message
    } catch { /* fall through: forward */ }
    if (execMsgs.length === 0) return false; // not an exec message: forward as-is
    for (const exec of execMsgs) {
      // 1. request-context handshake (required to start the run).
      const reply = buildRequestContextReply(exec, opts.rejectContext);
      if (reply) {
        log('[cursor-bidi] answering request_context handshake');
        try {
          stream.write(reply);
          stream.write(buildStreamCloseControl()); // CLI sends this right after
        } catch { /* stream gone */ }
        continue;
      }
      // 2. MCP tool call for client-side execution: capture into the update stream,
      // then end the turn (the agent executes it; results return next turn).
      const call = captureExecMcpCall(exec);
      if (call) {
        log(`[cursor-bidi] captured MCP tool call, ending turn`);
        emit(synthPartialToolCall(call));
        emit(synthTurnEnded());
        finish();
        return true;
      }
      // 3. Anything else the proxy cannot execute: end the turn with a note
      // instead of stalling (the server would wait for a reply forever).
      const kinds: string[] = [];
      try {
        for (const f of decodeFields(exec)) {
          if (f.field !== 1 && f.field !== 15 && f.field !== 39) kinds.push(String(f.field));
        }
      } catch { /* noop */ }
      log(`[cursor-bidi] unhandled exec message (fields ${kinds.join(',') || '?'}), ending turn`);
      endTurnEarly(`\n[cursor] model requested an exec operation (${kinds.join(',') || 'unknown'}) the proxy cannot run; ending turn.\n`);
      return true;
    }
    return true; // consumed
  };

  stream.on('data', (chunk: Buffer) => {
    if (finished) return;
    armIdle();
    buf = concat(buf, new Uint8Array(chunk));
    const { frames, errors, rest } = splitFrames(buf);
    buf = rest;
    for (const f of frames) {
      const consumed = handlePayload(f.payload);
      if (!consumed) emit(frameMessage(f.payload, false));
      // Detect turn_ended to close promptly (parser also sees it).
      try {
        for (const u of fieldBytes(f.payload, 1)) {
          if (fieldBytes(u, 14).length > 0) { finish(); break; }
        }
      } catch { /* noop */ }
      if (finished) break;
    }
    for (const e of errors) {
      if (e.code === 'unknown' && !e.message) continue; // benign end-of-stream marker
      emit(synthErrorFrame(e.code, e.message));
      finish();
      break;
    }
    if (Date.now() - startedAt > maxMs) finish();
  });
  stream.on('end', () => finish());
  stream.on('error', (e) => {
    if (!finished) {
      emit(synthErrorFrame('transport', e?.message || 'h2 stream error'));
    }
    finish();
  });

  armIdle();
  stream.write(req.body); // keep the stream open: more client messages follow

  const webBody = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
      for (const p of pending.splice(0)) {
        try { controller.enqueue(p); } catch { /* closed */ }
      }
      if (finished) {
        try { controller.close(); } catch { /* noop */ }
      }
    },
    cancel() {
      finish();
    },
  });
  return new Response(webBody, { status, headers: outHeaders });
}

// --- HTTP/2 transport (agent RPC is h2-only; fetch/undici cannot speak it) ---

function cursorTtfbMs(): number {
  const env = process.env.ASX_PROXY_TTFB_TIMEOUT_MS;
  if (env) {
    const n = Number.parseInt(env, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 120_000;
}

const H2_HOP_HEADERS = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade']);

/**
 * POST over a fresh HTTP/2 session and return a fetch-compatible Response
 * whose body streams the upstream bytes. Throws on transport failure / TTFB
 * timeout so the server retry loop applies.
 */
export async function executeH2Post(req: {
  url: string;
  headers: Record<string, string>;
  body: string | Uint8Array;
}): Promise<Response> {
  const u = new URL(req.url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`cursor h2 transport: unsupported protocol ${u.protocol}`);
  }
  const session = http2.connect(u.origin);
  const failSession = (e: unknown) => {
    try { session.destroy(e as Error); } catch { /* already gone */ }
  };
  session.on('error', () => { /* surfaced per-stream */ });
  const h2headers: Record<string, string> = {
    ':method': 'POST',
    ':path': u.pathname + u.search,
  };
  for (const [k, v] of Object.entries(req.headers)) {
    if (H2_HOP_HEADERS.has(k.toLowerCase())) continue;
    h2headers[k.toLowerCase()] = v;
  }
  const stream = session.request(h2headers, { endStream: false });
  const ttfbMs = cursorTtfbMs();
  const resHeaders = await new Promise<Record<string, string | string[]>>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('cursor upstream timed out waiting for response headers');
      try { stream.destroy(err); } catch { /* noop */ }
      failSession(err);
      reject(err);
    }, ttfbMs);
    stream.on('response', (headers) => {
      clearTimeout(timer);
      resolve(headers as Record<string, string | string[]>);
    });
    stream.on('error', (e) => {
      clearTimeout(timer);
      failSession(e);
      reject(e);
    });
  }).catch((e) => {
    failSession(e);
    throw e;
  });
  const statusRaw = (resHeaders as any)[':status'];
  const status = typeof statusRaw === 'number' ? statusRaw : Number.parseInt(String(statusRaw), 10) || 200;
  const outHeaders = new Headers();
  for (const [k, v] of Object.entries(resHeaders)) {
    if (k.startsWith(':')) continue;
    if (Array.isArray(v)) {
      for (const one of v) outHeaders.append(k, String(one));
    } else if (v !== undefined) {
      outHeaders.set(k, String(v));
    }
  }
  const bodyBytes = typeof req.body === 'string' ? new TextEncoder().encode(req.body) : req.body;
  stream.on('error', () => { try { session.close(); } catch { /* noop */ } });
  const webBody = new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on('data', (chunk: Buffer) => {
        try { controller.enqueue(new Uint8Array(chunk)); } catch { /* closed */ }
      });
      stream.on('end', () => {
        try { controller.close(); } catch { /* noop */ }
        try { session.close(); } catch { /* noop */ }
      });
      stream.on('error', (e) => {
        try { controller.error(e); } catch { /* noop */ }
        try { session.close(); } catch { /* noop */ }
      });
    },
    cancel() {
      try { stream.destroy(); } catch { /* noop */ }
      try { session.close(); } catch { /* noop */ }
    },
  });
  stream.end(bodyBytes);
  return new Response(status === 204 || status === 304 ? null : webBody, { status, headers: outHeaders });
}
