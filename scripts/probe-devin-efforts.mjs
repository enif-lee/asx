#!/usr/bin/env node
// Direct upstream probe of Devin GetChatMessage — bypasses the proxy's effort
// snapping so we learn exactly which wire ids the account can call.
// Usage: node scripts/probe-devin-efforts.mjs [model ...]
import { execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';

const SERVER = process.env.DEVIN_SERVER || 'https://server.codeium.com';
const PATH = '/exa.api_server_pb.ApiServerService/GetChatMessage';
const TIMEOUT = 60_000;

// --- minimal protobuf writer (mirrors cursor-proto.ts) ---
function v(n) {
  const out = [];
  n = Number(n);
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
  out.push(n);
  return Uint8Array.from(out);
}
function tag(field, wire) { return v((field << 3) | wire); }
function encStr(field, s) { const b = new TextEncoder().encode(s); return concat(tag(field, 2), v(b.length), b); }
function encVar(field, n) { return concat(tag(field, 0), v(n)); }
function encMsg(field, m) { return concat(tag(field, 2), v(m.length), m); }
function encF64(field, x) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x, true); return concat(tag(field, 1), b); }
function concat(...parts) {
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function frame(msg) {
  const gz = zlib.gzipSync(msg);
  const h = new Uint8Array(5);
  h[0] = 0x01;
  new DataView(h.buffer).setUint32(1, gz.length);
  return concat(h, gz);
}

function cred() {
  const raw = execFileSync('docker', ['exec', 'asx-vault', 'cat', '/home/personal.devin/.local/share/devin/credentials.toml'], { encoding: 'utf8' });
  const key = raw.match(/windsurf_api_key\s*=\s*"([^"]+)"/)?.[1];
  const url = raw.match(/api_server_url\s*=\s*"([^"]+)"/)?.[1];
  if (!key) throw new Error('no windsurf_api_key in vault credential');
  return { key, url: url || SERVER };
}

function requestBody(apiKey, model, prompt) {
  const meta = concat(
    encStr(1, 'devin-cli'), encStr(2, '3000.10.21'), encStr(3, apiKey),
    encStr(4, 'en'), encStr(5, 'darwin'), encStr(7, '3000.10.21'),
    encStr(12, 'chisel'), encStr(28, 'chisel'),
  );
  const session = randomUUID();
  const msg = concat(encStr(1, randomUUID()), encVar(2, 1), encStr(3, prompt));
  const completion = concat(encVar(1, 1), encVar(2, 512), encVar(3, 400), encF64(5, 1.0), encVar(7, 40), encF64(8, 0.95));
  return frame(concat(
    encMsg(1, meta), encStr(2, ''), encMsg(3, msg),
    encVar(7, 5), encMsg(8, completion),
    encMsg(15, concat(encStr(1, session), encVar(2, 1), encVar(3, 4))),
    encStr(16, session), encVar(20, 1), encStr(21, model),
  ));
}

async function hit(apiKey, base, model) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT);
  try {
    const res = await fetch(`${base}${PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/connect+proto',
        'Connect-Protocol-Version': '1',
        'Connect-Accept-Encoding': 'identity',
        'User-Agent': 'asx-devin-probe/0.1',
      },
      body: requestBody(apiKey, model, 'Reply with exactly: PONG'),
      signal: ac.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    // Scan for flag-0x02 error frames and any PONG text.
    let off = 0, text = '', err = '';
    while (off + 5 <= buf.length) {
      const flag = buf[off];
      const len = buf.readUInt32BE(off + 1);
      const payload = buf.subarray(off + 5, off + 5 + len);
      if (payload.length < len) break;
      if (flag === 0x02) { try { err = JSON.parse(payload.toString()).error?.message || payload.toString(); } catch { err = payload.toString().slice(0, 120); } }
      else { const s = payload.toString('utf8'); if (/PONG/i.test(s)) text += s; }
      off += 5 + len;
    }
    if (err) return `ERR ${err.slice(0, 90)}`;
    if (/PONG/i.test(text)) return 'ok';
    return `?? http=${res.status} ${buf.toString('utf8').replace(/[^\x20-\x7e]/g, ' ').slice(0, 80)}`;
  } catch (e) {
    return `ERR ${e.message}`;
  } finally {
    clearTimeout(t);
  }
}

const { key, url } = await cred();
const bases = process.argv.slice(2);
const IDS = bases.length ? bases : [
  'swe-2', 'swe-1-7', 'swe-1-7-lightning', 'swe-1-6', 'swe-1-6-fast',
  'claude-sonnet-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-fable-5-1', 'claude-5-fable',
  'gpt-5-6-sol', 'gpt-5-6-terra', 'gpt-5-6-luna', 'gpt-5-5', 'gpt-5-4-mini', 'gpt-6-astra',
  'grok-4-6', 'grok-4-5', 'glm-5-3', 'glm-5-2', 'gemini-3-8-flash',
  'deepseek-v4-pro', 'kimi-k3', 'adaptive', 'fusion', 'swe-check', 'inkling', 'nemotron-3',
];
const EFFORTS = ['', '-low', '-medium', '-high', '-xhigh', '-max'];
for (const id of IDS) {
  const cells = [];
  for (const e of EFFORTS) {
    cells.push(`${e || 'bare'}:${await hit(key, url, id + e)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  console.log(`${id}\t${cells.join('  ')}`);
}
