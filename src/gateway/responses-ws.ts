// Responses over websocket (GET /v1/responses, /backend-api/codex/responses
// upgrade) — the Codex CLI websocket transport. HTTP replay: each
// `response.create` / `response.append` is merged into a full Responses request
// and run through the gateway's own POST /v1/responses (loopback), so every
// backend (passthrough or COMMON) works; the SSE events go back as WS text
// messages. Reference: CLIProxyAPI sdk/api/handlers/openai/openai_responses_websocket.go.
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { dlog } from '../utils/log.js';
import { WebSocketServer, WebSocket } from 'ws';
import { INTERNAL_HEADER, INTERNAL_TOKEN, type AuthResult } from './inbound-auth.js';
import { ENDPOINT_HEADER, KEY_ID_HEADER, SESSION_ID_HEADER } from './request-context.js';
import { getGatewayConfig } from './gateway-config.js';
import { splitRoutePrefix } from './paths.js';

export interface WebsocketDeps {
  selfUrl: () => string;
  authorize: (req: http.IncomingMessage) => AuthResult;
  getCredential: (account: string, forceRefresh?: boolean) => Promise<{ token: string; provider: string } | null>;
  listAccounts: () => Array<{ name: string; provider: string }>;
  /** A session token's session is still live (checked on every websocket turn). */
  sessionAlive?: (sessionId: string) => boolean;
}

const MAX_PAYLOAD = 64 * 1024 * 1024;
// noServer: the gateway's http.Server owns the port; upgrades are routed by path.
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

/** Finish an upgrade on the shared ws server, adding response headers. */
export function acceptWebSocket(req: http.IncomingMessage, socket: Duplex, head: Buffer, extraHeaders: Record<string, string> = {}): Promise<WebSocket> {
  const addHeaders = (headers: string[], r: http.IncomingMessage) => {
    if (r !== req) return;
    for (const [k, v] of Object.entries(extraHeaders)) headers.push(`${k}: ${v}`);
  };
  wss.on('headers', addHeaders);
  return new Promise((resolve) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.off('headers', addHeaders);
      resolve(ws);
    });
  });
}

export function rejectUpgrade(socket: Duplex, status: number, message: string, body = ''): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  } catch {}
  try { socket.destroy(); } catch {}
}

/** Websocket usage counters (surfaced on /healthz activity). */
export const websocketStats = { responsesConnections: 0, responsesTurns: 0 };

type UpgradeHandler = (req: http.IncomingMessage, socket: Duplex, head: Buffer, deps: WebsocketDeps) => boolean | Promise<boolean>;
const extraHandlers: UpgradeHandler[] = [];

/** Other websocket surfaces (realtime) register here. */
export function registerUpgradeHandler(h: UpgradeHandler): void {
  extraHandlers.push(h);
}

// Headers from the upgrade request that the HTTP pipeline understands.
const FORWARD = [
  'x-asx-profile', 'x-profile', 'user-agent', 'originator', 'version', 'session_id', 'conversation_id',
  'x-codex-turn-state', 'x-codex-turn-metadata', 'x-codex-beta-features', 'x-client-request-id',
  'chatgpt-account-id', 'openai-beta',
  // Set below from the upgrade's auth, so replays are attributed to its key.
  KEY_ID_HEADER, ENDPOINT_HEADER, SESSION_ID_HEADER,
];

export function attachWebsocketHandlers(server: http.Server, deps: WebsocketDeps): void {
  server.on('upgrade', async (req, socket, head) => {
    const route = splitRoutePrefix((req.url || '').split('?')[0]);
    const urlPath = route.path;
    if (route.profile) req.headers['x-asx-profile'] = route.profile;
    const auth = deps.authorize(req);
    if (!auth.ok) {
      rejectUpgrade(socket, 401, 'Unauthorized', JSON.stringify({ error: auth.message }));
      return;
    }
    req.headers[KEY_ID_HEADER] = auth.keyId || '';
    req.headers[ENDPOINT_HEADER] = `WS ${urlPath}`;
    req.headers[SESSION_ID_HEADER] = auth.sessionId || '';
    try {
      if (/^\/(v1\/)?responses\/?$/.test(urlPath)) {
        await handleResponsesSocket(req, socket, head, deps);
        return;
      }
      for (const h of extraHandlers) if (await h(req, socket, head, deps)) return;
    } catch (e: any) {
      dlog(`[asx-gateway] websocket upgrade failed: ${e?.message || e}`);
    }
    rejectUpgrade(socket, 404, 'Not Found', JSON.stringify({ error: 'Endpoint not found', path: urlPath }));
  });
}

interface SessionState {
  lastRequest?: any;
  lastOutput: any[];
  lastResponseId?: string;
}

function errorEvent(status: number, message: string, code?: string, type = 'invalid_request_error'): string {
  return JSON.stringify({ type: 'error', status, error: { type, message, ...(code ? { code } : {}) } });
}

/**
 * Normalize one client message into a full Responses request (CLIProxyAPI
 * openai_responses_websocket_requests.go): the first create needs model +
 * input; later messages with previous_response_id (or append) are merged onto
 * the previous request and its output.
 */
export function normalizeWsRequest(msg: any, state: SessionState): { body?: any; error?: { status: number; message: string; code?: string }; prewarm?: boolean } {
  const type = msg?.type;
  if (type !== 'response.create' && type !== 'response.append') {
    return { error: { status: 400, message: `unsupported websocket request type: ${type ?? '(none)'}` } };
  }
  const payload = msg.response && typeof msg.response === 'object' ? { ...msg.response } : { ...msg };
  delete payload.type;
  const input = Array.isArray(payload.input) ? payload.input
    : typeof payload.input === 'string' ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: payload.input }] }]
      : [];
  const incremental = type === 'response.append' || !!payload.previous_response_id;
  let body: any;
  if (incremental) {
    if (!state.lastRequest) {
      return { error: { status: 409, message: 'previous response not found', code: 'previous_response_not_found' } };
    }
    if (payload.previous_response_id && state.lastResponseId && payload.previous_response_id !== state.lastResponseId) {
      return { error: { status: 409, message: `previous response ${payload.previous_response_id} not found`, code: 'previous_response_not_found' } };
    }
    const prevInput = Array.isArray(state.lastRequest.input) ? state.lastRequest.input : [];
    body = {
      ...state.lastRequest,
      ...(type === 'response.create' ? payload : {}),
      input: [...prevInput, ...state.lastOutput, ...input],
    };
  } else {
    if (!payload.model) return { error: { status: 400, message: 'model is required' } };
    body = { ...payload, input };
  }
  delete body.previous_response_id;
  body.stream = true;
  if (payload.generate === false) {
    delete body.generate;
    return { body, prewarm: true };
  }
  delete body.generate;
  return { body };
}

function prewarmFrames(model: string): string[] {
  const id = `resp_asx_prewarm_${Date.now()}`;
  const now = Math.floor(Date.now() / 1000);
  const base = { id, object: 'response', created_at: now, model, output: [] };
  return [
    JSON.stringify({ type: 'response.created', sequence_number: 0, response: { ...base, status: 'in_progress' } }),
    JSON.stringify({ type: 'response.completed', sequence_number: 1, response: { ...base, status: 'completed', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } }),
  ];
}

async function handleResponsesSocket(req: http.IncomingMessage, socket: Duplex, head: Buffer, deps: WebsocketDeps): Promise<void> {
  const turnState = req.headers['x-codex-turn-state'];
  const ws = await acceptWebSocket(req, socket, head, typeof turnState === 'string' && turnState ? { 'x-codex-turn-state': turnState } : {});
  const isOpen = () => ws.readyState === WebSocket.OPEN;
  websocketStats.responsesConnections++;
  const fwd: Record<string, string> = {};
  for (const h of FORWARD) {
    const v = req.headers[h];
    if (typeof v === 'string' && v) fwd[h] = v;
  }
  const state: SessionState = { lastOutput: [] };
  let chain = Promise.resolve();
  let current: AbortController | undefined;

  const keepaliveSeconds = getGatewayConfig().streaming.keepaliveSeconds;
  const ping = keepaliveSeconds > 0 ? setInterval(() => ws.ping(), keepaliveSeconds * 1000) : undefined;
  ws.on('close', () => { if (ping) clearInterval(ping); current?.abort(); });

  ws.on('message', (data, binary) => {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
    chain = chain.then(() => (binary ? undefined : runTurn(ws, text)));
  });

  async function runTurn(sock: WebSocket, text: string): Promise<void> {
    // The upgrade was authorized once; a session revoked or expired since then
    // must not keep driving turns over the already-open socket.
    const sid = req.headers[SESSION_ID_HEADER];
    if (typeof sid === 'string' && sid && deps.sessionAlive && !deps.sessionAlive(sid)) {
      sock.send(errorEvent(401, 'session token revoked or expired', 'invalid_api_key', 'authentication_error'));
      sock.close(4401, 'session ended');
      return;
    }
    let msg: any;
    try { msg = JSON.parse(text); } catch {
      sock.send(errorEvent(400, 'invalid JSON message'));
      return;
    }
    const norm = normalizeWsRequest(msg, state);
    if (norm.error) {
      sock.send(errorEvent(norm.error.status, norm.error.message, norm.error.code));
      return;
    }
    if (norm.prewarm) {
      state.lastRequest = norm.body;
      state.lastOutput = [];
      for (const f of prewarmFrames(norm.body.model)) sock.send(f);
      try { state.lastResponseId = JSON.parse(prewarmFrames(norm.body.model)[1]).response.id; } catch {}
      return;
    }
    const body = norm.body;
    websocketStats.responsesTurns++;
    current = new AbortController();
    let res: Response;
    try {
      res = await fetch(`${deps.selfUrl()}/v1/responses`, {
        method: 'POST',
        headers: { ...fwd, 'content-type': 'application/json', accept: 'text/event-stream', [INTERNAL_HEADER]: INTERNAL_TOKEN },
        body: JSON.stringify(body),
        signal: current.signal,
      });
    } catch (e: any) {
      sock.send(errorEvent(502, `upstream request failed: ${e?.message || e}`, undefined, 'server_error'));
      return;
    }
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      let err: any = { type: 'upstream_error', message: errText.slice(0, 2000) };
      try { const j = JSON.parse(errText); err = j.error && typeof j.error === 'object' ? j.error : { type: 'upstream_error', message: String(j.error ?? errText) }; } catch {}
      sock.send(JSON.stringify({ type: 'error', status: res.status, error: err, headers: {} }));
      return;
    }
    const outputs: any[] = [];
    let completed: any;
    let pending = '';
    const decoder = new TextDecoder();
    const handleBlock = (block: string) => {
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') return;
      sock.send(data);
      try {
        const ev = JSON.parse(data);
        if (ev?.type === 'response.output_item.done' && ev.item) outputs.push(ev.item);
        if (ev?.type === 'response.completed' || ev?.type === 'response.done') completed = ev.response;
      } catch {}
    };
    try {
      const reader = res.body.getReader();
      for (;;) {
        if (!isOpen()) { current.abort(); break; }
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx: number;
        while ((idx = pending.indexOf('\n\n')) >= 0) {
          handleBlock(pending.slice(0, idx));
          pending = pending.slice(idx + 2);
        }
      }
      if (pending.trim()) handleBlock(pending);
    } catch (e: any) {
      if (isOpen()) sock.send(errorEvent(502, `stream interrupted: ${e?.message || e}`, undefined, 'server_error'));
      return;
    }
    state.lastRequest = body;
    state.lastOutput = Array.isArray(completed?.output) && completed.output.length ? completed.output : outputs;
    state.lastResponseId = completed?.id;
  }
}
