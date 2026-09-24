// Devin CLI Connect-RPC surface (`/exa.*`).
//
// JSON codec matches the official Codeium proto-JSON the backend already speaks.
// Proto field numbers are best-effort from `devin` CLI field-name declaration order
// (ponytail: replace with live-capture numbers when a dump is available).

import type http from 'node:http';
import { concat, decodeFields, encodeField, fieldString, fieldVarint, frameMessage, splitFrames } from '../proxy/adapters/cursor-proto.js';
import { parseDevinChatRequest, formatDevinChatEvent, devinAgent } from '../proxy/adapters/devin-agent.js';
import type { CommonEvent, CommonRequest, StreamCtx } from '../proxy/types.js';
import { slugPresentedModelId } from '../proxy/model-id.js';
import { dlog } from '../utils/log.js';
import { runCommonInference } from './dispatch.js';

const encStr = (n: number, s: string) => encodeField(n, 2, s);
const encBool = (n: number, b: boolean) => encodeField(n, 0, b ? 1 : 0);
const encVar = (n: number, v: number) => encodeField(n, 0, v);
const encMsg = (n: number, m: Uint8Array) => encodeField(n, 2, m);

export function isDevinRpcPath(urlPath: string): boolean {
  return urlPath.startsWith('/exa.');
}

export function devinRpcMethod(urlPath: string): string {
  return decodeURIComponent(urlPath.split('/').pop() || '');
}

export function isProtoContentType(ct: string): boolean {
  return /proto/i.test(ct);
}

export function isConnectStream(ct: string): boolean {
  return /connect\+/i.test(ct);
}

export function frameConnectEnd(error?: { code: string; message: string }): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(error ? { error } : {}));
  const header = new Uint8Array(5);
  header[0] = 0x02;
  const len = payload.length;
  header[1] = (len >>> 24) & 0xff;
  header[2] = (len >>> 16) & 0xff;
  header[3] = (len >>> 8) & 0xff;
  header[4] = len & 0xff;
  return concat(header, payload);
}

function tryUtf8(bytes: Uint8Array, max = 8_000): string | undefined {
  if (!bytes.length || bytes.length > max) return undefined;
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!s || /[\x00-\x08]/.test(s)) return undefined;
    return s;
  } catch {
    return undefined;
  }
}

const META_MODEL_NOISE = /^(chisel|devin-cli|devin|en|darwin|linux|macos|win32|asx-proxy(?:-dummy)?)$/i;
const ROLE_ENUM = ['user', 'user', 'assistant', 'system', 'tool'] as const;

function unwrapConnectPayload(raw: Uint8Array): Uint8Array {
  if (raw.length >= 5 && raw[0] <= 1) {
    const framed = splitFrames(raw);
    if (framed.frames[0]?.payload?.length) return framed.frames[0].payload;
  }
  return raw;
}

function modelCandidateScore(s: string): number {
  if (!s || /[\x00-\x08]/.test(s) || s.length > 200) return -1;
  if (META_MODEL_NOISE.test(s)) return -1;
  if (/^\d+\.\d+/.test(s) && s.length < 24) return -1;
  if (/\s/.test(s) || s.includes('--')) return 3;
  if (/^[a-z0-9][\w.-]*\.[a-z0-9][\w.-]*-[a-z0-9][\w.-]+$/i.test(s)) return 3;
  if (/^[a-z0-9][a-z0-9._:-]{1,80}$/i.test(s)) return 1;
  return 0;
}

function parseDevinProtoTool(bytes: Uint8Array): { name: string; description?: string; parameters?: unknown } | undefined {
  const name = fieldString(bytes, 1);
  if (!name || !/^[A-Za-z][\w./:-]{0,80}$/.test(name)) return undefined;
  const description = fieldString(bytes, 2);
  const rawParams = fieldString(bytes, 3);
  let parameters: unknown;
  if (rawParams) {
    try { parameters = JSON.parse(rawParams); } catch { return undefined; }
  }
  return { name, description, parameters };
}

function pushDevinProtoMessage(
  messages: Array<{ role: string; content: string }>,
  bytes: Uint8Array,
): boolean {
  const roleStr = fieldString(bytes, 1);
  const contentStr = fieldString(bytes, 2);
  if (roleStr && /^(system|user|assistant|tool)$/i.test(roleStr)) {
    messages.push({ role: roleStr.toLowerCase(), content: contentStr || fieldString(bytes, 3) || '' });
    return true;
  }
  const roleVar = fieldVarint(bytes, 2);
  const text = fieldString(bytes, 3) || contentStr;
  if (text && roleVar != null) {
    messages.push({ role: ROLE_ENUM[roleVar] || 'user', content: text });
    return true;
  }
  return false;
}

/** Lenient proto → JSON-shaped chat body (role/content + model strings). */
export function protoChatToJson(buf: Uint8Array): any {
  const payload = unwrapConnectPayload(buf);
  const messages: Array<{ role: string; content: string }> = [];
  const tools: Array<{ name: string; description?: string; parameters?: unknown }> = [];
  let system: string | undefined;
  let model: string | undefined;
  let modelScore = 0;
  const considerModel = (s: string) => {
    const score = modelCandidateScore(s);
    if (score < 1 || score < modelScore) return;
    model = s;
    modelScore = score;
  };

  for (const f of decodeFields(payload)) {
    if (f.field === 1) continue; // request metadata
    if (f.field === 21 && f.wire === 2) {
      considerModel(tryUtf8(f.value as Uint8Array) || '');
      continue;
    }
    if (f.wire !== 2) continue;
    const bytes = f.value as Uint8Array;
    // Live backend ChatMessageRequest: f10* tool {1 name, 2 description, 3 params-JSON}.
    if (f.field === 10) {
      const tool = parseDevinProtoTool(bytes);
      if (tool) tools.push(tool);
      continue;
    }
    if (pushDevinProtoMessage(messages, bytes)) continue;
    // Live CLI: f2 is the system prompt string (not a message proto).
    if (f.field === 2) {
      const sys = tryUtf8(bytes, 200_000);
      if (sys && sys.length > 1) system = [system, sys].filter(Boolean).join('\n');
      continue;
    }
    if (f.field === 3 || f.field === 4) {
      const inner = decodeFields(bytes);
      if (inner.length) {
        for (const child of inner) {
          if (child.wire === 2) considerModel(tryUtf8(child.value as Uint8Array) || '');
        }
      } else {
        considerModel(tryUtf8(bytes) || '');
      }
    }
  }

  return {
    messages,
    modelOrAlias: model ? { model } : undefined,
    model,
    ...(system ? { system } : {}),
    ...(tools.length ? { tools } : {}),
  };
}

/**
 * The Devin CLI sends its `windsurf_api_key` inside the request metadata
 * (proto field 1 → field 3; JSON `metadata.apiKey`), not in a header. Inbound
 * gateway auth reads it from here.
 */
export function devinRequestApiKey(raw: Buffer, contentType: string): string | undefined {
  if (!raw.length) return undefined;
  if (!isProtoContentType(contentType)) {
    try {
      const j = JSON.parse(raw.toString('utf8') || '{}');
      const k = j?.metadata?.apiKey ?? j?.metadata?.api_key;
      return typeof k === 'string' && k ? k : undefined;
    } catch { return undefined; }
  }
  try {
    const meta = decodeFields(unwrapConnectPayload(raw)).find((f) => f.field === 1 && f.wire === 2);
    if (!meta) return undefined;
    const key = decodeFields(meta.value as Uint8Array).find((f) => f.field === 3 && f.wire === 2);
    return key ? tryUtf8(key.value as Uint8Array) : undefined;
  } catch {
    return undefined;
  }
}

export function parseDevinRequestBody(raw: Buffer, contentType: string): any {
  if (!raw.length) return {};
  if (!isProtoContentType(contentType)) {
    try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { return {}; }
  }
  const payload = unwrapConnectPayload(raw);
  const fields = decodeFields(payload);
  if (fields.length === 1 && fields[0].wire === 2) {
    const inner = fields[0].value as Uint8Array;
    const asJson = tryUtf8(inner);
    if (asJson?.startsWith('{')) {
      try { return JSON.parse(asJson); } catch {}
    }
  }
  return protoChatToJson(payload);
}

export function syntheticUserStatus(): Record<string, unknown> {
  return {
    userStatus: {
      email: 'asx@local',
      name: 'ASX',
      canUseCli: true,
      pro: true,
      planStatus: {
        planInfo: {
          planName: 'ASX Gateway',
          canUseCli: true,
        },
        dailyQuotaRemainingPercent: 100,
        weeklyQuotaRemainingPercent: 100,
        availablePromptCredits: 999_999,
      },
      devinInfo: { canUseCli: true },
    },
  };
}

export function syntheticTeamSettings(modelIds: string[]): Record<string, unknown> {
  return {
    allowedModelUids: modelIds,
    defaultModelUid: modelIds[0] || 'asx-proxy',
    allowMcpServers: true,
    disablePlugins: false,
  };
}

export function syntheticAssignModel(modelUid: string): Record<string, unknown> {
  return {
    assignment: {
      assignmentJwt: 'asx-proxy-dummy',
      modelUid,
      harnessUids: [],
    },
  };
}

// Live JSON GetUserStatus (2026-09-15) lists UserStatus keys as
// pro, name, ignoreChatTelemetrySetting, teamId, teamStatus, email, …
// CLI 3000.10.21 rejects a string at team_status (wants a varint enum).
const USER_TEAM_STATUS_APPROVED = 1;

export function encodeUserStatusProto(): Uint8Array {
  // GetUserStatusResponse { 1: user_status }
  const planInfo = concat(encStr(2, 'ASX Gateway'), encBool(14, true));
  const planStatus = concat(
    encMsg(1, planInfo),
    encVar(5, 100),
    encVar(6, 100),
  );
  const user = concat(
    encBool(1, true),
    encVar(4, USER_TEAM_STATUS_APPROVED),
    encStr(5, 'asx@local'),
    encMsg(9, planStatus),
    encStr(18, 'asx-local'),
  );
  return concat(encMsg(1, user));
}

export function encodeTeamSettingsProto(modelIds: string[]): Uint8Array {
  // GetCliTeamSettingsResponse: 1 allow_mcp_servers, 5 allowed_model_uids,
  // 19 default_model_uid. Do not emit acp_registry_config (message) as a bool.
  const uids = modelIds.map((id) => slugPresentedModelId(id));
  const parts = [
    encBool(1, true),
    ...uids.map((id) => encStr(5, id)),
  ];
  return concat(...parts);
}

export function encodeModelConfigsProto(modelIds: string[]): Uint8Array {
  // GetCliModelConfigsResponse { 1: client_model_configs[] }.
  // CLI 3000.10.21 + live decode: label=1, model_or_alias=2 (message),
  // credit_multiplier=3 (fixed32), model_uid=22 (string after fast_status=21).
  // Label-only leaves ACP Available empty. Do not emit field 2/3/8/19 —
  // wrong wire types empty the catalog.
  return concat(...modelIds.map((id) => {
    const slug = slugPresentedModelId(id);
    return encMsg(1, concat(encStr(1, id), encStr(22, slug)));
  }));
}

/** Devin CLI `read`/`edit`/`write` want `file_path`; some backends emit `path`. */
export function adaptDevinCliToolArgs(name: string, args: string): string {
  try {
    const o = JSON.parse(args || '{}');
    if (!o || typeof o !== 'object' || Array.isArray(o)) return args || '{}';
    const rec = o as Record<string, unknown>;
    if ((name === 'read' || name === 'edit' || name === 'write' || name === 'notebook_read' || name === 'notebook_edit')
      && typeof rec.path === 'string' && rec.file_path == null) {
      rec.file_path = rec.path;
      delete rec.path;
      return JSON.stringify(rec);
    }
  } catch {}
  return args || '{}';
}

export function encodeChatEventProto(obj: Record<string, unknown>): Uint8Array {
  // Live CLI 3000.10.21 capture (same proto the backend adapter decodes):
  // f3 = answer text, f9 = thinking, f6 = ChatToolCall {1 id, 2 name, 3 args-JSON}.
  // Field 2 is timestamp (message) — a string there is `invalid wire type 6`.
  const parts: Uint8Array[] = [];
  const text = (typeof obj.deltaText === 'string' && obj.deltaText)
    || (typeof obj.deltaTokens === 'string' && obj.deltaTokens)
    || '';
  if (text) parts.push(encStr(3, text));
  if (typeof obj.deltaThinking === 'string' && obj.deltaThinking) parts.push(encStr(9, obj.deltaThinking));
  const calls = Array.isArray(obj.deltaToolCalls) ? obj.deltaToolCalls : [];
  for (const raw of calls) {
    const c = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const id = typeof c.id === 'string' ? c.id : '';
    const name = typeof c.name === 'string' ? c.name : '';
    const rawArgs = typeof c.argumentsJson === 'string' ? c.argumentsJson
      : typeof c.arguments === 'string' ? c.arguments
        : '{}';
    if (!id && !name) continue;
    parts.push(encMsg(6, concat(
      encStr(1, id || name),
      encStr(2, name || id),
      encStr(3, adaptDevinCliToolArgs(name || id, rawArgs || '{}')),
    )));
  }
  return concat(...parts);
}

function writeUnary(
  res: http.ServerResponse,
  proto: boolean,
  json: unknown,
  protoBytes?: Uint8Array,
) {
  if (proto) {
    res.writeHead(200, {
      'Content-Type': 'application/proto',
      'Connect-Protocol-Version': '1',
    });
    res.end(Buffer.from(protoBytes || new Uint8Array()));
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
  });
  res.end(JSON.stringify(json));
}

export type DevinRpcResolve = (
  requestedModel: string,
  headerProfile?: string,
) => Promise<{
  route: { realModel: string };
  targetAccount: string;
  cred: { token: string; provider: string } | null;
}>;

export async function handleDevinRpc(args: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  raw: Buffer;
  urlPath: string;
  reqId: string;
  isCancelled: () => boolean;
  onError?: (httpStatus?: number) => void;
  resolveTarget: DevinRpcResolve;
  listVirtualIds: () => Promise<string[]>;
}): Promise<void> {
  const ct = String(args.req.headers['content-type'] || '');
  const proto = isProtoContentType(ct);
  const method = devinRpcMethod(args.urlPath);
  const headerProfile = (args.req.headers['x-asx-profile'] as string)
    || (args.req.headers['x-profile'] as string)
    || undefined;
  dlog(`[gateway:${args.reqId}] devin-rpc ${method} proto=${proto}`);

  if (method === 'GetUserStatus') {
    writeUnary(args.res, proto, syntheticUserStatus(), encodeUserStatusProto());
    return;
  }
  if (method === 'GetCliTeamSettings') {
    const ids = await args.listVirtualIds();
    writeUnary(args.res, proto, syntheticTeamSettings(ids), encodeTeamSettingsProto(ids));
    return;
  }
  if (method === 'GetCliModelConfigs') {
    const ids = await args.listVirtualIds();
    writeUnary(args.res, proto, devinAgent.formatModels(ids.map((id) => ({ id, model: id }))), encodeModelConfigsProto(ids));
    return;
  }
  if (method === 'AssignModel' || method === 'AssignModelStarting') {
    const body = parseDevinRequestBody(args.raw, ct);
    const uid = body?.modelUid || body?.model_uid || body?.modelOrAlias?.model || 'asx-proxy';
    writeUnary(args.res, proto, syntheticAssignModel(String(uid)));
    return;
  }
  if (method !== 'GetChatMessage') {
    writeUnary(args.res, proto, {});
    return;
  }

  const body = parseDevinRequestBody(args.raw, ct);
  const common: CommonRequest = parseDevinChatRequest(args.urlPath, body);
  const { route, targetAccount, cred } = await args.resolveTarget(common.model, headerProfile);
  if (!cred) {
    args.res.writeHead(401, { 'Content-Type': 'application/json' });
    args.res.end(JSON.stringify({
      error: `No active credential found for account '${targetAccount}'. Run: asx login <provider>`,
    }));
    return;
  }
  common.model = route.realModel;
  common.stream = true;
  common.sourceFamily = 'binary';

  const stream = isConnectStream(ct) || proto;
  const ctx: StreamCtx = {
    id: `devin-${args.reqId}`,
    created: Math.floor(Date.now() / 1000),
    model: common.model,
    first: true,
  };

  if (stream) {
    args.res.writeHead(200, {
      'Content-Type': proto ? 'application/connect+proto' : 'application/connect+json',
      'Connect-Protocol-Version': '1',
    });
    try {
      await runCommonInference({
        common,
        cred,
        targetAccount,
        reqId: args.reqId,
        sourceLabel: 'devin',
        isCancelled: args.isCancelled,
        onError: args.onError,
        onEvent: (ev: CommonEvent) => {
          if (args.isCancelled()) return;
          const obj = formatDevinChatEvent(ev, ctx);
          if (!obj) return;
          const data = proto
            ? Buffer.from(frameMessage(encodeChatEventProto(obj)))
            : Buffer.from(frameMessage(new TextEncoder().encode(JSON.stringify(obj))));
          // Backpressure: when the client socket is full, pause upstream reads
          // until it drains rather than buffering the whole stream in memory.
          // Resolve on close/error too — a dead client must not wedge the loop.
          if (!args.res.write(data)) {
            const res = args.res;
            return new Promise<void>((resolve) => {
              const done = () => { res.off('drain', done); res.off('close', done); res.off('error', done); resolve(); };
              res.once('drain', done); res.once('close', done); res.once('error', done);
            });
          }
        },
      });
    } catch (e: any) {
      args.onError?.();
      dlog(`[gateway:${args.reqId}] devin chat error: ${e?.message || e}`);
    }
    if (!args.isCancelled()) {
      try { args.res.write(Buffer.from(frameConnectEnd())); } catch {}
      try { args.res.end(); } catch {}
    }
    return;
  }

  const acc: CommonEvent[] = [];
  await runCommonInference({
    common,
    cred,
    targetAccount,
    reqId: args.reqId,
    sourceLabel: 'devin',
    isCancelled: args.isCancelled,
    onError: args.onError,
    onEvent: (ev) => { acc.push(ev); },
  });
  const text = acc.map((e) => {
    if (e.type === 'text') return e.text;
    if (e.type === 'error') return e.message;
    return '';
  }).filter(Boolean).join('');
  const failed = acc.some((e) => e.type === 'error');
  const finish = acc.find((e) => e.type === 'done');
  const json = devinAgent.formatResponse({
    text,
    finishReason: failed ? 'error' : (finish && finish.type === 'done' ? finish.finishReason : 'stop'),
  }, common);
  writeUnary(args.res, proto, json, encodeChatEventProto({
    deltaText: text,
    deltaTokens: text,
  }));
}
