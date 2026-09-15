// Devin CLI Connect-RPC surface (`/exa.*`).
//
// JSON codec matches the official Codeium proto-JSON the backend already speaks.
// Proto field numbers are best-effort from `devin` CLI field-name declaration order
// (ponytail: replace with live-capture numbers when a dump is available).

import type http from 'node:http';
import { concat, decodeFields, encodeField, fieldString, frameMessage } from '../proxy/adapters/cursor-proto.js';
import { parseDevinChatRequest, formatDevinChatEvent, devinAgent } from '../proxy/adapters/devin-agent.js';
import type { CommonEvent, CommonRequest, StreamCtx } from '../proxy/types.js';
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

function tryUtf8(bytes: Uint8Array): string | undefined {
  if (!bytes.length || bytes.length > 8_000) return undefined;
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!s || /[\x00-\x08]/.test(s)) return undefined;
    return s;
  } catch {
    return undefined;
  }
}

/** Lenient proto → JSON-shaped chat body (role/content + model strings). */
export function protoChatToJson(buf: Uint8Array): any {
  const messages: Array<{ role: string; content: string }> = [];
  let model: string | undefined;
  const considerModel = (s: string) => {
    if (model || !s) return;
    if (/[\x00-\x08]/.test(s) || s.length > 200) return;
    if (/[a-z0-9].{0,80}(--| )/.test(s) || /^[a-z0-9][a-z0-9._:-]{1,80}$/i.test(s)) model = s;
  };
  const walk = (msg: Uint8Array) => {
    for (const f of decodeFields(msg)) {
      if (f.wire !== 2) continue;
      const bytes = f.value as Uint8Array;
      const inner = decodeFields(bytes);
      const role = fieldString(bytes, 1);
      const content = fieldString(bytes, 2);
      if (role && /^(system|user|assistant|tool)$/i.test(role)) {
        messages.push({ role: role.toLowerCase(), content: content || fieldString(bytes, 3) || '' });
        continue;
      }
      if (inner.length) {
        for (const child of inner) {
          if (child.wire === 2) considerModel(tryUtf8(child.value as Uint8Array) || '');
        }
        walk(bytes);
        continue;
      }
      considerModel(tryUtf8(bytes) || '');
    }
  };
  walk(buf);
  return { messages, modelOrAlias: model ? { model } : undefined, model };
}

export function parseDevinRequestBody(raw: Buffer, contentType: string): any {
  if (!raw.length) return {};
  if (!isProtoContentType(contentType)) {
    try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { return {}; }
  }
  const fields = decodeFields(raw);
  if (fields.length === 1 && fields[0].wire === 2) {
    const inner = fields[0].value as Uint8Array;
    const asJson = tryUtf8(inner);
    if (asJson?.startsWith('{')) {
      try { return JSON.parse(asJson); } catch {}
    }
  }
  return protoChatToJson(raw);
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

export function encodeUserStatusProto(): Uint8Array {
  // GetUserStatusResponse { 1: user_status }
  // UserStatus field order from CLI strings (email=5, plan_status=9, user_id=18).
  const planInfo = concat(encStr(1, 'ASX Gateway'), encBool(11, true));
  const planStatus = concat(
    encMsg(1, planInfo),
    encVar(12, 100),
    encVar(13, 100),
  );
  const user = concat(
    encBool(1, true),
    encStr(5, 'asx@local'),
    encStr(6, 'ASX'),
    encMsg(9, planStatus),
    encStr(18, 'asx-local'),
    encBool(19, true),
  );
  return concat(encMsg(1, user));
}

export function encodeTeamSettingsProto(modelIds: string[]): Uint8Array {
  // GetCliTeamSettingsResponse: allowed_model_uids + default_model_uid (name-order guess).
  const parts = [
    encBool(1, true),
    ...modelIds.map((id) => encStr(5, id)),
    encStr(14, modelIds[0] || 'asx-proxy'),
  ];
  return concat(...parts);
}

export function encodeModelConfigsProto(modelIds: string[]): Uint8Array {
  // GetCliModelConfigsResponse { 1: client_model_configs[] }
  // ClientModelConfig: 1 model_uid (guess from name-order: model_uid appears mid-message;
  // also write model_or_alias.model as nested strings so a lenient CLI still sees ids).
  const configs = modelIds.map((id, i) => {
    const info = concat(encStr(3, id), encStr(5, id), encVar(7, 8192));
    const features = concat(encBool(10, true));
    return encMsg(1, concat(
      encStr(1, id),
      encStr(2, id),
      encMsg(3, concat(encStr(1, id))),
      encBool(8, i === 0),
      encMsg(16, info),
      encMsg(17, features),
    ));
  });
  return concat(...configs);
}

export function encodeChatEventProto(obj: Record<string, unknown>): Uint8Array {
  // GetChatMessageResponse name order: 1 message_id, 2 delta_text, 3 delta_tokens, 4 stop_reason.
  const parts: Uint8Array[] = [];
  if (typeof obj.deltaText === 'string' && obj.deltaText) parts.push(encStr(2, obj.deltaText));
  if (typeof obj.deltaTokens === 'string' && obj.deltaTokens) parts.push(encStr(3, obj.deltaTokens));
  if (typeof obj.deltaThinking === 'string' && obj.deltaThinking) parts.push(encStr(7, obj.deltaThinking));
  if (typeof obj.stopReason === 'string') parts.push(encStr(4, obj.stopReason));
  if (typeof obj.finishReason === 'string') parts.push(encStr(4, String(obj.finishReason)));
  const calls = obj.deltaToolCalls as Array<{ id: string; argumentsJson: string; isCustomToolCall?: boolean }> | undefined;
  if (calls?.length) {
    for (const c of calls) {
      parts.push(encMsg(27, concat(
        encStr(1, c.id),
        encStr(2, c.argumentsJson || '{}'),
        encBool(3, c.isCustomToolCall !== false),
      )));
    }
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
        onEvent: (ev: CommonEvent) => {
          if (args.isCancelled()) return;
          const obj = formatDevinChatEvent(ev, ctx);
          if (!obj) return;
          if (proto) args.res.write(Buffer.from(frameMessage(encodeChatEventProto(obj))));
          else args.res.write(Buffer.from(frameMessage(new TextEncoder().encode(JSON.stringify(obj)))));
        },
      });
    } catch (e: any) {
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
    onEvent: (ev) => acc.push(ev),
  });
  const text = acc.map((e) => {
    if (e.type === 'text') return e.text;
    if (e.type === 'error') return e.message;
    return '';
  }).filter(Boolean).join('');
  const failed = acc.some((e) => e.type === 'error');
  const finish = acc.find((e) => e.type === 'done');
  writeUnary(args.res, false, devinAgent.formatResponse({
    text,
    finishReason: failed ? 'error' : (finish && finish.type === 'done' ? finish.finishReason : 'stop'),
  }, common));
}
