#!/usr/bin/env node
// Live harness × backend matrix against the running ASX gateway.
// Usage: node scripts/live-matrix.mjs
import fs from 'node:fs';
import path from 'node:path';

const GW = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const PROMPT = 'Reply with the single word PONG and nothing else.';
const TIMEOUT_MS = Number(process.env.ASX_MATRIX_TIMEOUT_MS || 90_000);

const BACKENDS = [
  { provider: 'claude', account: 'ed.claude', model: 'ed.claude Claude Sonnet 5', fallback: { account: 'kj.claude', model: 'kj.claude Claude Sonnet 5' } },
  { provider: 'codex', account: 'ef.codex', model: 'ef.codex GPT 5.6 Sol' },
  { provider: 'zai', account: 'p.zai', model: 'p.zai GLM5.3 Flash' },
  { provider: 'grok', account: 'p.grok', model: 'p.grok Grok 4.5' },
  { provider: 'cursor', account: 'p.cursor', model: 'p.cursor Composer 2.5' },
  { provider: 'devin', account: 'p.devin', model: 'p.devin SWE 1.6 Fast' },
];

/** Harness request shapes the real CLIs send. */
const HARNESSES = [
  {
    id: 'claude',
    path: '/v1/messages',
    extra: ['count_tokens'],
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: (model) => ({
      model, stream: true, max_tokens: 32,
      messages: [{ role: 'user', content: PROMPT }],
    }),
  },
  {
    id: 'codex',
    path: '/v1/responses',
    extra: ['nonstream'],
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', originator: 'codex_cli_rs' },
    body: (model) => ({
      model, stream: true, store: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] }],
    }),
  },
  {
    id: 'grok',
    path: '/v1/chat/completions',
    extra: ['nonstream'],
    headers: { 'content-type': 'application/json' },
    body: (model) => ({
      model, stream: true, max_tokens: 32,
      messages: [{ role: 'user', content: PROMPT }],
    }),
  },
  {
    id: 'cursor',
    path: '/v1/chat/completions',
    extra: ['messages'],
    headers: { 'content-type': 'application/json', 'user-agent': 'cursor-agent-local' },
    body: (model) => ({
      model, stream: true, max_tokens: 32,
      messages: [{ role: 'user', content: PROMPT }],
    }),
  },
  {
    id: 'devin',
    path: '/exa.api_server_pb.ApiServerService/GetChatMessage',
    extra: ['status', 'models'],
    headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
    body: (model) => ({
      modelOrAlias: { model },
      messages: [{ role: 'user', content: PROMPT }],
    }),
  },
];

function extractText(raw, harness) {
  if (!raw) return '';
  if (harness === 'devin') {
    try {
      const j = JSON.parse(raw);
      const t = j.deltaTokens || j.deltaText || j.message?.content || j.text || '';
      if (t) return String(t);
      if (j.finishReason === 'error' || j.stopReason === 'error') return `[error] ${raw.slice(0, 200)}`;
      return '';
    } catch {
      return raw;
    }
  }
  const parts = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j;
    try { j = JSON.parse(payload); } catch { continue; }
    if (typeof j.delta === 'string') parts.push(j.delta);
    const ch = j.choices?.[0];
    if (typeof ch?.delta?.content === 'string') parts.push(ch.delta.content);
    if (typeof ch?.delta?.reasoning_content === 'string') parts.push(ch.delta.reasoning_content);
    if (typeof ch?.message?.content === 'string') parts.push(ch.message.content);
    if (typeof ch?.message?.reasoning_content === 'string') parts.push(ch.message.reasoning_content);
    if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta' && j.delta.text) parts.push(j.delta.text);
    if (j.type === 'content_block_start' && j.content_block?.type === 'text' && j.content_block.text) parts.push(j.content_block.text);
    if (typeof j.deltaTokens === 'string') parts.push(j.deltaTokens);
    if (typeof j.deltaText === 'string') parts.push(j.deltaText);
  }
  if (parts.length) return parts.join('');
  try {
    const j = JSON.parse(raw);
    if (typeof j.content === 'string') return j.content;
    if (Array.isArray(j.content)) return j.content.map((b) => b.text || '').join('');
    if (typeof j.choices?.[0]?.message?.content === 'string') return j.choices[0].message.content;
    if (typeof j.output_text === 'string') return j.output_text;
    if (typeof j.text === 'string') return j.text;
    if (typeof j.error === 'string') return `[error] ${j.error}`;
    if (j.error?.message) return `[error] ${j.error.message}`;
  } catch {}
  return raw.slice(0, 400);
}

function verdict(status, text, raw, { requirePong = true } = {}) {
  const t = (text || '').trim();
  const low = t.toLowerCase();
  if (status === 401) return { ok: false, reason: 'no credential' };
  if (status >= 500) return { ok: false, reason: `http ${status}` };
  if (/unable to get local issuer|certificate|econnrefused|enotfound/i.test(raw)) {
    return { ok: false, reason: 'tls/network' };
  }
  if (/usage_limit_reached|resource_exhausted|quota/i.test(`${t}\n${raw}`)) {
    return { ok: false, reason: t.slice(0, 220) || raw.slice(0, 220) };
  }
  if (/\[asx-gateway\]|\[asx-proxy\]/.test(t) || /\[error\]/.test(low)) {
    return { ok: false, reason: t.slice(0, 220) };
  }
  if (status === 200 && /pong/i.test(t)) return { ok: true, reason: 'pong' };
  if (status === 200 && !requirePong && t.length >= 1 && !/endpoint not found/i.test(t) && !/"content":""/.test(t)) {
    return { ok: true, reason: `text:${t.slice(0, 80).replace(/\s+/g, ' ')}` };
  }
  return { ok: false, reason: `empty/unusable http=${status} body=${raw.slice(0, 160)}` };
}

async function fetchText(url, init) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const raw = await res.text();
    return { status: res.status, raw };
  } catch (e) {
    return { status: 0, raw: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

async function runPrimary(h, b) {
  const headers = { ...h.headers, 'x-asx-profile': b.account };
  const { status, raw } = await fetchText(`${GW}${h.path}`, {
    method: 'POST', headers, body: JSON.stringify(h.body(b.model)),
  });
  const text = extractText(raw, h.id);
  const v = verdict(status, text, raw, { requirePong: true });
  return {
    harness: h.id, backend: b.provider, account: b.account, model: b.model,
    path: h.path, extra: 'stream', status, ok: v.ok, reason: v.reason,
    preview: (text || raw).slice(0, 180).replace(/\s+/g, ' '),
  };
}

function shouldRetry(row) {
  const blob = `${row.reason}\n${row.preview}`;
  return row.status === 429 || /rate.?limit|overloaded|try again|too many requests/i.test(blob);
}

function shouldFallback(row) {
  return row.status === 429 || /usage_limit_reached|rate.?limit/i.test(`${row.reason}\n${row.preview}`);
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function runExtra(h, b, extra) {
  const headers = { ...h.headers, 'x-asx-profile': b.account };
  if (extra === 'count_tokens') {
    const { status, raw } = await fetchText(`${GW}/v1/messages/count_tokens`, {
      method: 'POST', headers,
      body: JSON.stringify({ model: b.model, messages: [{ role: 'user', content: PROMPT }] }),
    });
    let n = 0;
    try { n = JSON.parse(raw).input_tokens || 0; } catch {}
    return {
      harness: h.id, backend: b.provider, account: b.account, model: b.model,
      path: '/v1/messages/count_tokens', extra, status,
      ok: status === 200 && n > 0, reason: status === 200 ? `input_tokens=${n}` : raw.slice(0, 160),
      preview: raw.slice(0, 120),
    };
  }
  if (extra === 'nonstream') {
    const body = h.body(b.model);
    body.stream = false;
    const { status, raw } = await fetchText(`${GW}${h.path}`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    const text = extractText(raw, h.id);
    const v = verdict(status, text, raw);
    return {
      harness: h.id, backend: b.provider, account: b.account, model: b.model,
      path: h.path, extra, status, ok: v.ok, reason: v.reason,
      preview: (text || raw).slice(0, 180).replace(/\s+/g, ' '),
    };
  }
  if (extra === 'messages') {
    const { status, raw } = await fetchText(`${GW}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-asx-profile': b.account },
      body: JSON.stringify({
        model: b.model, stream: true, max_tokens: 32,
        messages: [{ role: 'user', content: PROMPT }],
      }),
    });
    const text = extractText(raw, 'claude');
    const v = verdict(status, text, raw);
    return {
      harness: h.id, backend: b.provider, account: b.account, model: b.model,
      path: '/v1/messages', extra, status, ok: v.ok, reason: v.reason,
      preview: (text || raw).slice(0, 180).replace(/\s+/g, ' '),
    };
  }
  if (extra === 'status') {
    const { status, raw } = await fetchText(`${GW}/exa.seat_management_pb.SeatManagementService/GetUserStatus`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    let ok = false;
    try { ok = JSON.parse(raw)?.userStatus?.canUseCli === true; } catch {}
    return {
      harness: h.id, backend: b.provider, account: b.account, model: b.model,
      path: '/exa.../GetUserStatus', extra, status, ok: status === 200 && ok,
      reason: ok ? 'canUseCli' : raw.slice(0, 160), preview: raw.slice(0, 120),
    };
  }
  if (extra === 'models') {
    const { status, raw } = await fetchText(`${GW}/exa.api_server_pb.ApiServerService/GetCliModelConfigs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    let n = 0;
    try { n = (JSON.parse(raw).clientModelConfigs || []).length; } catch {}
    return {
      harness: h.id, backend: b.provider, account: b.account, model: b.model,
      path: '/exa.../GetCliModelConfigs', extra, status,
      ok: status === 200 && n > 0, reason: `models=${n}`, preview: raw.slice(0, 120),
    };
  }
  throw new Error(`unknown extra ${extra}`);
}

async function runOnce(kind, h, b, extra) {
  return kind === 'primary' ? runPrimary(h, b) : runExtra(h, b, extra);
}

async function runCell(kind, h, b, extra) {
  let row = await runOnce(kind, h, b, extra);
  for (let i = 0; i < 3 && !row.ok && shouldRetry(row); i++) {
    await sleep(4000 * (i + 1));
    row = await runOnce(kind, h, b, extra);
    row.retries = i + 1;
  }
  if (!row.ok && b.fallback && shouldFallback(row)) {
    const fb = { ...b, account: b.fallback.account, model: b.fallback.model };
    const alt = await runOnce(kind, h, fb, extra);
    if (alt.ok) {
      alt.fallbackFrom = `${b.account} -> ${fb.account}`;
      return alt;
    }
    row.fallbackTried = fb.account;
  }
  return row;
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
      process.stdout.write(`${h.id} × ${b.provider} ... `);
      const primary = await runCell('primary', h, b);
      rows.push(primary);
      console.log(primary.ok ? `ok (${primary.reason})` : `FAIL ${primary.reason}`);
      for (const extra of h.extra) {
        process.stdout.write(`  +${extra} ... `);
        const r = await runCell('extra', h, b, extra);
        rows.push(r);
        console.log(r.ok ? `ok (${r.reason})` : `FAIL ${r.reason}`);
      }
      await sleep(400);
    }
  }
  const out = path.resolve('docs/matrix-live-results.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), gw: GW, rows }, null, 2));
  const fail = rows.filter((r) => !r.ok);
  console.log(`\n${rows.length - fail.length}/${rows.length} passed, ${fail.length} failed`);
  console.log(`wrote ${out}`);
  process.exit(fail.length ? 1 : 0);
}

main();
