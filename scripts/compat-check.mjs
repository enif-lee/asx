#!/usr/bin/env node
// CLIProxyAPI inference-surface compatibility check.
//
//   node scripts/compat-check.mjs [--base-url http://127.0.0.1:8080] [--key K]
//     [--model-claude M] [--model-codex M] [--model-gemini M] [--model-chat M]
//     [--only tag[,tag]] [--with-media] [--json]
//
// Calls every client-facing inference route CLIProxyAPI serves and checks the
// status, body shape and stream terminator. Run it against CLIProxyAPI too
// (--base-url http://127.0.0.1:8317) to get a baseline. Media cases cost
// real quota and only run with --with-media / --only media.
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt;
};
const flag = (name) => args.includes(`--${name}`);

const BASE = opt('base-url', 'http://127.0.0.1:8080').replace(/\/+$/, '');
const KEY = opt('key', process.env.ASX_GATEWAY_KEY || '');
const M = {
  claude: opt('model-claude', 'claude-sonnet-5'),
  codex: opt('model-codex', 'gpt-5.5'),
  gemini: opt('model-gemini', 'gemini-3.5-flash'),
  chat: opt('model-chat', 'gpt-5.5'),
};
const ONLY = (opt('only', '') || '').split(',').filter(Boolean);
const WITH_MEDIA = flag('with-media') || ONLY.includes('media');
const JSON_OUT = flag('json');

const authHeaders = () => (KEY ? { authorization: `Bearer ${KEY}` } : {});
const user = (text) => [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }];
const SAY = 'Reply with the single word: pong';

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

const cases = [
  // models
  { id: 'models.openai', tag: 'models', method: 'GET', path: '/v1/models', shape: ['object', 'data.0.id'] },
  { id: 'models.anthropic-header', tag: 'models', method: 'GET', path: '/v1/models', headers: { 'anthropic-version': '2023-06-01' }, shape: ['data.0.id', 'has_more'] },
  { id: 'models.claude-cli-ua', tag: 'models', method: 'GET', path: '/v1/models', headers: { 'user-agent': 'claude-cli/2.1.0 (external, cli)' }, shape: ['data.0.id', 'first_id', 'last_id'] },
  { id: 'models.codex-catalog', tag: 'models', method: 'GET', path: '/v1/models?client_version=0.155.0', shape: ['models.0.slug'] },
  { id: 'models.gemini-list', tag: 'models', method: 'GET', path: '/v1beta/models', shape: ['models.0.name'] },
  { id: 'models.gemini-get', tag: 'models', method: 'GET', path: () => `/v1beta/models/${encodeURIComponent(M.gemini)}`, shape: ['name'] },
  { id: 'models.gemini-get-404', tag: 'models', method: 'GET', path: '/v1beta/models/no-such-model-xyz', status: 404 },
  // chat
  { id: 'chat.stream', tag: 'chat', method: 'POST', path: '/v1/chat/completions', body: () => ({ model: M.chat, stream: true, messages: [{ role: 'user', content: SAY }] }), stream: 'data: [DONE]' },
  { id: 'chat.nonstream', tag: 'chat', method: 'POST', path: '/v1/chat/completions', body: () => ({ model: M.chat, stream: false, messages: [{ role: 'user', content: SAY }] }), shape: ['choices.0.message'] },
  { id: 'completions', tag: 'chat', method: 'POST', path: '/v1/completions', body: () => ({ model: M.chat, prompt: SAY, max_tokens: 16 }), okOnly: true },
  // messages
  { id: 'messages.stream', tag: 'messages', method: 'POST', path: '/v1/messages', headers: { 'anthropic-version': '2023-06-01' }, body: () => ({ model: M.claude, stream: true, max_tokens: 64, messages: [{ role: 'user', content: SAY }] }), stream: 'event: message_stop' },
  { id: 'messages.nonstream', tag: 'messages', method: 'POST', path: '/v1/messages', headers: { 'anthropic-version': '2023-06-01' }, body: () => ({ model: M.claude, max_tokens: 64, messages: [{ role: 'user', content: SAY }] }), shape: ['content', 'role'] },
  { id: 'messages.count_tokens', tag: 'messages', method: 'POST', path: '/v1/messages/count_tokens', headers: { 'anthropic-version': '2023-06-01' }, body: () => ({ model: M.claude, messages: [{ role: 'user', content: SAY }] }), shape: ['input_tokens'] },
  // responses
  { id: 'responses.stream', tag: 'responses', method: 'POST', path: '/v1/responses', body: () => ({ model: M.codex, stream: true, input: user(SAY) }), stream: 'response.completed' },
  { id: 'responses.nonstream', tag: 'responses', method: 'POST', path: '/v1/responses', body: () => ({ model: M.codex, stream: false, input: user(SAY) }), shape: ['output'] },
  { id: 'responses.compact.codex', tag: 'responses', method: 'POST', path: '/v1/responses/compact', body: () => ({ model: M.codex, input: user('We decided to name the project Falcon.') }), shape: ['output.0.type'] },
  { id: 'responses.compact.claude', tag: 'responses', method: 'POST', path: '/v1/responses/compact', body: () => ({ model: M.claude, input: user('We decided to name the project Falcon.') }), shape: ['output.0.encrypted_content'] },
  { id: 'backend-api.responses', tag: 'responses', method: 'POST', path: '/backend-api/codex/responses', body: () => ({ model: M.codex, stream: true, input: user(SAY) }), stream: 'response.completed' },
  { id: 'backend-api.compact', tag: 'responses', method: 'POST', path: '/backend-api/codex/responses/compact', body: () => ({ model: M.codex, input: user('Remember: Falcon.') }), shape: ['output'] },
  // gemini
  { id: 'gemini.generate', tag: 'gemini', method: 'POST', path: () => `/v1beta/models/${encodeURIComponent(M.gemini)}:generateContent`, body: () => ({ contents: [{ role: 'user', parts: [{ text: SAY }] }] }), shape: ['candidates.0.content'] },
  { id: 'gemini.stream-sse', tag: 'gemini', method: 'POST', path: () => `/v1beta/models/${encodeURIComponent(M.gemini)}:streamGenerateContent?alt=sse`, body: () => ({ contents: [{ role: 'user', parts: [{ text: SAY }] }] }), stream: 'data:' },
  { id: 'gemini.stream-array', tag: 'gemini', method: 'POST', path: () => `/v1beta/models/${encodeURIComponent(M.gemini)}:streamGenerateContent`, body: () => ({ contents: [{ role: 'user', parts: [{ text: SAY }] }] }), shape: ['0.candidates'] },
  { id: 'gemini.countTokens', tag: 'gemini', method: 'POST', path: () => `/v1beta/models/${encodeURIComponent(M.gemini)}:countTokens`, body: () => ({ contents: [{ role: 'user', parts: [{ text: SAY }] }] }), shape: ['totalTokens'] },
  // naming
  { id: 'naming.paren-level', tag: 'naming', method: 'POST', path: '/v1/chat/completions', body: () => ({ model: `${M.chat}(low)`, messages: [{ role: 'user', content: SAY }] }), shape: ['choices.0.message'] },
  { id: 'naming.paren-budget', tag: 'naming', method: 'POST', path: '/v1/messages', headers: { 'anthropic-version': '2023-06-01' }, body: () => ({ model: `${M.claude}(2048)`, max_tokens: 4096, messages: [{ role: 'user', content: SAY }] }), shape: ['content'] },
  { id: 'naming.unknown', tag: 'naming', method: 'POST', path: '/v1/chat/completions', body: () => ({ model: 'no-such-model-xyz', messages: [{ role: 'user', content: SAY }] }), status: [400, 404], shape: ['error'] },
  // auth (only meaningful with --key)
  { id: 'auth.missing', tag: 'auth', needsKey: true, noAuth: true, method: 'GET', path: '/v1/models', status: 401 },
  { id: 'auth.x-api-key', tag: 'auth', needsKey: true, noAuth: true, method: 'GET', path: '/v1/models', headers: () => ({ 'x-api-key': KEY }), status: 200 },
  { id: 'auth.goog', tag: 'auth', needsKey: true, noAuth: true, method: 'GET', path: '/v1beta/models', headers: () => ({ 'x-goog-api-key': KEY }), status: 200 },
  { id: 'auth.query', tag: 'auth', needsKey: true, noAuth: true, method: 'GET', path: () => `/v1beta/models?key=${encodeURIComponent(KEY)}`, status: 200 },
  // websocket
  { id: 'ws.responses', tag: 'ws', ws: true },
  // media (real quota)
  { id: 'media.image', tag: 'media', media: true, method: 'POST', path: '/v1/images/generations', body: () => ({ model: 'gpt-image-2', prompt: 'a small red square on white', size: '1024x1024' }), shape: ['data.0'] },
  { id: 'media.realtime-secret', tag: 'media', media: true, method: 'POST', path: '/v1/realtime/client_secrets', body: () => ({ session: { model: 'gpt-realtime' } }), shape: ['value'] },
];

async function runHttp(c) {
  const path = typeof c.path === 'function' ? c.path() : c.path;
  const extra = typeof c.headers === 'function' ? c.headers() : (c.headers || {});
  const headers = { ...(c.noAuth ? {} : authHeaders()), ...extra };
  let body;
  if (c.body) { headers['content-type'] = 'application/json'; body = JSON.stringify(c.body()); }
  const res = await fetch(`${BASE}${path}`, { method: c.method, headers, body, signal: AbortSignal.timeout(180_000) });
  const text = await res.text();
  const wantStatus = c.status ?? 200;
  const statusOk = Array.isArray(wantStatus) ? wantStatus.includes(res.status) : res.status === wantStatus;
  if (!statusOk) return { ok: false, detail: `HTTP ${res.status}: ${text.slice(0, 160).replace(/\s+/g, ' ')}` };
  if (c.stream) {
    if (!text.includes(c.stream)) return { ok: false, detail: `missing stream marker ${c.stream}` };
    if (/\[asx-gateway\] backend .* error/.test(text)) return { ok: false, detail: text.match(/\[asx-gateway\][^"\\]*/)?.[0] };
    return { ok: true, detail: `${text.length}B` };
  }
  if (c.shape) {
    let j;
    try { j = JSON.parse(text.trim()); } catch { return { ok: false, detail: `non-JSON body: ${text.slice(0, 80)}` }; }
    const missing = c.shape.filter((p) => get(j, p) === undefined);
    if (missing.length) return { ok: false, detail: `missing ${missing.join(', ')}` };
    const errText = JSON.stringify(j).match(/\[asx-gateway\] backend [^"]*/)?.[0];
    if (errText && wantStatus === 200) return { ok: false, detail: errText };
  }
  return { ok: true, detail: `HTTP ${res.status}` };
}

async function runWs() {
  const url = `${BASE.replace(/^http/, 'ws')}/v1/responses${KEY ? `?key=${encodeURIComponent(KEY)}` : ''}`;
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { try { ws.close(); } catch {} resolve({ ok: false, detail: 'timeout' }); }, 180_000);
    let turns = 0;
    let turnText = '';
    ws.onerror = () => { clearTimeout(timer); resolve({ ok: false, detail: 'websocket error' }); };
    ws.onopen = () => ws.send(JSON.stringify({ type: 'response.create', model: M.codex, input: user('Remember the number 41.') }));
    ws.onmessage = (e) => {
      const ev = JSON.parse(String(e.data));
      if (ev.type === 'error') { clearTimeout(timer); ws.close(); resolve({ ok: false, detail: JSON.stringify(ev.error).slice(0, 160) }); return; }
      if (ev.type === 'response.output_text.delta') turnText += ev.delta || '';
      if (ev.type === 'response.output_item.done' && ev.item?.type === 'message') turnText += JSON.stringify(ev.item.content || '');
      if (ev.type !== 'response.completed') return;
      turns++;
      if (turns === 1) {
        turnText = '';
        ws.send(JSON.stringify({ type: 'response.create', previous_response_id: ev.response?.id, input: user('What number plus one? Digits only.') }));
      } else {
        clearTimeout(timer);
        ws.close();
        const text = turnText + JSON.stringify(ev.response?.output || '');
        resolve({ ok: /42/.test(text), detail: /42/.test(text) ? '2 turns, context kept' : `turn 2 lost context: ${text.slice(0, 120)}` });
      }
    };
  });
}

const selected = cases.filter((c) => (!ONLY.length || ONLY.includes(c.tag) || ONLY.includes(c.id))
  && (!c.needsKey || KEY)
  && (!c.media || WITH_MEDIA));
const results = [];
for (const c of selected) {
  const t0 = Date.now();
  let r;
  try { r = c.ws ? await runWs() : await runHttp(c); } catch (e) { r = { ok: false, detail: e?.message || String(e) }; }
  results.push({ id: c.id, tag: c.tag, status: r.ok ? 'PASS' : 'FAIL', detail: r.detail, ms: Date.now() - t0 });
  if (!JSON_OUT) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${c.id.padEnd(28)} ${String(Date.now() - t0).padStart(6)}ms  ${r.detail || ''}`);
}
const pass = results.filter((r) => r.status === 'PASS').length;
if (JSON_OUT) console.log(JSON.stringify({ base: BASE, models: M, pass, total: results.length, results }, null, 2));
else console.log(`\n${pass}/${results.length} passed against ${BASE}`);
process.exit(pass === results.length ? 0 : 1);
