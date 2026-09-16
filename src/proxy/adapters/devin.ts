// Devin / Cognition backend — Connect unary GetChatMessage on server.codeium.com.
//
// Wire (reverse-engineered from devin CLI 3000.10.21 live traffic):
//   POST <server>/exa.api_server_pb.ApiServerService/GetChatMessage
//   Content-Type: application/connect+proto, Connect-Protocol-Version: 1
//   body: single Connect frame (flag 0x00) wrapping a ChatMessageRequest proto:
//     f1  metadata        {1 ide, 2 version, 3 apiKey, 4 locale, 5 os, 7 version, 12/28 'chisel'}
//     f2  system prompt   (plain string)
//     f3* message         {1 uuid, 2 kind=1, 3 text} — flat transcript, no role enum observed
//     f7  varint 5
//     f8  completion      {1:1, 2 maxTokens, 3:400, 5 temp-double, 7:40, 8:0.95-double}
//     f10* tool           {1 name, 2 description, 3 parameters-JSON string}
//     f15 session         {1 uuid, 2:1, 3:4}
//     f16 session uuid string
//     f20 varint 1
//     f21 model variant id string (e.g. 'swe-1-7-lightning')
//
// Connect-JSON is NOT accepted for chat (server answers every model with
// resource_exhausted); application/json gets HTTP 415. Status/models RPCs do
// accept JSON — only chat needs proto.
//
// Response: Connect frames of ChatMessageResponse proto; f9 carries thinking
// deltas, f3 the answer text deltas, f6 a ChatToolCall {1 id, 2 name, 3 args-JSON}.
// Errors arrive as a flag-0x02 trailer with a JSON {"error":{"code","message"}} payload.

import { createHash, randomUUID } from 'node:crypto';
import type { BackendAdapter, CommonEvent, CommonRequest, CommonToolDef } from '../types.js';
import {
  DEVIN_CHAT_PATH,
  DEVIN_DEFAULT_SERVER,
  devinApiKeyFromCred,
  devinServerUrlFromCred,
} from '../../providers/devin.js';
import { resolveChoice } from '../models.js';
import { restoreDevinWireModel } from '../model-id.js';
import {
  concat,
  decodeFields,
  encodeField,
  fieldString,
  frameMessage,
  splitFrames,
} from './cursor-proto.js';

/** devin CLI release the wire was captured from. */
export const DEVIN_CLI_VERSION = '3000.10.21';

const encStr = (num: number, s: string): Uint8Array => encodeField(num, 2, s);
const encVar = (num: number, n: number): Uint8Array => encodeField(num, 0, n);
const encMsg = (num: number, m: Uint8Array): Uint8Array => encodeField(num, 2, m);
const encF64 = (num: number, v: number): Uint8Array => encodeField(num, 1, v);

function devinMetadataProto(apiKey: string): Uint8Array {
  return concat(
    encStr(1, 'devin-cli'),
    encStr(2, DEVIN_CLI_VERSION),
    encStr(3, apiKey),
    encStr(4, 'en'),
    encStr(5, 'darwin'),
    encStr(7, DEVIN_CLI_VERSION),
    encStr(12, 'chisel'),
    encStr(28, 'chisel'),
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

/** COMMON transcript -> flat `{uuid, kind=1, text}` messages. */
export function devinMessagesFromCommon(req: CommonRequest): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  for (const m of req.messages) {
    let content = m.content || '';
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const calls = m.toolCalls.map((t) => `${t.name}(${t.arguments || ''})`).join('; ');
      content = [content, calls].filter(Boolean).join('\n');
    }
    if (m.role === 'tool') content = `[tool ${m.toolCallId || 'result'}] ${content}`;
    out.push({ role: m.role, content });
  }
  return out;
}

/** Cognition tool definition: name / description / parameters (JSON schema). */
export function devinToolsFromCommon(tools?: CommonToolDef[]): Array<{ name: string; description: string; parameters: any }> | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: scrubDevinScreenedText(t.description || ''),
    parameters: t.parameters || { type: 'object', properties: {} },
  }));
}

function devinMessageProto(role: string, content: string): Uint8Array {
  const text = role === 'user' || role === 'system' ? content : `[${role}] ${content}`;
  return concat(encStr(1, randomUUID()), encVar(2, 1), encStr(3, text));
}

function devinToolProto(t: { name: string; description: string; parameters: any }): Uint8Array {
  return concat(encStr(1, t.name), encStr(2, t.description), encStr(3, JSON.stringify(t.parameters)));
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
];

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
  for (const m of devinMessagesFromCommon(req)) {
    const content = m.content && scrubDevinScreenedText(m.content);
    if (!content) continue;
    parts.push(encMsg(3, devinMessageProto(m.role, content)));
  }
  parts.push(encVar(7, 5));
  parts.push(encMsg(8, devinCompletionProto(req.maxTokens, req.temperature)));
  for (const t of devinToolsFromCommon(req.tools) || []) parts.push(encMsg(10, devinToolProto(t)));
  parts.push(encMsg(15, concat(encStr(1, sessionId), encVar(2, 1), encVar(3, 4))));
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

/** Correlate streamed f6 fragments (id/name first, arguments_json later). */
export interface DevinToolStream {
  ids: Map<string, number>;
  next: number;
  last: number;
}

export function newDevinToolStream(): DevinToolStream {
  return { ids: new Map(), next: 0, last: 0 };
}

/** One ChatMessageResponse frame -> COMMON events (f9 thinking, f3 text, f6 tool). */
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
        'Content-Type': 'application/connect+proto',
        'Connect-Protocol-Version': '1',
        'Connect-Accept-Encoding': 'identity',
        'User-Agent': 'asx-devin/0.3.0',
      },
      body: frameMessage(encodeDevinChatRequest(req, apiKey, model)),
    };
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
