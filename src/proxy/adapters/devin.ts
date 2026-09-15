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
// deltas, f3 the answer text deltas. Errors arrive as a flag-0x02 trailer with
// a JSON {"error":{"code","message"}} payload.

import { randomUUID } from 'node:crypto';
import type { BackendAdapter, CommonEvent, CommonRequest, CommonToolDef } from '../types.js';
import {
  DEVIN_CHAT_PATH,
  DEVIN_DEFAULT_SERVER,
  devinApiKeyFromCred,
  devinServerUrlFromCred,
} from '../../providers/devin.js';
import { resolveChoice } from '../models.js';
import {
  concat,
  decodeFields,
  encodeField,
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
  if (req.system) out.push({ role: 'system', content: req.system });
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
    description: t.description || '',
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

/** Encode a full ChatMessageRequest (unframed proto; caller wraps in a frame). */
export function encodeDevinChatRequest(
  req: CommonRequest,
  apiKey: string,
  model: string,
): Uint8Array {
  const sessionId = randomUUID();
  const parts: Uint8Array[] = [
    encMsg(1, devinMetadataProto(apiKey)),
    encStr(2, req.system || ''),
  ];
  for (const m of devinMessagesFromCommon(req)) {
    if (!m.content) continue;
    parts.push(encMsg(3, devinMessageProto(m.role, m.content)));
  }
  parts.push(encVar(7, 5));
  parts.push(encMsg(8, devinCompletionProto(req.maxTokens, req.temperature)));
  for (const t of devinToolsFromCommon(req.tools) || []) parts.push(encMsg(10, devinToolProto(t)));
  parts.push(encMsg(15, concat(encStr(1, randomUUID()), encVar(2, 1), encVar(3, 4))));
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

/** One ChatMessageResponse frame -> COMMON events (f9 thinking, f3 answer text). */
export function devinResponseEvents(payload: Uint8Array): CommonEvent[] {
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
    }
  }
  return out;
}

function eventsFromConnect(
  frames: Array<{ payload: Uint8Array }>,
  errors: Array<{ code: string; message: string }>,
): CommonEvent[] {
  const out: CommonEvent[] = [];
  for (const f of frames) {
    out.push(...devinResponseEvents(f.payload));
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
      body: frameMessage(encodeDevinChatRequest(req, apiKey, choice.model)),
    };
  },

  createBinaryParser() {
    let buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    let sawContent = false;
    return {
      push(chunk: Uint8Array): CommonEvent[] {
        buf = concatBytes(buf, chunk);
        const { frames, errors, rest } = splitFrames(buf);
        buf = new Uint8Array(rest);
        const evs = eventsFromConnect(frames, errors);
        if (evs.some((e) => e.type === 'text' || e.type === 'thinking_delta' || e.type === 'error')) sawContent = true;
        return evs;
      },
      flush(): CommonEvent[] {
        const { frames, errors, rest } = splitFrames(buf);
        buf = new Uint8Array(0);
        const out = eventsFromConnect(frames, errors);
        if (!frames.length && !errors.length && rest.length) {
          out.push(...devinBackend.parseStreamChunk(new TextDecoder().decode(rest)));
        }
        if (out.some((e) => e.type === 'text' || e.type === 'thinking_delta' || e.type === 'error')) sawContent = true;
        if (!out.some((e) => e.type === 'done' || e.type === 'error') && (out.length || sawContent)) {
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
