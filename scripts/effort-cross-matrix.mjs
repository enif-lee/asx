#!/usr/bin/env node
// Live harness × backend × effort-spec check against the running gateway.
const GW = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const PROMPT = 'Reply with the single word PONG and nothing else.';
const TIMEOUT_MS = Number(process.env.ASX_MATRIX_TIMEOUT_MS || 45_000);

const BACKENDS = [
  { provider: 'devin', model: 'p.devin Grok 4.6' },
  { provider: 'devin', model: 'p.devin SWE 2' },
  { provider: 'devin', model: 'p.devin SWE 1.6 Fast' },
  { provider: 'grok', model: 'p.grok Grok 4.5' },
  { provider: 'zai', model: 'p.zai GLM5.3' },
  { provider: 'cursor', model: 'p.cursor Composer 2.5' },
];

const HARNESSES = [
  {
    id: 'claude',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    base: (model) => ({
      model, stream: true, max_tokens: 128,
      messages: [{ role: 'user', content: PROMPT }],
    }),
    withField: (model, effort) => ({
      model, stream: true, max_tokens: 128,
      output_config: { effort },
      messages: [{ role: 'user', content: PROMPT }],
    }),
    decorate: (model, effort) => `${model}-${effort}`,
  },
  {
    id: 'codex',
    path: '/v1/responses',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', originator: 'codex_cli_rs' },
    base: (model) => ({
      model, stream: true, store: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] }],
    }),
    withField: (model, effort) => ({
      model, stream: true, store: false, reasoning: { effort },
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] }],
    }),
    decorate: (model, effort) => `${model}-${effort}`,
  },
  {
    id: 'grok',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    base: (model) => ({
      model, stream: true, max_tokens: 128,
      messages: [{ role: 'user', content: PROMPT }],
    }),
    withField: (model, effort) => ({
      model, stream: true, max_tokens: 128, reasoning_effort: effort,
      messages: [{ role: 'user', content: PROMPT }],
    }),
    decorate: (model, effort) => `${model}-${effort}`,
  },
  {
    id: 'cursor',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'user-agent': 'cursor-agent-local' },
    base: (model) => ({
      model, stream: true, max_tokens: 128,
      messages: [{ role: 'user', content: PROMPT }],
    }),
    withField: (model, effort) => ({
      model, stream: true, max_tokens: 128, reasoning_effort: effort,
      messages: [{ role: 'user', content: PROMPT }],
    }),
    decorate: (model, effort) => `${model}[effort=${effort}]`,
  },
];

function extractText(raw, harness) {
  if (!raw) return '';
  const parts = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j;
    try { j = JSON.parse(payload); } catch { continue; }
    const ch = j.choices?.[0];
    if (typeof ch?.delta?.content === 'string') parts.push(ch.delta.content);
    if (typeof ch?.message?.content === 'string') parts.push(ch.message.content);
    if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta' && j.delta.text) parts.push(j.delta.text);
    if (j.type === 'response.output_text.delta' && j.delta) parts.push(j.delta);
    if (typeof j.deltaTokens === 'string') parts.push(j.deltaTokens);
  }
  if (parts.length) return parts.join('');
  try {
    const j = JSON.parse(raw);
    if (typeof j.error === 'string') return `[error] ${j.error}`;
    if (j.error?.message) return `[error] ${j.error.message}`;
    if (typeof j.choices?.[0]?.message?.content === 'string') return j.choices[0].message.content;
    if (Array.isArray(j.output)) {
      return j.output.flatMap((o) => (o.content || []).map((c) => c.text || '')).join('');
    }
  } catch {}
  return raw.slice(0, 400);
}

function judge(status, text, raw) {
  const t = (text || '').trim();
  if (status === 401) return { ok: false, reason: 'no credential' };
  if (/permission_denied|resource_exhausted|\[asx-proxy\]|\[asx-gateway\]/i.test(`${t}\n${raw}`)) {
    return { ok: false, reason: t.slice(0, 200) || raw.slice(0, 200) };
  }
  if (status === 200 && /pong/i.test(t)) return { ok: true, reason: 'pong' };
  if (status !== 200) return { ok: false, reason: `http ${status} ${t.slice(0, 120)}` };
  return { ok: false, reason: `no pong: ${t.slice(0, 160) || raw.slice(0, 160)}` };
}

async function fetchText(url, init) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    return { status: res.status, raw: await res.text() };
  } catch (e) {
    return { status: 0, raw: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

async function hit(h, model, spec, body) {
  const { status, raw } = await fetchText(`${GW}${h.path}`, {
    method: 'POST', headers: h.headers, body: JSON.stringify(body),
  });
  const text = extractText(raw, h.id);
  const v = judge(status, text, raw);
  return { harness: h.id, model, spec, status, ok: v.ok, reason: v.reason };
}

async function main() {
  const health = await fetchText(`${GW}/healthz`, { method: 'GET' });
  if (health.status !== 200) {
    console.error('gateway down', health);
    process.exit(2);
  }
  const rows = [];
  for (const b of BACKENDS) {
    for (const h of HARNESSES) {
      const jobs = [
        ['default', h.base(b.model)],
        ['field-low', h.withField(b.model, 'low')],
        ['field-high', h.withField(b.model, 'high')],
        ['deco-low', h.base(h.decorate(b.model, 'low'))],
        ['deco-high', h.base(h.decorate(b.model, 'high'))],
      ];
      for (const [spec, body] of jobs) {
        const row = await hit(h, b.model, spec, body);
        rows.push(row);
        console.log(`${row.ok ? 'ok' : 'FAIL'}\t${h.id}\t${spec}\t${b.model}\t${row.reason}`);
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
  const fail = rows.filter((r) => !r.ok);
  console.log(`\n${rows.length - fail.length}/${rows.length} passed, ${fail.length} failed`);
  process.exit(fail.length ? 1 : 0);
}

main();
