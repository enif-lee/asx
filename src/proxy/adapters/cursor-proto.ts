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
import type { CommonToolDef } from '../types.js';
import {
  DELETE_NOT_FOUND_EXIT,
  crossWireTools,
  decodeNativeResult,
  isNotFound,
  parseLsOutput,
  parseRgOutput,
  planNativeCall,
  type NativeCall,
  type NativeOutcome,
  type NativePlan,
} from '../native-tools.js';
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

/** Like decodeFields but yields the raw tag+payload span of each field — needed to re-encode uint64/varint fields losslessly (decodeFields truncates >32-bit varints). */
export function walkFieldsRaw(buf: Uint8Array): Array<{ field: number; wire: number; raw: Uint8Array; value: Uint8Array }> {
  const out: Array<{ field: number; wire: number; raw: Uint8Array; value: Uint8Array }> = [];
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
    const start = o;
    const tag = readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      readVarint();
      out.push({ field, wire, raw: buf.slice(start, o), value: buf.slice(start, o) });
    } else if (wire === 2) {
      const len = readVarint();
      const vstart = o;
      o += len;
      if (o > buf.length) break;
      out.push({ field, wire, raw: buf.slice(start, o), value: buf.slice(vstart, o) });
    } else if (wire === 5) {
      o += 4;
      if (o > buf.length) break;
      out.push({ field, wire, raw: buf.slice(start, o), value: buf.slice(start, o) });
    } else if (wire === 1) {
      o += 8;
      if (o > buf.length) break;
      out.push({ field, wire, raw: buf.slice(start, o), value: buf.slice(start, o) });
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

/** Encode plain JSON as a google.protobuf.Value (inverse of decodeProtobufValue). */
export function encodeProtobufValue(v: unknown): Uint8Array {
  if (v === null || v === undefined) return encVar(1, 0);
  if (typeof v === 'number') return encodeField(2, 1, v);
  if (typeof v === 'string') return encStr(3, v);
  if (typeof v === 'boolean') return encBool(4, v);
  if (Array.isArray(v)) return encMsg(6, concat(...v.map((x) => encMsg(1, encodeProtobufValue(x)))));
  if (typeof v === 'object') return encMsg(5, encodeValueMap(v as Record<string, unknown>, 1));
  return encStr(3, String(v));
}

/** Encode a plain object as repeated map<string, Value> entries on field `num`. */
export function encodeValueMap(obj: Record<string, unknown>, num: number): Uint8Array {
  return concat(...Object.entries(obj).map(([k, v]) => encMsg(num, concat(encStr(1, k), encMsg(2, encodeProtobufValue(v))))));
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

/** Split a byte stream into Connect frames (tolerates partial tails). Flag-0x02 error frames are parsed, not yielded. `ended` marks that an end trailer was consumed — the RPC is complete even if the socket stays open. */
export function splitFrames(buf: Uint8Array): { frames: ConnectFrame[]; errors: ConnectError[]; rest: Uint8Array; ended: boolean } {
  const frames: ConnectFrame[] = [];
  const errors: ConnectError[] = [];
  let ended = false;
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
      ended = true;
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
  return { frames, errors, rest: buf.slice(o), ended };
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

/** McpToolDefinition {1 name, 2 description, 4 provider_identifier, 5 tool_name, 6 input_schema_json}. */
function encodeMcpToolDef(t: CursorToolDef): Uint8Array {
  const schema = (t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} });
  return concat(
    encStr(1, t.name),
    encStr(2, t.description || ''),
    // NOTE: field 3 (input_schema) intentionally omitted — it is not a Struct
    // and the server rejects Struct bytes here. input_schema_json carries it.
    encStr(4, 'asx'), // provider_identifier
    encStr(5, t.name), // tool_name
    encStr(6, JSON.stringify(schema)), // input_schema_json
  );
}

function encodeMcpTools(tools: CursorToolDef[]): Uint8Array {
  return concat(...tools.map((t) => encMsg(1, encodeMcpToolDef(t)))); // McpTools{1: mcp_tools[]}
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
  /**
   * Latest conversation_checkpoint_update bytes the server pushed (the real
   * CLI's ConversationStateStructure — it echoes it back verbatim, minus the
   * stripped usage tree). Empty/absent = fresh conversation, exactly like the
   * CLI's first turn.
   */
  conversationState?: Uint8Array;
  /** Include full history in the action (default true). Fresh-convo style omits it. */
  includeHistory?: boolean;
}

/** UserMessage {1 text, 2 message_id, 3 selected_context(empty), 4 mode} — what the CLI sends. */
function encodeUserMessage(text: string, hasTools: boolean): Uint8Array {
  return concat(
    encStr(1, text),
    encStr(2, randomUUID()), // message_id
    encMsg(3, new Uint8Array(0)), // selected_context (CLI sends it explicitly empty)
    encVar(4, hasTools ? AGENT_MODE.AGENT : AGENT_MODE.ASK), // mode
  );
}

/**
 * Build one gzipped AgentClientMessage frame for AgentService/Run.
 * Matches the real CLI: conversation_state echoes the last server checkpoint
 * (empty structure on the first turn) and the action carries only the new
 * user message — history lives in the state's turn blob ids, which the server
 * fetches back over the run's KV channel.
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
  const userMessage = encodeUserMessage(latestUser, hasTools);
  const action = encMsg(2, encMsg(1, concat(
    encMsg(1, userMessage), // user_message_action{1: user_message}
    ...((input.includeHistory !== false && history.length) ? [encMsg(7, concat(...history))] : []),
  )));
  const modelId = input.modelId;
  const convId = input.conversationId || randomUUID();
  const runRequest = concat(
    encMsg(1, input.conversationState || new Uint8Array(0)), // conversation_state
    action, // 2
    // NOTE: no model_details(3)/harness(13)/agent_session_id(26): the CLI leaves
    // them unset on local runs (agent_session_id only appears on cloud transfer).
    ...(hasTools ? [encMsg(4, encodeMcpTools(input.tools || []))] : [encMsg(4, new Uint8Array(0))]),
    encStr(5, convId),
    encMsg(9, encodeRequestedModel(modelId, input.modelParams || {}, input.isVariantString || false)),
    encVar(12, 0), // exclude_workspace_context (CLI sends explicit false)
    encStr(16, convId), // conversation_group_id defaults to the agent id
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
          // Native (non-MCP) tool call: never emit a nameless tool delta (poisons
          // agents) nor a visible note — the bidi run declines the matching exec op
          // and the model falls back to a declared tool.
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

// --- managed bidi run -----------------------------------------------------------
// The Run stream is a conversation, not a plain response: after run_request the
// server asks for request context (workspace snapshot) via exec_server_message
// and waits. Tool calls for client-side (MCP) tools also arrive as exec
// messages — the real CLI answers them on the same stream and the run
// continues. CursorRun answers the context handshake, persists KV blobs and
// checkpoints per conversation, converts MCP exec calls into stream updates,
// and re-exposes the update stream to each downstream response via attach().

export interface BidiTurnOpts {
  stallTimeoutMs?: number;
  maxTurnMs?: number;
  /** Reject (vs empty-success) the request-context handshake (experiments). */
  rejectContext?: boolean;
  /** Tools the agent declared: native exec ops run through them; unmapped declines name them. */
  tools?: CommonToolDef[];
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

/** How long an open run waits for MCP tool results before being abandoned. */
function toolWaitMs(): number {
  const v = Number.parseInt(process.env.ASX_CURSOR_TOOL_WAIT_MS || '', 10);
  return Number.isFinite(v) && v > 0 ? v : 1_800_000;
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

export interface CapturedMcpCall {
  callId: string;
  toolCallBytes: Uint8Array;
  /** ExecServerMessage.id (field 1, uint32) — echoed back on the mcp_result reply. */
  msgId?: number;
  /** ExecServerMessage.exec_id (field 15) — echoed back on the mcp_result reply. */
  execId?: string;
  /** Set when the call is a native exec op run through an agent tool (reply is the op's typed result, not mcp_result). */
  native?: CapturedNativeOp;
}

/**
 * Extract an MCP tool call from an exec_server_message (field 11 mcp_args),
 * rewrapped as a ToolCall{15: mcp_tool_call} for the update parser.
 */
export function captureExecMcpCall(execMsg: Uint8Array): CapturedMcpCall | null {
  const mcpArgs = fieldBytes(execMsg, 11)[0];
  if (!mcpArgs) return null;
  const callId = fieldString(mcpArgs, 3) || fieldString(execMsg, 15) || randomUUID();
  const toolCall = encMsg(15, encMsg(1, mcpArgs)); // ToolCall{15: mcp_tool_call{1: args}}
  const msgId = fieldVarint(execMsg, 1);
  const execId = fieldString(execMsg, 15);
  return { callId, toolCallBytes: toolCall, msgId, execId };
}

/**
 * ExecClientMessage answering an mcp_args call — the real client executes the
 * tool locally and replies on the SAME stream; the run does not end.
 *   ExecClientMessage {1 id, 15 exec_id, 11 mcp_result}
 *   McpResult {1 success: McpSuccess{1 content[]{1 text{1 text}}, 2 is_error}
 *            | 2 error: McpError{1 error}}
 */
export function buildMcpResultFrame(call: CapturedMcpCall, text: string, isError: boolean): Uint8Array {
  const contentItem = encMsg(1, encStr(1, text)); // McpToolResultContentItem{1: McpTextContent{1: text}}
  const success = concat(
    encMsg(1, contentItem),
    ...(isError ? [encBool(2, true)] : []),
  );
  const mcpResult = encMsg(1, success); // McpResult{1: success}
  const execReply = concat(
    ...(call.msgId !== undefined ? [encVar(1, call.msgId)] : []),
    ...(call.execId ? [encStr(15, call.execId)] : []),
    encMsg(11, mcpResult),
  );
  return frameMessage(encMsg(2, execReply), false); // AgentClientMessage{2: exec_client_message}
}

/**
 * ExecClientMessage{1 id, 15 exec_id, 28 subagent_result{2 error{2: message}}}.
 * The model's Task call arrives as `subagent_args` (field 28) — an exec op the
 * real client runs locally by hosting a nested conversation. The proxy cannot
 * host one, so reply with an explicit SubagentError: the run stays alive and
 * the model degrades to an inline answer instead of the turn dying silently.
 */
export function buildSubagentErrorFrame(execMsg: Uint8Array, message: string): Uint8Array {
  const msgId = fieldVarint(execMsg, 1);
  const execId = fieldString(execMsg, 15);
  const subagentResult = encMsg(2, encStr(2, message)); // SubagentResult{2: SubagentError{2: error}}
  const execReply = concat(
    ...(msgId !== undefined ? [encVar(1, msgId)] : []),
    ...(execId ? [encStr(15, execId)] : []),
    encMsg(28, subagentResult),
  );
  return frameMessage(encMsg(2, execReply), false);
}

/**
 * exec_server_message op field -> human-readable name (agent.v1.ExecServerMessage
 * oneof, extracted from the 2026.09.10 cursor-agent bundle). Fields 1/15/19/39/
 * 55/57 are envelope metadata, not ops.
 */
const EXEC_OP_NAME: Record<number, string> = {
  2: 'shell', 3: 'write_file', 4: 'delete_file', 5: 'grep', 7: 'read_file', 8: 'ls',
  9: 'diagnostics', 14: 'shell_stream', 16: 'background_shell', 17: 'list_mcp_resources',
  18: 'read_mcp_resource', 20: 'fetch', 21: 'record_screen', 22: 'computer_use',
  23: 'write_shell_stdin', 27: 'execute_hook', 28: 'subagent', 29: 'redacted_read',
  30: 'force_background_shell', 31: 'force_background_subagent', 36: 'mcp_state',
  37: 'subagent_await', 38: 'smart_mode_classifier', 40: 'canvas_diagnostics',
  41: 'shell_allowlist_precheck', 42: 'mcp_allowlist_precheck', 43: 'web_fetch_allowlist_precheck',
  44: 'git_diff', 45: 'pi_read', 46: 'pi_bash', 47: 'pi_edit', 48: 'pi_write',
  49: 'pi_grep', 50: 'pi_find', 51: 'pi_ls', 52: 'mini_swe_bash', 53: 'conversation_search',
  54: 'agent_store_conflict', 56: 'adopt',
};

/** exec envelope fields that are not tool ops (id/exec_id/span_context/etc.). */
const EXEC_META_FIELDS = new Set([1, 15, 19, 39, 55, 57]);

/**
 * op field -> [resultField, variantField, reasonFields].
 * Each exec result is a oneof {success, error|failure, rejected, ...}; we reply
 * `rejected` where the schema has it (the CLI's own "client refused to run"
 * signal) and `error` otherwise. reasonFields lists where the message string
 * lands inside the variant message.
 */
const EXEC_OP_DECLINE: Record<number, [number, number, number[]]> = {
  2: [2, 4, [3]],        // shell_result -> rejected{3: reason}
  3: [3, 6, [2]],        // write_result -> rejected{2: reason}
  4: [4, 6, [2]],        // delete_result -> rejected{2: reason}
  5: [5, 2, [1]],        // grep_result -> error{1: error}
  7: [7, 3, [2]],        // read_result -> rejected{2: reason}
  8: [8, 3, [2]],        // ls_result -> rejected{2: reason}
  9: [9, 3, [2]],        // diagnostics_result -> rejected{2: reason}
  17: [17, 3, [1]],      // list_mcp_resources -> rejected{1: reason}
  18: [18, 3, [1]],      // read_mcp_resource -> rejected{1: reason}
  20: [20, 2, [2]],      // fetch_result -> error{2: error}
  22: [22, 2, [1]],      // computer_use_result -> error{1: error}
  23: [23, 2, [1]],      // write_shell_stdin_result -> error{1: error}
  29: [29, 3, [2]],      // redacted_read_result -> rejected{2: reason}
  36: [36, 3, [1]],      // mcp_state -> rejected{1: reason}
  37: [37, 4, [1]],      // subagent_await -> error{1: error}
  53: [53, 2, [1]],      // conversation_search -> error{1: error}
  56: [56, 5, [1]],      // adopt -> error{1: error}
  // pi_* ops: server fields 45-51 -> client results 46-52 (offset by one).
  45: [46, 2, [1, 2]], 46: [47, 2, [1, 2]], 47: [48, 2, [1, 2]], 48: [49, 2, [1, 2]],
  49: [50, 2, [1, 2]], 50: [51, 2, [1, 2]], 51: [52, 2, [1, 2]],
  52: [55, 2, [1, 2]],   // mini_swe bash -> field 55
};

/** First tool-op field of an exec message (envelope fields excluded). */
export function execOpField(execMsg: Uint8Array): number | null {
  try {
    for (const f of decodeFields(execMsg)) {
      if (!EXEC_META_FIELDS.has(f.field) && f.wire === 2) return f.field;
    }
  } catch { /* noop */ }
  return null;
}

/**
 * Decline a native exec op the proxy cannot execute: answer with the op's typed
 * rejected/error result on the same stream so the run continues (the model
 * falls back to a declared MCP tool or a text answer) instead of ending the
 * turn. Ops not in the table get a generic result{2: error{1,2: msg}} — nearly
 * every Result oneof keeps `error` at field 2.
 */
export function buildExecDeclineFrame(execMsg: Uint8Array, message: string): Uint8Array | null {
  const opField = execOpField(execMsg);
  if (opField === null) return null;
  const [resultField, variantField, reasonFields] = EXEC_OP_DECLINE[opField] || [opField, 2, [1, 2]];
  const inner = concat(...reasonFields.map((n) => encStr(n, message)));
  const msgId = fieldVarint(execMsg, 1);
  const execId = fieldString(execMsg, 15);
  const execReply = concat(
    ...(msgId !== undefined ? [encVar(1, msgId)] : []),
    ...(execId ? [encStr(15, execId)] : []),
    encMsg(resultField, encMsg(variantField, inner)),
  );
  return frameMessage(encMsg(2, execReply), false); // AgentClientMessage{2: exec_client_message}
}

// --- native exec ops through the agent's own tools ------------------------------
// The model calls Cursor's built-in client tools (shell, read_file, grep, ...)
// even when MCP tools are declared. Ops with a canonical form (native-tools.ts)
// run through the agent's matching declared tool: the call goes downstream as a
// synthetic MCP call, and the agent's result comes back as the op's typed
// success/failure result, followed by stream_close like the CLI sends.

export interface CapturedNativeOp {
  /** ExecServerMessage op field (2 shell, 14 shell_stream, 7 read, ...). */
  opField: number;
  plan: NativePlan;
}

/** Reject implausible (sign-mangled int32 / zero) numeric args. */
const posInt = (n: number | undefined): number | undefined => (n !== undefined && n > 0 && n < 1e8 ? n : undefined);

/** Decode an exec op's args into a canonical native call (null = no canonical form). */
export function execNativeCall(execMsg: Uint8Array): { opField: number; call: NativeCall } | null {
  const opField = execOpField(execMsg);
  if (opField === null) return null;
  const a = fieldBytes(execMsg, opField)[0];
  if (!a) return null;
  const str = (n: number) => fieldString(a, n) || undefined;
  const num = (n: number) => posInt(fieldVarint(a, n));
  const bool = (n: number) => (fieldVarint(a, n) ?? 0) !== 0;
  let call: NativeCall | null = null;
  switch (opField) {
    case 2: case 14: // ShellArgs {1 command, 2 working_directory, 3 timeout, 15 description}
      if (str(1)) call = { op: 'shell', command: str(1)!, cwd: str(2), timeoutMs: num(3), description: str(15) };
      break;
    case 7: case 29: // ReadArgs {1 path, 4 offset, 5 limit}
      if (str(1)) call = { op: 'read', path: str(1)!, offset: num(4), limit: num(5) };
      break;
    case 3: { // WriteArgs {1 path, 2 file_text, 5 file_bytes}
      const bytes = fieldBytes(a, 5)[0];
      const content = str(2) ?? (bytes?.length ? new TextDecoder().decode(bytes) : '');
      if (str(1)) call = { op: 'write', path: str(1)!, content };
      break;
    }
    case 4: // DeleteArgs {1 path}
      if (str(1)) call = { op: 'delete', path: str(1)! };
      break;
    case 5: { // GrepArgs {1 pattern, 2 path, 3 glob, 4 output_mode, 5 -B, 6 -A, 7 -C, 8 -i, 9 type, 10 head_limit, 11 multiline}
      // No pattern + glob is Cursor's glob (file search) tool riding the grep op.
      const mode = str(4);
      if (str(1) || str(3) || str(9)) {
        call = {
          op: 'grep', pattern: str(1), path: str(2), glob: str(3),
          mode: str(1) && (mode === 'content' || mode === 'count') ? mode : 'files_with_matches',
          before: num(5), after: num(6), context: num(7), caseInsensitive: bool(8),
          type: str(9), headLimit: num(10), multiline: bool(11),
        };
      }
      break;
    }
    case 8: // LsArgs {1 path}
      call = { op: 'ls', path: str(1) || '.' };
      break;
    case 20: // FetchArgs {1 url}
      if (str(1)) call = { op: 'fetch', url: str(1)! };
      break;
  }
  return call ? { opField, call } : null;
}

/** Debug summary of a message's top-level fields: `1:"text" 4:7 9:<12b>`. */
function summarizeFields(msg: Uint8Array | undefined): string {
  if (!msg) return '-';
  try {
    return decodeFields(msg).map((f) => {
      if (typeof f.value === 'number') return `${f.field}:${f.value}`;
      const bytes = f.value as Uint8Array;
      const text = new TextDecoder('utf-8', { fatal: true });
      try { return `${f.field}:${JSON.stringify(text.decode(bytes).slice(0, 80))}`; } catch { return `${f.field}:<${bytes.length}b>`; }
    }).join(' ') || '(empty)';
  } catch { return '<undecodable>'; }
}

/**
 * Plan a native exec op onto the agent's declared tools. Returns the pending
 * call (emitted downstream like an MCP call) or null when nothing can run it.
 */
export function captureExecNativeCall(execMsg: Uint8Array, tools: CommonToolDef[] | undefined): CapturedMcpCall | null {
  const decoded = execNativeCall(execMsg);
  if (!decoded) return null;
  const plan = planNativeCall(decoded.call, tools);
  if (!plan) return null;
  const msgId = fieldVarint(execMsg, 1);
  const execId = fieldString(execMsg, 15);
  const callId = `asxn_${(execId || String(msgId ?? '') || randomUUID()).replace(/[^A-Za-z0-9_-]/g, '_')}`;
  let args: Record<string, unknown> = {};
  try { args = JSON.parse(plan.arguments); } catch { /* planner always emits JSON */ }
  const mcpArgs = concat(encStr(1, plan.tool), encodeValueMap(args, 2), encStr(3, callId), encStr(5, plan.tool));
  return {
    callId,
    toolCallBytes: encMsg(15, encMsg(1, mcpArgs)), // ToolCall{15: mcp_tool_call{1: args}}
    msgId,
    execId,
    native: { opField: decoded.opField, plan },
  };
}

/** AgentClientMessage{2: ExecClientMessage{1 id, 15 exec_id, <field>: result}}. */
function execReplyFrame(msgId: number | undefined, execId: string | undefined, field: number, result: Uint8Array): Uint8Array {
  return frameMessage(encMsg(2, concat(
    ...(msgId !== undefined ? [encVar(1, msgId)] : []),
    ...(execId ? [encStr(15, execId)] : []),
    encMsg(field, result),
  )), false);
}

/** AgentClientMessage{5: ExecClientControlMessage{1: stream_close{1 id}}} — sent after every exec reply. */
export function buildExecStreamClose(msgId: number | undefined): Uint8Array {
  return frameMessage(encMsg(5, encMsg(1, msgId ? encVar(1, msgId) : new Uint8Array(0))), false);
}

const utf8Len = (s: string) => new TextEncoder().encode(s).length;
const lineCount = (s: string) => (s ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0);

/** Typed result payload (the op's Result oneof) for a canonical outcome. */
function nativeResultPayload(call: NativeCall, o: NativeOutcome, cwd: string): Uint8Array {
  const fail = o.output.trim() || 'tool failed';
  switch (call.op) {
    case 'shell': {
      // ShellResult {1 success | 2 failure}: {1 command, 2 working_directory, 3 exit_code, 5 stdout, 6 stderr}
      const code = Math.max(0, o.exitCode ?? (o.ok ? 0 : 1));
      const body = concat(encStr(1, call.command), encStr(2, cwd), encVar(3, code), encStr(5, o.output), encStr(6, ''));
      return encMsg(code === 0 ? 1 : 2, body);
    }
    case 'read': {
      if (!o.ok) {
        return isNotFound(fail)
          ? encMsg(4, encStr(1, call.path)) // file_not_found{1 path}
          : encMsg(2, concat(encStr(1, call.path), encStr(2, fail))); // error{1 path, 2 error}
      }
      // ReadSuccess {1 path, 2 content, 3 total_lines, 4 file_size, 8 range_applied}
      return encMsg(1, concat(
        encStr(1, call.path), encStr(2, o.output), encVar(3, lineCount(o.output)), encVar(4, utf8Len(o.output)),
        encBool(8, !!(call.offset || call.limit)),
      ));
    }
    case 'write':
      // WriteSuccess {1 path, 2 lines_created, 3 file_size} | error{1 path, 2 error}
      return o.ok
        ? encMsg(1, concat(encStr(1, call.path), encVar(2, lineCount(call.content)), encVar(3, utf8Len(call.content))))
        : encMsg(5, concat(encStr(1, call.path), encStr(2, fail)));
    case 'delete':
      if (o.ok) return encMsg(1, concat(encStr(1, call.path), encStr(2, call.path))); // success{1 path, 2 deleted_file}
      return o.exitCode === DELETE_NOT_FOUND_EXIT || isNotFound(fail)
        ? encMsg(2, encStr(1, call.path)) // file_not_found{1 path}
        : encMsg(7, concat(encStr(1, call.path), encStr(2, fail))); // error{1 path, 2 error}
    case 'grep': {
      // rg exits 1 for "no matches" — an empty success, not an error.
      if (!o.ok && !(o.exitCode === 1 && !o.output.trim())) return encMsg(2, encStr(1, fail)); // error{1 error}
      const mode = call.mode || 'files_with_matches';
      const hits = parseRgOutput(mode, o.ok ? o.output : '');
      let union: Uint8Array;
      if (mode === 'content') {
        const byFile = new Map<string, Uint8Array[]>();
        for (const m of hits.matches) {
          const arr = byFile.get(m.file) || [];
          arr.push(encMsg(2, concat(encVar(1, m.line), encStr(2, m.content)))); // GrepContentMatch{1 line_number, 2 content}
          byFile.set(m.file, arr);
        }
        const files = [...byFile].map(([file, ms]) => encMsg(1, concat(encStr(1, file), ...ms))); // GrepFileMatch
        union = encMsg(3, concat(...files, encVar(2, hits.matches.length), encVar(3, hits.matches.length)));
      } else if (mode === 'count') {
        const total = hits.counts.reduce((n, c) => n + c.count, 0);
        const counts = hits.counts.map((c) => encMsg(1, concat(encStr(1, c.file), encVar(2, c.count)))); // GrepFileCount
        union = encMsg(1, concat(...counts, encVar(2, hits.counts.length), encVar(3, total)));
      } else {
        union = encMsg(2, concat(...hits.files.map((f) => encStr(1, f)), encVar(2, hits.files.length)));
      }
      const root = call.path || '.';
      // GrepSuccess {1 pattern, 2 path, 3 output_mode, 4 workspace_results: map<string, GrepUnionResult>}
      return encMsg(1, concat(
        encStr(1, call.pattern || ''), encStr(2, root), encStr(3, mode),
        encMsg(4, concat(encStr(1, root), encMsg(2, union))),
      ));
    }
    case 'ls': {
      if (!o.ok) return encMsg(2, concat(encStr(1, call.path), encStr(2, fail))); // error{1 path, 2 error}
      const ls = parseLsOutput(o.output);
      const abs = ls.absPath || call.path;
      // LsDirectoryTreeNode {1 abs_path, 2 children_dirs[], 3 children_files[] {1 name}, 4 children_were_processed, 6 num_files}
      const node = concat(
        encStr(1, abs),
        ...ls.dirs.map((d) => encMsg(2, concat(encStr(1, `${abs.replace(/\/$/, '')}/${d}`), encBool(4, false)))),
        ...ls.files.map((f) => encMsg(3, encStr(1, f))),
        encBool(4, true),
        encVar(6, ls.files.length),
      );
      return encMsg(1, encMsg(1, node)); // success{1 directory_tree_root}
    }
    case 'fetch':
      // FetchSuccess {1 url, 2 content, 3 status_code} | error{1 url, 2 error}
      return o.ok
        ? encMsg(1, concat(encStr(1, call.url), encStr(2, o.output), encVar(3, 200)))
        : encMsg(2, concat(encStr(1, call.url), encStr(2, fail)));
  }
}

/**
 * The agent's result for a captured native op -> the op's typed exec reply
 * frames. shell_stream answers with start/stdout/exit events instead of one
 * result message.
 */
export function buildNativeResultFrames(call: CapturedMcpCall, text: string, isError: boolean): Uint8Array[] {
  const native = call.native!;
  const outcome = decodeNativeResult(native.plan, text, isError);
  const cwd = native.plan.call.op === 'shell' ? native.plan.call.cwd || '' : '';
  const frames: Uint8Array[] = [];
  if (native.opField === 14) {
    // ShellStream {1 stdout{1 data}, 3 exit{1 code, 2 cwd}, 4 start{}}
    const code = Math.max(0, outcome.exitCode ?? (outcome.ok ? 0 : 1));
    frames.push(execReplyFrame(call.msgId, call.execId, 14, encMsg(4, new Uint8Array(0))));
    if (outcome.output) frames.push(execReplyFrame(call.msgId, call.execId, 14, encMsg(1, encStr(1, outcome.output))));
    frames.push(execReplyFrame(call.msgId, call.execId, 14, encMsg(3, concat(encVar(1, code), encStr(2, cwd)))));
  } else {
    frames.push(execReplyFrame(call.msgId, call.execId, native.opField, nativeResultPayload(native.plan.call, outcome, cwd)));
  }
  frames.push(buildExecStreamClose(call.msgId));
  return frames;
}

/**
 * mcp_state asks which MCP servers/tools the client has: answer with one
 * server carrying the declared tools, so the model stops probing and calls them.
 * McpStateExecResult{1 success: McpStateSuccess{1 servers[]: McpStateServer{1 server_name, 2 server_identifier, 5 tools[]}}}
 */
export function buildMcpStateFrames(execMsg: Uint8Array, tools: CursorToolDef[]): Uint8Array[] {
  const server = concat(encStr(1, 'asx'), encStr(2, 'asx'), ...tools.map((t) => encMsg(5, encodeMcpToolDef(t))));
  const msgId = fieldVarint(execMsg, 1);
  return [
    execReplyFrame(msgId, fieldString(execMsg, 15), 36, encMsg(1, encMsg(1, server))),
    buildExecStreamClose(msgId),
  ];
}

/** AgentClientMessage{4: conversation_action{1: user_message_action{1: user_message}}} — the CLI's mid-run user-message channel. */
export function buildConversationActionFrame(text: string, hasTools: boolean): Uint8Array {
  const action = encMsg(1, encMsg(1, encodeUserMessage(text, hasTools))); // ConversationAction{1: user_message_action{1: user_message}}
  return frameMessage(encMsg(4, action), false);
}

/** AgentClientMessage{7: client_heartbeat{}} — the CLI sends one every 5s while a run is open. */
export function buildHeartbeatFrame(): Uint8Array {
  return frameMessage(encMsg(7, new Uint8Array(0)), false);
}

/**
 * Replicate the CLI's send-time ConversationStateStructure scrub: drop
 * token_details.prompt_context_usage_tree (5→4) and recurse into
 * subagent_states map values' conversation_state (16→2→1). Raw field
 * pass-through keeps uint64 varints intact.
 */
export function stripConversationStateForSend(state: Uint8Array): Uint8Array {
  if (!state.length) return state;
  let fields: ReturnType<typeof walkFieldsRaw>;
  try {
    fields = walkFieldsRaw(state);
  } catch {
    return state;
  }
  const out: Uint8Array[] = [];
  for (const f of fields) {
    if (f.field === 5 && f.wire === 2) {
      // token_details minus prompt_context_usage_tree (inner field 4)
      const inner = concat(...walkFieldsRaw(f.value).filter((x) => !(x.field === 4 && x.wire === 2)).map((x) => x.raw));
      out.push(encMsg(5, inner));
    } else if (f.field === 16 && f.wire === 2) {
      // subagent_states map entry {1: key, 2: SubagentPersistedState{1: conversation_state}}
      const entry = walkFieldsRaw(f.value).map((e) => {
        if (e.field !== 2 || e.wire !== 2) return e.raw;
        const sub = walkFieldsRaw(e.value).map((x) =>
          x.field === 1 && x.wire === 2 ? encMsg(1, stripConversationStateForSend(x.value)) : x.raw);
        return encMsg(2, concat(...sub));
      });
      out.push(encMsg(16, concat(...entry)));
    } else {
      out.push(f.raw);
    }
  }
  return concat(...out);
}

// --- bounded KV blob store ----------------------------------------------------
// The server's kv_server_message exchange lets it push blobs (set_blob) it
// fetches back later (get_blob) — turn history lives there. An unbounded Map
// would grow for the life of a conversation; this caps total bytes and entry
// count, evicting least-recently-used entries (Map order = insertion order;
// a get re-inserts the key to mark it hot). Evicted blobs simply answer a
// miss — the same as a blob the server never set.

export const CURSOR_BLOB_MAX_BYTES = 8 * 1024 * 1024;
export const CURSOR_BLOB_MAX_COUNT = 256;

/**
 * Drop-in Map replacement for a conversation's KV blob store. `set` enforces
 * the caps (oldest-first eviction; a single oversized blob is not stored) and
 * `get` refreshes recency. Safe anywhere a `Map<string, Uint8Array>` is used.
 */
export class CursorBlobStore extends Map<string, Uint8Array> {
  private bytes = 0;

  constructor(
    private readonly maxBytes: number = CURSOR_BLOB_MAX_BYTES,
    private readonly maxCount: number = CURSOR_BLOB_MAX_COUNT,
  ) {
    super();
  }

  /** Total payload bytes currently held. */
  get totalBytes(): number {
    return this.bytes;
  }

  override get(key: string): Uint8Array | undefined {
    const v = super.get(key);
    if (v !== undefined) {
      // LRU touch: move to the newest end of the iteration order.
      super.delete(key);
      super.set(key, v);
    }
    return v;
  }

  override set(key: string, value: Uint8Array): this {
    const old = super.get(key);
    if (old !== undefined) this.bytes -= old.length;
    super.delete(key);
    // A blob that alone exceeds the byte cap is never stored — a later get
    // answers a miss, same as a blob the server never set. Checking first
    // avoids evicting healthy entries for a blob that cannot fit anyway.
    if (value.length > this.maxBytes) return this;
    super.set(key, value);
    this.bytes += value.length;
    while (this.size > this.maxCount || this.bytes > this.maxBytes) {
      const oldest = super.keys().next().value;
      if (oldest === undefined) break;
      const evicted = super.get(oldest);
      super.delete(oldest);
      this.bytes -= evicted?.length ?? 0;
    }
    return this;
  }

  override delete(key: string): boolean {
    const v = super.get(key);
    const ok = super.delete(key);
    if (ok) this.bytes -= v?.length ?? 0;
    return ok;
  }

  override clear(): void {
    super.clear();
    this.bytes = 0;
  }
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
 * A live AgentService/Run bidi stream, modelled on the real CLI:
 * the stream outlives a single downstream response — MCP tool calls pause the
 * response (the run stays open), the agent's tool results come back as
 * exec_client_message replies written onto the same stream, and the run then
 * continues streaming into the next response. conversation_checkpoint_update
 * frames update the conversation state verbatim, and the KV blob store is
 * shared across all runs of a conversation so get_blob for turn blobs hits.
 *
 * Downstream contract: `attach()` returns a Response whose body ends when the
 * turn ends OR when the run starts waiting on tool results (pending calls).
 */
export class CursorRun {
  private stream: http2.ClientHttp2Stream;
  private reader: ReadableStreamDefaultController<Uint8Array> | null = null;
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  /** MCP calls emitted downstream and still awaiting their result. */
  readonly pendingCalls = new Map<string, CapturedMcpCall>();
  /** Native exec ops declined so far this run — caps the retry loop. */
  private declinedOps = 0;
  /** Every call id already shown downstream — filters transcript echoes. */
  private emittedCalls = new Set<string>();
  /** True once the h2 stream has ended (turn_ended / error / abort). */
  closed = false;
  private buf: Uint8Array = new Uint8Array(0);
  private lastActivity = Date.now();
  private readonly startedAt = Date.now();
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private readonly status: number;
  private readonly resHeaders: Headers;
  private readonly opts: BidiTurnOpts;
  private readonly blobs: Map<string, Uint8Array>;
  private readonly onCheckpoint?: (state: Uint8Array) => void;
  private readonly log: (msg: string) => void;
  private readonly stallMs: number;
  private readonly maxMs: number;
  private readonly waitMs: number;

  private constructor(
    stream: http2.ClientHttp2Stream,
    resHeaders: Record<string, string | string[]>,
    deps: { blobs: Map<string, Uint8Array>; onCheckpoint?: (state: Uint8Array) => void },
    opts: BidiTurnOpts,
  ) {
    this.stream = stream;
    this.blobs = deps.blobs;
    this.onCheckpoint = deps.onCheckpoint;
    this.opts = opts;
    this.log = opts.onLog || (() => {});
    this.stallMs = opts.stallTimeoutMs ?? bidiStallMs();
    this.maxMs = opts.maxTurnMs ?? bidiMaxMs();
    this.waitMs = toolWaitMs();
    const statusRaw = (resHeaders as any)[':status'];
    this.status = typeof statusRaw === 'number' ? statusRaw : Number.parseInt(String(statusRaw), 10) || 200;
    this.resHeaders = new Headers();
    for (const [k, v] of Object.entries(resHeaders)) {
      if (k.startsWith(':')) continue;
      if (Array.isArray(v)) for (const one of v) this.resHeaders.append(k, String(one));
      else if (v !== undefined) this.resHeaders.set(k, String(v));
    }
    stream.on('data', (chunk: Buffer) => this.onData(chunk));
    stream.on('end', () => this.close());
    stream.on('error', (e) => {
      if (!this.closed) this.emit(synthErrorFrame('transport', e?.message || 'h2 stream error'));
      this.close();
    });
    // The CLI heartbeats every 5s for the life of the run; the same tick drives
    // stall/max/watchdog checks.
    this.watchdog = setInterval(() => this.tick(), 5_000);
    this.watchdog.unref?.();
  }

  /** Open the h2 stream, write the run frame, wait for response headers. */
  static async start(
    req: { url: string; headers: Record<string, string>; body: Uint8Array },
    deps: { blobs: Map<string, Uint8Array>; onCheckpoint?: (state: Uint8Array) => void },
    opts: BidiTurnOpts = {},
  ): Promise<{ run: CursorRun; res: Response }> {
    const u = new URL(req.url);
    const session = acquireH2Session(u.origin);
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
        reject(err);
      }, ttfbMs);
      stream.on('response', (headers) => {
        clearTimeout(timer);
        resolve(headers as Record<string, string | string[]>);
      });
      stream.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    const run = new CursorRun(stream, resHeaders, deps, opts);
    stream.write(req.body);
    return { run, res: run.attach() };
  }

  /** Heartbeat + timeout checks (one 5s tick for the whole run, like the CLI). */
  private tick() {
    if (this.closed) return;
    try { this.stream.write(buildHeartbeatFrame()); } catch { /* stream gone */ }
    const idle = Date.now() - this.lastActivity;
    if (this.pendingCalls.size > 0) {
      if (idle > this.waitMs) {
        this.log(`[cursor-bidi] tool wait exceeded ${this.waitMs}ms, abandoning run`);
        this.close();
      }
      return;
    }
    if (idle > this.stallMs) {
      this.log(`[cursor-bidi] stall: no frames for ${this.stallMs}ms, ending turn`);
      this.emit(synthErrorFrame('timeout', 'cursor turn stalled: no response from upstream'));
      this.emit(synthTurnEnded());
      this.close();
      return;
    }
    if (Date.now() - this.startedAt > this.maxMs) {
      this.log(`[cursor-bidi] max turn time ${this.maxMs}ms reached, ending turn`);
      this.emit(synthTurnEnded());
      this.close();
    }
  }

  /** True while the run waits on MCP tool results (downstream response ended). */
  get awaitingToolResults(): boolean {
    return !this.closed && this.pendingCalls.size > 0;
  }

  /**
   * Write client messages onto the live stream (mcp_result replies,
   * conversation_action). `resolved` lists call ids the frames answer.
   */
  deliver(frames: Uint8Array[], resolved: string[] = []) {
    if (this.closed) return;
    for (const f of frames) {
      try { this.stream.write(f); } catch { /* stream gone */ }
    }
    for (const id of resolved) this.pendingCalls.delete(id);
  }

  /** New downstream reader for this run's update stream. */
  attach(): Response {
    const self = this;
    const webBody = new ReadableStream<Uint8Array>({
      start(controller) {
        self.reader = controller;
        self.queuedBytes = 0;
        for (const p of self.queue.splice(0)) {
          try { controller.enqueue(p); } catch { /* closed */ }
        }
        // Frames arrived while detached that leave the run waiting on tool
        // results end this response immediately after the flush.
        if (self.closed || self.pendingCalls.size > 0) self.closeReader();
      },
      cancel() {
        self.reader = null;
        // Downstream aborted mid-run with no tools in flight: cancel the run
        // (same as the CLI's stream abort). Pending tool calls keep it alive —
        // their results arrive with the next request.
        if (!self.closed && self.pendingCalls.size === 0) self.close();
      },
    });
    return new Response(webBody, { status: this.status, headers: this.resHeaders });
  }

  /** Decline reason the model reads back: steer it to the tools that do run. */
  private declineMessage(opName: string): string {
    const names = (this.opts.tools || []).map((t) => t.name).slice(0, 12);
    const hint = names.length ? ` Use one of the declared tools instead: ${names.join(', ')}.` : '';
    return `tool '${opName}' is not available in this environment.${hint}`;
  }

  private emit(bytes: Uint8Array) {
    if (this.closed) return;
    if (this.reader) {
      try { this.reader.enqueue(bytes); return; } catch { this.reader = null; }
    }
    this.queue.push(bytes);
    this.queuedBytes += bytes.length;
    // Nobody is reading (client gone) and the run keeps producing — drop it
    // instead of buffering upstream output forever.
    if (this.queuedBytes > 8 * 1024 * 1024) {
      this.log('[cursor-bidi] detached queue exceeded 8MB, closing run');
      this.close();
    }
  }

  private closeReader() {
    const r = this.reader;
    this.reader = null;
    if (r) {
      try { r.close(); } catch { /* noop */ }
    }
  }

  /** End the run: close the reader and the h2 stream (pooled session stays). */
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.watchdog) clearInterval(this.watchdog);
    try { this.stream.close(); } catch { /* noop */ }
    this.closeReader();
  }

  /** Drop interaction updates that re-deliver an MCP call already emitted (the server sends each call twice: update + exec). */
  private filterEmittedUpdates(payload: Uint8Array): Uint8Array | null {
    if (this.emittedCalls.size === 0) return payload;
    let fields: ReturnType<typeof walkFieldsRaw>;
    try {
      fields = walkFieldsRaw(payload);
    } catch {
      return payload;
    }
    const parts: Uint8Array[] = [];
    for (const f of fields) {
      if (f.field === 1 && f.wire === 2) {
        const isEcho = [2, 7].some((n) =>
          fieldBytes(f.value, n).some((b) => {
            const cid = (fieldString(b, 1) || '').split('\n')[0];
            return cid !== '' && this.emittedCalls.has(cid);
          }),
        );
        if (isEcho) continue;
      }
      parts.push(f.raw);
    }
    return parts.length ? concat(...parts) : null;
  }

  private handlePayload(payload: Uint8Array): boolean {
    // conversation_checkpoint_update: replace the conversation state verbatim
    // (the CLI stores it as its latest checkpoint and echoes it next run).
    let checkpoints: Uint8Array[] = [];
    try {
      checkpoints = fieldBytes(payload, 3);
    } catch { /* noop */ }
    if (checkpoints.length > 0) {
      for (const cp of checkpoints) this.onCheckpoint?.(cp);
      return true;
    }
    // KV blob sync: answer inline from the conversation-persistent store.
    let kvMsgs: Uint8Array[] = [];
    try {
      kvMsgs = fieldBytes(payload, 4); // kv_server_message
    } catch { /* noop */ }
    if (kvMsgs.length > 0) {
      for (const kv of kvMsgs) {
        for (const reply of buildKvReplies(kv, this.blobs)) {
          try { this.stream.write(reply); } catch { /* stream gone */ }
        }
      }
      return true;
    }
    let execMsgs: Uint8Array[] = [];
    try {
      execMsgs = fieldBytes(payload, 2); // exec_server_message
    } catch { /* fall through: forward */ }
    if (execMsgs.length === 0) return false; // not an exec message: forward as-is
    for (const exec of execMsgs) {
      // 1. request-context handshake (required to start the run).
      const reply = buildRequestContextReply(exec, this.opts.rejectContext);
      if (reply) {
        this.log('[cursor-bidi] answering request_context handshake');
        try {
          this.stream.write(reply);
          this.stream.write(buildStreamCloseControl()); // CLI sends this right after
        } catch { /* stream gone */ }
        continue;
      }
      // 2. MCP tool call for client-side execution: emit it into the update
      // stream and keep the run open — the result returns as an exec reply.
      const call = captureExecMcpCall(exec);
      if (call) {
        // The downstream-visible id is the first \n-joined segment (the parser
        // splits server-joined ids); key pending calls by what agents echo back.
        const key = call.callId.split('\n')[0] || call.callId;
        this.log(`[cursor-bidi] captured MCP tool call ${key}, awaiting result`);
        this.pendingCalls.set(key, call);
        this.emittedCalls.add(key);
        this.emit(synthPartialToolCall(call));
        continue;
      }
      // 3. Subagent spawn (Task): the real client hosts a nested conversation
      // locally. The proxy can't — reply SubagentError so the run continues and
      // the model falls back to answering inline.
      if (fieldBytes(exec, 28).length > 0) {
        this.log('[cursor-bidi] subagent exec op — replying SubagentError, run continues');
        try { this.stream.write(buildSubagentErrorFrame(exec, 'subagents are not available through this proxy')); } catch { /* stream gone */ }
        continue;
      }
      // 4. Native exec op with a canonical form (shell, read_file, grep, ...):
      // run it through the agent's own declared tool. Downstream it looks like
      // any MCP call; the result returns as the op's typed exec reply.
      const native = captureExecNativeCall(exec, this.opts.tools);
      if (native) {
        this.log(`[cursor-bidi] native exec op ${EXEC_OP_NAME[native.native!.opField]} -> agent tool ${native.native!.plan.tool}`);
        this.pendingCalls.set(native.callId, native);
        this.emittedCalls.add(native.callId);
        this.emit(synthPartialToolCall(native));
        continue;
      }
      // 5. mcp_state probe: report the declared tools as one MCP server.
      const mcpTools = crossWireTools(this.opts.tools);
      if (fieldBytes(exec, 36).length > 0 && mcpTools) {
        this.log('[cursor-bidi] answering mcp_state with declared tools');
        for (const f of buildMcpStateFrames(exec, mcpTools)) {
          try { this.stream.write(f); } catch { /* stream gone */ }
        }
        continue;
      }
      // 6. Native exec op the agent has no tool for: decline it with the op's
      // typed rejected/error result on the same stream — the CLI's own "client
      // refused" signal — so the run continues and the model falls back to a
      // declared MCP tool or a text answer.
      const opField = execOpField(exec);
      const opName = opField !== null ? (EXEC_OP_NAME[opField] || `field ${opField}`) : 'unknown';
      this.declinedOps++;
      this.log(`[cursor-bidi] declining native exec op ${opName} (field ${opField ?? '?'}) args=${opField !== null ? summarizeFields(fieldBytes(exec, opField)[0]) : '-'}`);
      const decline = opField !== null ? buildExecDeclineFrame(exec, this.declineMessage(opName)) : null;
      if (decline) {
        try { this.stream.write(decline); } catch { /* stream gone */ }
        // A model that keeps calling unavailable native tools would loop
        // forever — after a few declines, end the turn instead.
        if (this.declinedOps < 6) continue;
      }
      this.log(`[cursor-bidi] unhandled exec message (${opName}), ending turn`);
      this.emit(synthTextFrame(`\n[cursor] model requested an exec operation (${opName}) the proxy cannot run; ending turn.\n`));
      this.emit(synthTurnEnded());
      this.close();
      return true;
    }
    return true; // consumed
  }

  private onData(chunk: Buffer) {
    if (this.closed) return;
    this.lastActivity = Date.now();
    this.buf = concat(this.buf, new Uint8Array(chunk));
    const { frames, errors, rest } = splitFrames(this.buf);
    this.buf = rest;
    for (const f of frames) {
      const consumed = this.handlePayload(f.payload);
      if (!consumed) {
        const filtered = this.filterEmittedUpdates(f.payload);
        if (filtered) this.emit(frameMessage(filtered, false));
      }
      // Detect turn_ended to close promptly (parser also sees it).
      try {
        for (const u of fieldBytes(f.payload, 1)) {
          if (fieldBytes(u, 14).length > 0) { this.close(); break; }
        }
      } catch { /* noop */ }
      if (this.closed) break;
    }
    for (const e of errors) {
      if (e.code === 'unknown' && !e.message) continue; // benign end-of-stream marker
      this.emit(synthErrorFrame(e.code, e.message));
      this.close();
      break;
    }
    // Once tool calls are in flight the downstream response is done — the run
    // stays open and the results arrive on the next request.
    if (this.pendingCalls.size > 0) this.closeReader();
    if (!this.closed && Date.now() - this.startedAt > this.maxMs) this.close();
  }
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

// Pooled HTTP/2 sessions per origin. A fresh `http2.connect` per turn pays a
// full TCP+TLS+h2 handshake; h2 already multiplexes concurrent streams on one
// session, so sessions are reused across turns and only evicted when they die
// or sit idle past the timeout (graceful close frees the socket).
const h2Sessions = new Map<string, http2.ClientHttp2Session>();
const H2_IDLE_CLOSE_MS = 120_000;

export function acquireH2Session(origin: string): http2.ClientHttp2Session {
  const cached = h2Sessions.get(origin);
  if (cached && !cached.destroyed && !cached.closed) return cached;
  const session = http2.connect(origin);
  const drop = () => { if (h2Sessions.get(origin) === session) h2Sessions.delete(origin); };
  session.once('error', drop);
  session.once('goaway', drop);
  session.once('close', drop);
  session.setTimeout(H2_IDLE_CLOSE_MS, () => { try { session.close(); } catch { /* already gone */ } });
  h2Sessions.set(origin, session);
  return session;
}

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
  const session = acquireH2Session(u.origin);
  const failStream = (e: unknown) => {
    // Kill only this stream — the pooled session may still serve other turns;
    // a dead session evicts itself via its own 'error'/'close' handlers.
    try { stream.destroy(e as Error); } catch { /* already gone */ }
  };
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
      failStream(err);
      reject(err);
    }, ttfbMs);
    stream.on('response', (headers) => {
      clearTimeout(timer);
      resolve(headers as Record<string, string | string[]>);
    });
    stream.on('error', (e) => {
      clearTimeout(timer);
      failStream(e);
      reject(e);
    });
  }).catch((e) => {
    failStream(e);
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
  const webBody = new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on('data', (chunk: Buffer) => {
        try { controller.enqueue(new Uint8Array(chunk)); } catch { /* closed */ }
      });
      stream.on('end', () => {
        try { controller.close(); } catch { /* noop */ }
      });
      stream.on('error', (e) => {
        try { controller.error(e); } catch { /* noop */ }
      });
    },
    cancel() {
      try { stream.destroy(); } catch { /* noop */ }
      // The h2 session is pooled — leave it open for the next turn.
    },
  });
  stream.end(bodyBytes);
  return new Response(status === 204 || status === 304 ? null : webBody, { status, headers: outHeaders });
}
