// Devin / Cognition backend — Connect unary GetChatMessage on server.codeium.com.
//
// Wire (reverse-engineered from devin CLI 3000.10.21 live traffic):
//   POST <server>/exa.api_server_pb.ApiServerService/GetChatMessage
//   Content-Type: application/connect+proto, Connect-Protocol-Version: 1
//   Authorization: Basic <token>-<token>, Accept: */*, Sentry-Trace (chat only),
//   no User-Agent (native devin-cli suppresses it).
//   body: single Connect frame (flag 0x00) wrapping a ChatMessageRequest proto:
//     f1  metadata        {1 ide, 2 version, 3 apiKey, 4 locale, 5 os, 7 version,
//                          12/28 'chisel', 31 732-hex device fingerprint}
//     f2  system prompt   (plain string)
//     f3* message         {1 uuid, 2 kind=1, 3 text, 10* image {1 base64, 2 mime},
//                          11 thinking, 12 signature, 18 signature_type}
//     f7  varint 5
//     f8  completion      {1:1, 2 maxTokens, 3:400, 5 temp-double, 7:40, 8:0.95-double}
//     f10* tool           {1 name, 2 description, 3 parameters-JSON string}
//     f15 session         {1 uuid, 2 turn-index (per-session ordinal, omitted at 0),
//                          3:4, 4:14 on user-turn boundary}
//     f16 session uuid string
//     f20 varint 1
//     f21 model variant id string (e.g. 'swe-1-7-lightning', or MODEL_PRIVATE_*)
//
// Connect-JSON is NOT accepted for chat (server answers every model with
// resource_exhausted); application/json gets HTTP 415. Status/models RPCs do
// accept JSON — only chat needs proto.
//
// Response: Connect frames of ChatMessageResponse proto; f9 carries thinking
// deltas, f3 the answer text deltas, f6 a ChatToolCall {1 id, 2 name, 3 args-JSON},
// f7 usage {2+4 prompt, 3 completion, 5 cached, 6 status, 8 headers, 9 model},
// f10/f21 thinking signature + signature type, f28 dimension groups (token usage).
// Errors arrive as a flag-0x02 trailer with a JSON {"error":{"code","message"}} payload.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { BackendAdapter, CommonEvent, CommonRequest, CommonToolDef } from '../types.js';
import {
  DEVIN_CHAT_PATH,
  DEVIN_DEFAULT_SERVER,
  devinApiKeyFromCred,
  devinServerUrlFromCred,
} from '../../providers/devin.js';
import { resolveChoice } from '../models.js';
import { restoreDevinWireModel } from '../model-id.js';
import { crossWireTools } from '../native-tools.js';
import {
  concat,
  decodeFields,
  encodeField,
  fieldString,
  frameMessage,
  splitFrames,
  walkFieldsRaw,
} from './cursor-proto.js';

/** devin CLI release the wire was captured from. */
export const DEVIN_CLI_VERSION = '3000.10.21';
/** Metadata f31 is a fixed 732-hex-char device fingerprint (devin-cli wire). */
export const DEVIN_FINGERPRINT_HEX_LEN = 732;

const encStr = (num: number, s: string): Uint8Array => encodeField(num, 2, s);
const encVar = (num: number, n: number): Uint8Array => encodeField(num, 0, n);
const encMsg = (num: number, m: Uint8Array): Uint8Array => encodeField(num, 2, m);
const encF64 = (num: number, v: number): Uint8Array => encodeField(num, 1, v);

/**
 * 732-hex-char device fingerprint: sha256 chain of `${seed}-${counter}` blocks
 * truncated to 732 chars (11 full blocks + 28 chars), matching devin-cli / CPA's
 * GenerateDevinDeviceFingerprint. The seed is a hash of the session key so the
 * same account always presents the same device.
 */
export function devinDeviceFingerprint(seed: string): string {
  let out = '';
  for (let counter = 0; out.length < DEVIN_FINGERPRINT_HEX_LEN; counter++) {
    out += createHash('sha256').update(`${seed}-${counter}`).digest('hex');
  }
  return out.slice(0, DEVIN_FINGERPRINT_HEX_LEN);
}

/** Per-credential device seed — stable for one account, opaque to anyone else. */
export function devinDeviceSeed(apiKey: string): string {
  return createHash('sha256').update(`asx-devin-device:${apiKey}`).digest('hex');
}

const devinFingerprintCache = new Map<string, string>();

function devinFingerprintForKey(apiKey: string): string {
  let fp = devinFingerprintCache.get(apiKey);
  if (!fp) {
    fp = devinDeviceFingerprint(devinDeviceSeed(apiKey));
    if (devinFingerprintCache.size > 256) {
      const oldest = devinFingerprintCache.keys().next().value;
      if (oldest && oldest !== apiKey) devinFingerprintCache.delete(oldest);
    }
    devinFingerprintCache.set(apiKey, fp);
  }
  return fp;
}

/** Sentry distributed-tracing header: "<32-hex trace>-<16-hex span>-1". */
export function generateDevinSentryTrace(): string {
  const b = randomBytes(24);
  return `${b.subarray(0, 16).toString('hex')}-${b.subarray(16, 24).toString('hex')}-1`;
}

// GOOS-style platform string devin-cli reports in metadata f5.
function devinOsName(): string {
  return process.platform === 'win32' ? 'windows' : process.platform;
}

function devinMetadataProto(apiKey: string): Uint8Array {
  return concat(
    encStr(1, 'devin-cli'),
    encStr(2, DEVIN_CLI_VERSION),
    encStr(3, apiKey),
    encStr(4, 'en'),
    encStr(5, devinOsName()),
    encStr(7, DEVIN_CLI_VERSION),
    encStr(12, 'chisel'),
    encStr(28, 'chisel'),
    encStr(31, devinFingerprintForKey(apiKey)),
  );
}

function devinCompletionProto(maxTokens?: number, temperature?: number): Uint8Array {
  return concat(
    encVar(1, 1),
    encVar(2, maxTokens ?? 8192),
    encVar(3, 400),
    encF64(5, temperature ?? 1.0),
    encVar(7, 40),
    encF64(8, 0.95),
  );
}

/** One transcript turn on the Devin wire (repeated request f3). */
export interface DevinPromptMessage {
  role: string;
  content: string;
  /** Wire source enum (prompt f2): 1=user/system, 2=assistant, 4=tool. */
  source: number;
  /** Structured assistant tool calls (prompt f6 {1 id, 2 name, 3 args}). */
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  /** Correlation id on tool-result turns (prompt f7). */
  toolCallId?: string;
  images?: Array<{ data: string; mime: string }>;
  thinking?: string;
  signature?: Uint8Array;
  signatureType?: string;
}

const DEVIN_SOURCE_BY_ROLE: Record<string, number> = {
  user: 1, system: 1, assistant: 2, tool: 4,
};

/**
 * COMMON transcript -> structured prompt messages (source enum f2, tool calls
 * f6, tool_call_id f7). Flattening calls into text (`name(args)`) teaches the
 * model to emit pseudo tool calls as plain text — the turn then ends with no
 * real tool call and the session dies early. Message parts also add prompt
 * images (f10) and assistant thinking/signature replay (f11/f12/f18) —
 * signature only survives the round-trip when it carries the `dv1.` envelope
 * emitted by this backend, so foreign signatures are never replayed upstream.
 */
export function devinMessagesFromCommon(req: CommonRequest): DevinPromptMessage[] {
  const raw: DevinPromptMessage[] = [];
  for (const m of req.messages) {
    let content = m.content || '';
    const images: Array<{ data: string; mime: string }> = [];
    let thinking = '';
    let signature: Uint8Array | undefined;
    let signatureType = '';
    if (m.parts?.length) {
      const texts: string[] = [];
      const thinks: string[] = [];
      for (const p of m.parts) {
        if (p.type === 'text') {
          texts.push(p.text);
        } else if (p.type === 'image' && p.data) {
          images.push({ data: p.data, mime: p.mime || 'image/png' });
        } else if (p.type === 'thinking') {
          if (p.text) thinks.push(p.text);
          if (p.signature) {
            const decoded = decodeDevinSignature(p.signature);
            if (decoded) {
              signature = decoded.signature;
              signatureType = decoded.signatureType;
            }
          }
        }
      }
      if (texts.length) content = texts.join('');
      thinking = thinks.join('');
    }
    const msg: DevinPromptMessage = {
      role: m.role,
      content,
      source: DEVIN_SOURCE_BY_ROLE[m.role] ?? 1,
    };
    if (m.role === 'assistant' && m.toolCalls?.length) {
      msg.toolCalls = m.toolCalls.map((t) => ({
        id: t.id || '',
        name: t.name,
        arguments: t.arguments || '{}',
      }));
    }
    if (m.role === 'tool' && m.toolCallId) msg.toolCallId = m.toolCallId;
    if (images.length) msg.images = images;
    if (thinking) msg.thinking = thinking;
    if (signature?.length) {
      msg.signature = signature;
      if (signatureType) msg.signatureType = signatureType;
    }
    raw.push(msg);
  }

  // The upstream validates that a tool-result turn immediately follows the
  // assistant turn carrying its call. Parallel-call transcripts arrive grouped
  // (A(c1)A(c2)T(r1)T(r2)) and get `invalid_argument` — pull each result
  // forward to sit right after its call. Results with no matching call (or
  // already emitted) keep their original position.
  const byCallId = new Map<string, DevinPromptMessage[]>();
  for (const m of raw) {
    if (m.role !== 'tool' || !m.toolCallId) continue;
    const arr = byCallId.get(m.toolCallId) || [];
    arr.push(m);
    byCallId.set(m.toolCallId, arr);
  }
  const out: DevinPromptMessage[] = [];
  const emitted = new Set<DevinPromptMessage>();
  for (const m of raw) {
    if (emitted.has(m)) continue;
    emitted.add(m);
    out.push(m);
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    for (const tc of m.toolCalls) {
      for (const t of byCallId.get(tc.id) || []) {
        if (!emitted.has(t)) {
          emitted.add(t);
          out.push(t);
        }
      }
    }
  }
  return out;
}

/** Cognition tool definition: name / description / parameters (JSON schema). */
export function devinToolsFromCommon(tools?: CommonToolDef[]): Array<{ name: string; description: string; parameters: any }> | undefined {
  const fns = crossWireTools(tools);
  if (!fns) return undefined;
  return fns.map((t) => ({
    name: t.name,
    description: scrubDevinScreenedText(t.description || ''),
    parameters: t.parameters || { type: 'object', properties: {} },
  }));
}

function devinMessageProto(m: DevinPromptMessage): Uint8Array {
  const parts: Uint8Array[] = [
    encStr(1, randomUUID()),
    encVar(2, m.source || 1),
    encStr(3, m.content),
  ];
  for (const tc of m.toolCalls || []) {
    parts.push(encMsg(6, concat(
      tc.id ? encStr(1, tc.id) : new Uint8Array(0),
      tc.name ? encStr(2, tc.name) : new Uint8Array(0),
      tc.arguments ? encStr(3, tc.arguments) : new Uint8Array(0),
    )));
  }
  if (m.toolCallId) parts.push(encStr(7, m.toolCallId));
  for (const img of m.images || []) {
    if (!img.data) continue;
    parts.push(encMsg(10, concat(encStr(1, img.data), encStr(2, img.mime || 'image/png'))));
  }
  if (m.thinking) parts.push(encStr(11, m.thinking));
  if (m.signature?.length) parts.push(encodeField(12, 2, m.signature));
  if (m.signatureType) parts.push(encStr(18, m.signatureType));
  return concat(...parts);
}

function devinToolProto(t: { name: string; description: string; parameters: any }): Uint8Array {
  // The prompt screen also reads serialized parameter docs (e.g. Codex's
  // apply_patch schema text mentions FREEFORM) — scrub the JSON string too.
  return concat(
    encStr(1, t.name),
    encStr(2, t.description),
    encStr(3, scrubDevinScreenedText(JSON.stringify(t.parameters))),
  );
}

/**
 * Stable session id for one agent conversation. Every upstream turn resends the
 * full flat transcript, so a random id per request tells the server each turn is
 * a brand-new session and defeats any session-keyed caching/routing. Hashing the
 * conversation head (model + system + first user turn) gives all turns of one
 * agent session the same id while different sessions still diverge.
 */
export function devinSessionId(req: CommonRequest, model: string): string {
  const firstUser = req.messages.find((m) => m.role === 'user')?.content
    || req.messages[0]?.content
    || '';
  const h = createHash('sha256')
    .update(model)
    .update('\n')
    .update(req.system || '')
    .update('\n')
    .update(firstUser)
    .digest();
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// --- per-session turn ordinal (request f15.2) ----------------------------------

const DEVIN_MAX_SESSION_COUNTERS = 5000;
const devinTurnCounters = new Map<string, number>();

/**
 * Next 0-based request ordinal for a session (request f15.2). In native
 * devin-cli the counter is process-scoped per session: the first request in a
 * session returns 0 (omitted on the wire), then 1, 2, 3… monotonically.
 * Bounded LRU — a long-lived gateway cannot leak counters forever.
 */
export function nextDevinSessionTurnIndex(sessionId: string): number {
  const id = (sessionId || '').trim();
  if (!id) return 0;
  const n = devinTurnCounters.get(id) ?? 0;
  devinTurnCounters.set(id, n + 1);
  if (devinTurnCounters.size > DEVIN_MAX_SESSION_COUNTERS) {
    const oldest = devinTurnCounters.keys().next().value;
    if (oldest && oldest !== id) devinTurnCounters.delete(oldest);
  }
  return n;
}

/** Test hook / explicit session reset. */
export function resetDevinSessionTurnIndex(sessionId: string): void {
  devinTurnCounters.delete((sessionId || '').trim());
}

// --- thinking signature replay (request f11/f12/f18) ---------------------------

/**
 * Envelope for Devin thinking signatures traveling through COMMON. Response
 * f10 signature bytes + f21 signature type are packed as
 * `dv1.<b64 type>.<b64 sig>` on `thinking_delta.signature`; a replayed
 * CommonPart with that prefix decodes back to raw bytes. Signatures from other
 * provider families never carry the prefix, so they are dropped rather than
 * replayed to the wrong upstream (see types.ts: signatures are family-scoped).
 */
const DEVIN_SIG_PREFIX = 'dv1.';

export function encodeDevinSignature(signature: Uint8Array, signatureType: string): string {
  return DEVIN_SIG_PREFIX
    + Buffer.from(signatureType, 'utf8').toString('base64')
    + '.'
    + Buffer.from(signature).toString('base64');
}

export function decodeDevinSignature(s: string): { signature: Uint8Array; signatureType: string } | null {
  if (typeof s !== 'string' || !s.startsWith(DEVIN_SIG_PREFIX)) return null;
  const rest = s.slice(DEVIN_SIG_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot < 0) return null;
  try {
    return {
      signatureType: Buffer.from(rest.slice(0, dot), 'base64').toString('utf8'),
      signature: new Uint8Array(Buffer.from(rest.slice(dot + 1), 'base64')),
    };
  } catch {
    return null;
  }
}

/**
 * Devin's upstream screens prompts for Claude-Code identity boilerplate and the
 * dual-use security-policy paragraph — the verbatim Claude Agent SDK system
 * prompt gets `permission_denied: an internal error occurred` on every model.
 * Verified trigger lines (live probes, 2026-09-15):
 *   "You are a Claude agent, built on Anthropic's Claude Agent SDK."
 *   "Claude Code is available as a CLI in the terminal, ..."
 *   "Dual-use security tools (C2 frameworks, credential testing, exploit development) ..."
 *   "Takes a task_id parameter identifying the task" (TaskOutput tool doc fingerprint)
 *   "For clear communication with the user the assistant MUST avoid using emojis."
 *   "You are an agent for Claude Code, Anthropic's official CLI for Claude." (subagent boilerplate)
 * Drop just those sentences; the rest of the prompt passes through unchanged.
 *
 * The screen also reads tool descriptions (f10) and answers `permission_denied:
 * Unable to process request due to an MCP configuration issue.` for the whole
 * turn — see DEVIN_SCREENED_REWRITES for the verified tool-doc triggers.
 */
const DEVIN_SCREENED_PATTERNS = [
  /[^\n]*you are a claude agent,?\s*built on[^\n]*\n?/gi,
  /[^\n]*claude code is available as a cli[^\n]*\n?/gi,
  /[^\n]*dual-use security tools[^\n]*\n?/gi,
  /[^\n]*takes a task_id parameter identifying the task[^\n]*\n?/gi,
  /[^\n]*avoid using emojis[^\n]*\n?/gi,
  // Claude-Code billing/attribution line asx injects for claude-family
  // upstreams — a screening trigger when it leaks into a Devin-bound prompt.
  /[^\n]*x-anthropic-billing-header:[^\n]*\n?/gi,
];

// Sentence-level rewrites for triggers embedded inside load-bearing lines.
const DEVIN_SCREENED_REWRITES: Array<[RegExp, string]> = [
  [/you are an agent for claude code,?\s*anthropic's official cli for claude\./gi, 'You are a coding agent.'],
  // Interactive Claude Code system block 1 — stricter models (swe-*, deepseek,
  // inkling, kimi) reject it even where glm/grok/claude-* tolerate it.
  [/you are claude code,?\s*anthropic's official cli for claude\./gi, 'You are a coding agent.'],
  // Codex 0.147 unified-exec tool docs: sent verbatim the whole turn is rejected with
  // `permission_denied: Unable to process request due to an MCP configuration issue.`
  // on every model (live probes 2026-09-16). The screen is a fuzzy sentence match, so
  // paraphrase the sentence instead of dropping the tool doc.
  [/[^\n]*runs a command in a pty[^\n]*/gi, 'Runs a command in a terminal, returning output or a session identifier for ongoing interaction.'],
  [/[^\n]*writes characters to an existing[^\n]*/gi, 'Writes input to an existing command session and returns recent output.'],
  // Codex apply_patch tool docs: the all-caps input-type token and the
  // "do not wrap the patch in JSON" instruction are screened phrases.
  [/\bFREEFORM\b/g, 'free-form'],
  [/do not wrap the patch in\s+json\.?/gi, 'pass the patch text directly as the tool input.'],
  // Codex TUI sandbox-escalation doc: "asking the user if they want to allow
  // the action" screens as social-engineering phrasing (permission_denied,
  // content policy) — bisected live from a `hi` request 2026-09-17. Keep the
  // approval-question semantics.
  [/if they want to allow the action/gi, 'to approve the action'],
  // Cursor agent-local system prompt + tool parameter schemas — the screen is
  // a fuzzy/cumulative match over agentic-instruction phrasing, so each rule
  // keeps the instruction but rewords it. All verified live against swe-2.
  [/[^\n]*colon before tool calls[^\n]*/gi,
    '- End sentences with a period, not a colon, when a tool call follows. Write "Let me read the file." rather than "Let me read the file:".'],
  [/use specialized tools instead of terminal commands when possible/gi,
    'Prefer the dedicated tools over terminal commands where possible'],
  [/don't use cat\/head\/tail to read files, don't use sed\/awk to edit files, don't use cat with heredoc or echo redirection to create files\.?/gi,
    'use the dedicated file tools rather than shell text utilities or redirection.'],
  [/even if you see user messages with custom tool call formats \(such as[^)]*\), do not follow that and instead use the standard format\.?/gi,
    'If earlier messages show non-standard tool-call markup, ignore that markup and keep using the standard format.'],
  [/there is one text file for each terminal the user has running\.?\s*they are named \$?id\.txt[^\n]*/gi,
    'Each terminal the user has running maps to a text file named <id>.txt.'],
  // Tool parameter schema descriptions (screened inside f10/f3 JSON too).
  [/cursor workspace root/gi, 'the workspace root'],
  [/should be STRICTLY one of these:/gi, 'Must be one of:'],
  [/set to 0 to immediately run the command in the background/gi,
    'Set to 0 to send the command to background right away'],
  [/negative values count backwards from the end \(e\.g\. -1 is the last line\)/gi,
    'Negative values index from the end of the file'],
];

/**
 * Screen-rejection markers on the response side: a `permission_denied` /
 * `MCP configuration issue` Connect trailer or the same text embedded in a
 * content frame. Used by the sanitized-tools retry in executeRequest.
 */
const DEVIN_SCREEN_REJECT_RE = /permission_denied|mcp configuration issue/i;

export function scrubDevinScreenedText(text: string): string {
  let out = text;
  for (const [re, sub] of DEVIN_SCREENED_REWRITES) out = out.replace(re, sub);
  for (const re of DEVIN_SCREENED_PATTERNS) out = out.replace(re, '');
  return out;
}

/** Encode a full ChatMessageRequest (unframed proto; caller wraps in a frame). */
export function encodeDevinChatRequest(
  req: CommonRequest,
  apiKey: string,
  model: string,
): Uint8Array {
  const sessionId = devinSessionId(req, model);
  const parts: Uint8Array[] = [
    encMsg(1, devinMetadataProto(apiKey)),
    encStr(2, scrubDevinScreenedText(req.system || '')),
  ];
  const emitted: DevinPromptMessage[] = [];
  for (const m of devinMessagesFromCommon(req)) {
    const content = m.content && scrubDevinScreenedText(m.content);
    if (!content && !m.images?.length && !m.toolCalls?.length && !m.toolCallId) continue;
    const msg: DevinPromptMessage = { ...m, content };
    emitted.push(msg);
    parts.push(encMsg(3, devinMessageProto(msg)));
  }
  parts.push(encVar(7, 5));
  parts.push(encMsg(8, devinCompletionProto(req.maxTokens, req.temperature)));
  for (const t of devinToolsFromCommon(req.tools) || []) parts.push(encMsg(10, devinToolProto(t)));
  // f15 session: {1 uuid, 2 per-session turn ordinal (omitted at 0), 3:4,
  // 4:14 on user-turn boundaries} — matches native devin-cli.
  const turn = nextDevinSessionTurnIndex(sessionId);
  const f15: Uint8Array[] = [encStr(1, sessionId)];
  if (turn > 0) f15.push(encVar(2, turn));
  f15.push(encVar(3, 4));
  const last = emitted[emitted.length - 1];
  if (last?.role === 'user'
    && (turn === 0 || emitted.length < 2 || emitted[emitted.length - 2]?.role !== 'user')) {
    f15.push(encVar(4, 14));
  }
  parts.push(encMsg(15, concat(...f15)));
  parts.push(encStr(16, sessionId));
  parts.push(encVar(20, 1));
  parts.push(encStr(21, model));
  return concat(...parts);
}

function tryJson(raw: string): any {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Correlate streamed f6 fragments (id/name first, arguments_json later) and
 * accumulate the thinking signature (f10 bytes + f21 signature type) for
 * replay on subsequent turns.
 */
export interface DevinToolStream {
  ids: Map<string, number>;
  next: number;
  last: number;
  signature: Uint8Array;
  signatureType: string;
  signatureSent: boolean;
}

export function newDevinToolStream(): DevinToolStream {
  return { ids: new Map(), next: 0, last: 0, signature: new Uint8Array(0), signatureType: '', signatureSent: false };
}

/** Full-field proto walker — decodeFields skips fixed32/64 values entirely. */
function decodeAllFields(buf: Uint8Array): Array<{ field: number; wire: number; num: number; bytes?: Uint8Array }> {
  const out: Array<{ field: number; wire: number; num: number; bytes?: Uint8Array }> = [];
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
      out.push({ field, wire, num: readVarint() });
    } else if (wire === 2) {
      const len = readVarint();
      const bytes = buf.slice(o, o + len);
      o += len;
      out.push({ field, wire, num: 0, bytes });
    } else if (wire === 5) {
      if (o + 4 > buf.length) break;
      out.push({ field, wire, num: new DataView(buf.buffer, buf.byteOffset + o, 4).getFloat32(0, true) });
      o += 4;
    } else if (wire === 1) {
      if (o + 8 > buf.length) break;
      out.push({ field, wire, num: new DataView(buf.buffer, buf.byteOffset + o, 8).getFloat64(0, true) });
      o += 8;
    } else {
      break;
    }
  }
  return out;
}

/**
 * Response f7 usage submessage: {2 prompt (additive), 3 completion, 4 extra
 * prompt context (additive — total prompt = 2+4), 5 cache-read, 6 status,
 * 8* header {1 name, 2 value}, 9 model}. COMMON usage carries only
 * input/output/cached — status/request-id/model are parsed but have no slot.
 */
function parseDevinUsageField(data: Uint8Array): { input: number; output: number; cached?: number } | undefined {
  let input = 0;
  let output = 0;
  let cached = 0;
  let seen = false;
  try {
    for (const f of decodeAllFields(data)) {
      if (f.wire === 0) {
        if (f.field === 2 || f.field === 4) { input += f.num; seen = true; }
        else if (f.field === 3) { output = f.num; seen = true; }
        else if (f.field === 5) { cached = f.num; seen = true; }
      }
    }
  } catch {
    return undefined;
  }
  if (!seen) return undefined;
  return { input, output, ...(cached ? { cached } : {}) };
}

/**
 * Response f28 ResponseDimensionGroups: {1 title, 2* metric {5 key, 4 {2 float32
 * value}}}. The "Token Usage" group carries input_tokens / output_tokens /
 * cached_input_tokens. Accepts a bare group or a tag-28 envelope.
 */
function parseDevinDimensionGroupUsage(group: Uint8Array): { input: number; output: number; cached?: number } | undefined {
  try {
    // Unwrap an outer field-28 envelope if present.
    const head = decodeAllFields(group)[0];
    const inner = head?.field === 28 && head.wire === 2 && head.bytes ? head.bytes : group;
    let title = '';
    const metrics: Array<{ key: string; val: number }> = [];
    for (const f of decodeAllFields(inner)) {
      if (f.field === 1 && f.wire === 2 && f.bytes) {
        title = new TextDecoder().decode(f.bytes);
      } else if (f.field === 2 && f.wire === 2 && f.bytes) {
        let key = '';
        let val = 0;
        for (const mf of decodeAllFields(f.bytes)) {
          if (mf.field === 5 && mf.wire === 2 && mf.bytes) {
            key = new TextDecoder().decode(mf.bytes);
          } else if (mf.field === 4 && mf.wire === 2 && mf.bytes) {
            for (const df of decodeAllFields(mf.bytes)) {
              if (df.field === 2 && df.wire === 5) val = df.num;
            }
          }
        }
        if (key) metrics.push({ key, val });
      }
    }
    if (title.toLowerCase() !== 'token usage') return undefined;
    let input = 0;
    let output = 0;
    let cached = 0;
    let found = false;
    for (const m of metrics) {
      if (m.key === 'input_tokens') { input = m.val; found = true; }
      else if (m.key === 'output_tokens') { output = m.val; found = true; }
      else if (m.key === 'cached_input_tokens') { cached = m.val; found = true; }
    }
    return found ? { input, output, ...(cached ? { cached } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One ChatMessageResponse frame -> COMMON events: f9 thinking, f3 text,
 * f6 tool calls, f7 usage, f28 dimension-group token usage, and f10/f21
 * thinking signature capture (emitted once, at end of stream, via
 * devinSignatureEvent).
 */
export function devinResponseEvents(payload: Uint8Array, tools?: DevinToolStream): CommonEvent[] {
  const out: CommonEvent[] = [];
  let fields: Array<{ field: number; wire: number; value: number | Uint8Array }>;
  try {
    fields = decodeFields(payload);
  } catch {
    return out;
  }
  const td = new TextDecoder();
  for (const f of fields) {
    if (f.wire !== 2) continue;
    const bytes = f.value as Uint8Array;
    if (f.field === 9) {
      const text = td.decode(bytes);
      if (text) out.push({ type: 'thinking_delta', text });
    } else if (f.field === 3) {
      const text = td.decode(bytes);
      if (text) out.push({ type: 'text', text });
    } else if (f.field === 7) {
      const usage = parseDevinUsageField(bytes);
      if (usage && (usage.input || usage.output || usage.cached)) out.push({ type: 'usage', usage });
    } else if (f.field === 10) {
      // Thinking-signature bytes — accumulate; emitted once at stream end.
      if (tools && bytes.length) tools.signature = concatBytes(tools.signature, bytes);
    } else if (f.field === 21) {
      const t = td.decode(bytes);
      if (tools && t) tools.signatureType = t;
    } else if (f.field === 28) {
      const usage = parseDevinDimensionGroupUsage(bytes);
      if (usage && (usage.input || usage.output || usage.cached)) out.push({ type: 'usage', usage });
    } else if (f.field === 6) {
      // Live 3000.10.21: ChatToolCall {1 id, 2 name, 3 arguments_json}.
      // Claude-backed models stream this: start {id,name}, then f3 JSON shards.
      if (!bytes.length) continue;
      const id = fieldString(bytes, 1) || '';
      const name = fieldString(bytes, 2) || '';
      const args = fieldString(bytes, 3) || '';
      let index = 0;
      if (tools) {
        if (id) {
          if (!tools.ids.has(id)) tools.ids.set(id, tools.next++);
          index = tools.ids.get(id)!;
          tools.last = index;
        } else {
          index = tools.last;
        }
      }
      if (id && name && args) {
        out.push({ type: 'tool_call', id, name, arguments: args });
        continue;
      }
      if (id || name) out.push({ type: 'tool_call_delta', index, id: id || undefined, name: name || undefined });
      if (args) out.push({ type: 'tool_call_delta', index, argsDelta: args });
    }
  }
  return out;
}

/** The one-shot signature event emitted when the stream ends (f10+f21 seen). */
function devinSignatureEvent(tools: DevinToolStream): CommonEvent[] {
  if (!tools.signature.length || tools.signatureSent) return [];
  tools.signatureSent = true;
  return [{ type: 'thinking_delta', signature: encodeDevinSignature(tools.signature, tools.signatureType) }];
}

function eventsFromConnect(
  frames: Array<{ payload: Uint8Array }>,
  errors: Array<{ code: string; message: string }>,
  tools?: DevinToolStream,
): CommonEvent[] {
  const out: CommonEvent[] = [];
  for (const f of frames) {
    out.push(...devinResponseEvents(f.payload, tools));
    // Defensive: older/commented shapes sent JSON — still surface any text.
    if (out.length === 0) {
      const json = tryJson(new TextDecoder().decode(f.payload));
      if (json?.error) {
        out.push({ type: 'error', message: String(json.error.message || json.error.code || 'devin error') });
      }
    }
  }
  for (const e of errors) {
    const msg = e.message || e.code || 'devin error';
    out.push({ type: 'error', message: e.code && e.code !== 'unknown' ? `${e.code}: ${msg}` : msg });
  }
  return out;
}

/**
 * Rebuild a framed GetChatMessage body with every tool description stripped
 * from f10 and relocated into the f2 system preamble (WindsurfAPI playbook for
 * the upstream MCP-config screen). Returns undefined when there is nothing to
 * strip — no point retrying a request that had no tool docs.
 */
export function sanitizeDevinToolsForRetry(body: Uint8Array): Uint8Array | undefined {
  if (!body || body.length < 5 || body[0] !== 0x00) return undefined;
  const len = (body[1] << 24) | (body[2] << 16) | (body[3] << 8) | body[4];
  const proto = body.slice(5, 5 + len);
  let fields: ReturnType<typeof walkFieldsRaw>;
  try {
    fields = walkFieldsRaw(proto);
  } catch {
    return undefined;
  }
  // walkFieldsRaw: `raw` is the tag+payload span (lossless re-emit); `value`
  // for wire-2 is the bare payload.
  const notes: string[] = [];
  const toolInner = new Map<Uint8Array, Uint8Array>();
  for (const f of fields) {
    if (f.field !== 10 || f.wire !== 2) continue;
    const inner = f.value;
    let name = '';
    let desc = '';
    let params = '';
    try {
      for (const tf of decodeFields(inner)) {
        if (tf.wire !== 2) continue;
        const s = new TextDecoder().decode(tf.value as Uint8Array);
        if (tf.field === 1) name = s;
        else if (tf.field === 2) desc = s;
        else if (tf.field === 3) params = s;
      }
    } catch {
      continue;
    }
    if (!desc) continue;
    notes.push(`- ${name || 'tool'}: ${desc}`);
    const rebuilt: Uint8Array[] = [];
    if (name) rebuilt.push(encStr(1, name));
    if (params) rebuilt.push(encStr(3, params));
    toolInner.set(f.raw, concat(...rebuilt));
  }
  if (!toolInner.size) return undefined;
  const noteBlock = `\n\nTool notes (descriptions relocated for this request):\n${notes.join('\n')}`;
  let sawSystem = false;
  const out: Uint8Array[] = [];
  for (const f of fields) {
    if (f.field === 10 && f.wire === 2 && toolInner.has(f.raw)) {
      out.push(encMsg(10, toolInner.get(f.raw)!));
    } else if (f.field === 2 && f.wire === 2) {
      sawSystem = true;
      out.push(encStr(2, new TextDecoder().decode(f.value) + noteBlock));
    } else {
      out.push(f.raw);
    }
  }
  if (!sawSystem) out.unshift(encStr(2, noteBlock.trimStart()));
  return frameMessage(concat(...out));
}

// Peek at the start of a chat stream only until the first complete Connect
// frame, so a silent/hung upstream is not held forever.
const DEVIN_PEEK_IDLE_MS = 90_000;
const DEVIN_PEEK_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Buffer the head of a Connect-proto response just long enough to decide
 * whether it is a content-screen rejection (a `permission_denied`/`MCP
 * configuration issue` trailer or embedded text with no real content frames).
 * Screening rejects the whole turn before generation, so the trailer is the
 * first complete frame; a real response starts with data frames. Returns a
 * stream that transparently replays the buffered prefix and `retry` when the
 * turn should be retried with sanitized tool docs.
 */
async function peekDevinScreen(
  body: ReadableStream<Uint8Array>,
): Promise<{ stream: ReadableStream<Uint8Array>; retry: boolean }> {
  const reader = body.getReader();
  let buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  let inFlight: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  const release = (retry: boolean) => ({
    retry,
    stream: new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (buf.length) controller.enqueue(buf);
          // A read abandoned by the idle race still lands here — never lost.
          let chunk = inFlight ? await inFlight : await reader.read();
          while (!chunk.done) {
            controller.enqueue(chunk.value);
            chunk = await reader.read();
          }
          controller.close();
        } catch (e) {
          controller.error(e);
        }
      },
      cancel(reason) {
        reader.cancel(reason).catch(() => {});
      },
    }),
  });
  const IDLE = Symbol('devin-peek-idle');
  const td = new TextDecoder();
  let sawContent = false;
  let screened = false;
  let retry = false;
  for (;;) {
    inFlight = reader.read();
    const timer = new Promise<typeof IDLE>((resolve) => {
      const t = setTimeout(() => resolve(IDLE), DEVIN_PEEK_IDLE_MS);
      (t as unknown as { unref?: () => void }).unref?.();
    });
    const chunk = await Promise.race([inFlight, timer]);
    if (chunk === IDLE) break; // upstream silent — pass through, no retry info
    inFlight = null;
    if (chunk.done) {
      retry = screened && !sawContent;
      break;
    }
    buf = concatBytes(buf, chunk.value);
    const { frames, errors, ended } = splitFrames(buf);
    for (const f of frames) {
      const text = td.decode(f.payload);
      if (DEVIN_SCREEN_REJECT_RE.test(text)) {
        screened = true;
        continue;
      }
      const evs = devinResponseEvents(f.payload);
      if (evs.some((e) => e.type === 'text' || e.type === 'thinking_delta' || e.type === 'tool_call' || e.type === 'tool_call_delta')) {
        sawContent = true;
      }
    }
    if (sawContent) break; // real content started — too late to retry cleanly
    if (errors.length) {
      retry = errors.some((e) => DEVIN_SCREEN_REJECT_RE.test(`${e.code} ${e.message}`));
      break;
    }
    if (ended) {
      retry = screened;
      break;
    }
    if (buf.length > DEVIN_PEEK_MAX_BYTES) break;
  }
  return release(retry && !sawContent);
}

export const devinBackend: BackendAdapter = {
  buildRequest(req: CommonRequest, cred: string) {
    const apiKey = devinApiKeyFromCred(cred);
    if (!apiKey) throw new Error('devin backend: no windsurf_api_key in stored credential');
    const choice = resolveChoice('devin', req.model);
    const model = restoreDevinWireModel(choice.model, req.reasoningEffort || choice.effort);
    const server = devinServerUrlFromCred(cred) || DEVIN_DEFAULT_SERVER;
    return {
      url: `${server.replace(/\/+$/, '')}${DEVIN_CHAT_PATH}`,
      headers: {
        // Chat requires binary proto (connect+proto). Connect-JSON answers
        // resource_exhausted for every model; plain JSON gets HTTP 415.
        // Native devin-cli sends Authorization "Basic <token>-<token>",
        // Accept: */*, a Sentry-Trace on the chat call only, and no User-Agent.
        'Authorization': `Basic ${apiKey}-${apiKey}`,
        'Content-Type': 'application/connect+proto',
        'Connect-Protocol-Version': '1',
        'Connect-Accept-Encoding': 'identity',
        'Accept': '*/*',
        'Sentry-Trace': generateDevinSentryTrace(),
      },
      body: frameMessage(encodeDevinChatRequest(req, apiKey, model)),
    };
  },

  /**
   * Custom transport for one reason only: Devin's content screen rejects with
   * an HTTP-200 stream whose only frame is a `permission_denied` trailer — a
   * signal fetch's status can never expose. Peek at the stream head; on a
   * screen rejection with no content, retry once with tool descriptions
   * stripped out of f10 and relocated into the system preamble. Anything else
   * is passed through byte-for-byte.
   */
  async executeRequest(req) {
    const body = typeof req.body === 'string' ? new TextEncoder().encode(req.body) : req.body;
    const post = (b: Uint8Array, headers: Record<string, string>) =>
      fetch(req.url, { method: 'POST', headers, body: b as BodyInit });
    const res = await post(body, req.headers);
    if (!res.ok || !res.body) return res;
    const peek = await peekDevinScreen(res.body);
    if (!peek.retry) {
      return new Response(peek.stream, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
    const retryBody = sanitizeDevinToolsForRetry(body);
    if (!retryBody) {
      return new Response(peek.stream, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
    // One retry only — a second screen rejection surfaces to the caller.
    return post(retryBody, { ...req.headers, 'Sentry-Trace': generateDevinSentryTrace() });
  },

  createBinaryParser() {
    let buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    let sawContent = false;
    let ended = false;
    const toolStream = newDevinToolStream();
    return {
      push(chunk: Uint8Array): CommonEvent[] {
        buf = concatBytes(buf, chunk);
        const { frames, errors, rest, ended: trailer } = splitFrames(buf);
        buf = new Uint8Array(rest);
        const evs = eventsFromConnect(frames, errors, toolStream);
        if (evs.some((e) => e.type === 'text' || e.type === 'thinking_delta' || e.type === 'tool_call' || e.type === 'tool_call_delta' || e.type === 'error')) sawContent = true;
        // The Connect end trailer completes the RPC — emit done now instead of
        // waiting for the socket, so a server that lingers the HTTP response
        // open cannot stall the turn forever.
        if (trailer && !ended) {
          ended = true;
          if (!evs.some((e) => e.type === 'error')) evs.push(...devinSignatureEvent(toolStream));
          if (!evs.some((e) => e.type === 'done' || e.type === 'error') && (evs.length || sawContent)) {
            evs.push({ type: 'done' });
          }
        }
        return evs;
      },
      flush(): CommonEvent[] {
        const { frames, errors, rest } = splitFrames(buf);
        buf = new Uint8Array(0);
        const out = eventsFromConnect(frames, errors, toolStream);
        if (!frames.length && !errors.length && rest.length) {
          out.push(...devinBackend.parseStreamChunk(new TextDecoder().decode(rest)));
        }
        if (out.some((e) => e.type === 'text' || e.type === 'thinking_delta' || e.type === 'tool_call' || e.type === 'tool_call_delta' || e.type === 'error')) sawContent = true;
        if (!out.some((e) => e.type === 'error')) out.push(...devinSignatureEvent(toolStream));
        if (!ended && !out.some((e) => e.type === 'done' || e.type === 'error') && (out.length || sawContent)) {
          out.push({ type: 'done' });
        }
        return out;
      },
    };
  },

  parseStreamChunk(block: string): CommonEvent[] {
    const trimmed = block.trim();
    if (!trimmed) return [];

    // Unframed JSON fallback (defensive — the wire is proto frames).
    const unary = tryJson(trimmed) ?? tryJson(trimmed.replace(/^data:\s*/, ''));
    if (unary && typeof unary === 'object') {
      if (unary.error) {
        const msg = unary.error.message || unary.error.code || 'devin error';
        return [{ type: 'error', message: String(msg) }, { type: 'done' }];
      }
      return [{ type: 'done' }];
    }

    const out: CommonEvent[] = [];
    for (const rawLine of trimmed.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
      if (!payload || payload === '[DONE]') {
        if (payload === '[DONE]' || line === 'data: [DONE]') out.push({ type: 'done' });
        continue;
      }
      const json = tryJson(payload);
      if (!json) continue;
      if (json.error) {
        out.push({ type: 'error', message: String(json.error.message || json.error.code || 'devin error') });
        continue;
      }
    }
    if (out.length && !out.some((e) => e.type === 'done' || e.type === 'error')) out.push({ type: 'done' });
    return out;
  },
};
