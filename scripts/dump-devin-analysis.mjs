#!/usr/bin/env node
// Intercept Devin GetChatMessage and dump request/response proto fields
// while running a project-analysis prompt.
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { decodeFields } from '../src/proxy/adapters/cursor-proto.ts';
import { protoChatToJson, parseDevinRequestBody } from '../src/gateway/devin-rpc.ts';
import { planHostAgentLaunch } from '../src/gateway/launch.ts';
import { listAccounts } from '../src/storage/account-store.ts';

const GW = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const PROMPT = process.argv[2] || '이 프로젝트에 대해서 분석하세요.';
const outDir = fs.mkdtempSync('/tmp/asx-devin-analysis-');

function walk(buf, prefix = '', depth = 0) {
  const rows = [];
  if (depth > 4) return rows;
  for (const f of decodeFields(buf)) {
    if (f.wire === 2 && f.value instanceof Uint8Array) {
      const text = new TextDecoder().decode(f.value);
      const printable = /^[\x09\x0a\x0d\x20-\x7e가-힣]+$/.test(text) && text.length < 160;
      rows.push(`${prefix}f${f.field} len ${f.value.length}${printable ? ` ${JSON.stringify(text)}` : ''}`);
      if (!printable && f.value.length < 8000) {
        try { rows.push(...walk(f.value, `${prefix}  `, depth + 1)); } catch {}
      }
    } else if (f.wire === 0) {
      rows.push(`${prefix}f${f.field} var ${f.value}`);
    } else {
      rows.push(`${prefix}f${f.field} w${f.wire}`);
    }
  }
  return rows;
}

function unwrap(raw) {
  if (raw.length >= 5 && raw[0] <= 2) {
    const len = (raw[1] << 24) | (raw[2] << 16) | (raw[3] << 8) | raw[4];
    if (len > 0 && len <= raw.length - 5) return raw.subarray(5, 5 + len);
  }
  return raw;
}

const chats = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const rec = { url: req.url, ct: req.headers['content-type'], n: raw.length };
  if (String(req.url || '').includes('GetChatMessage')) {
    const payload = unwrap(raw);
    rec.parsed = protoChatToJson(raw);
    rec.bodyKeys = Object.keys(parseDevinRequestBody(raw, String(req.headers['content-type'] || '')));
    rec.reqTree = walk(payload).slice(0, 120);
    rec.topFields = decodeFields(payload).map((f) => `${f.field}/${f.wire}`);
    fs.writeFileSync(`${outDir}/req-${chats.length}.bin`, raw);
  }
  try {
    const up = await fetch(`${GW}${req.url}`, {
      method: req.method,
      headers: {
        'content-type': String(req.headers['content-type'] || 'application/proto'),
        'connect-protocol-version': '1',
      },
      body: raw.length ? raw : undefined,
    });
    const buf = Buffer.from(await up.arrayBuffer());
    rec.status = up.status;
    rec.respN = buf.length;
    rec.respCt = up.headers.get('content-type');
    if (String(req.url || '').includes('GetChatMessage')) {
      rec.respFrames = [];
      let o = 0;
      while (o + 5 <= buf.length) {
        const flag = buf[o];
        const len = (buf[o + 1] << 24) | (buf[o + 2] << 16) | (buf[o + 3] << 8) | buf[o + 4];
        const payload = buf.subarray(o + 5, o + 5 + len);
        o += 5 + len;
        if (flag === 2) {
          rec.respFrames.push({ flag, json: payload.toString('utf8').slice(0, 200) });
        } else {
          rec.respFrames.push({ flag, n: payload.length, tree: walk(payload).slice(0, 40) });
        }
      }
      chats.push(rec);
      fs.writeFileSync(`${outDir}/resp-${chats.length - 1}.bin`, buf);
    }
    res.writeHead(up.status, { 'content-type': rec.respCt || 'application/proto' });
    res.end(buf);
  } catch (e) {
    rec.err = e.message;
    if (String(req.url || '').includes('GetChatMessage')) chats.push(rec);
    res.writeHead(502);
    res.end();
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const acct = listAccounts().find((a) => a.provider === 'devin') || listAccounts()[0];
const plan = await planHostAgentLaunch(acct.name, 'devin', [], {
  gatewayUrl: `http://127.0.0.1:${port}`,
  installCursorAgentLocal: false,
});
const child = spawn(plan.command, [
  '-p', PROMPT,
  '--permission-mode', 'dangerous',
], { env: plan.env, stdio: ['ignore', 'pipe', 'pipe'], cwd: process.cwd() });
let out = '';
const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, 180_000);
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });
await new Promise((r) => child.on('close', r));
clearTimeout(timer);
console.log(JSON.stringify({
  out: out.replace(/\s+/g, ' ').slice(0, 1200),
  outDir,
  chats: chats.map((c) => ({
    n: c.n,
    bodyKeys: c.bodyKeys,
    parsedMsgs: c.parsed?.messages?.map((m) => `${m.role}:${String(m.content || '').slice(0, 80)}`),
    parsedModel: c.parsed?.model,
    parsedTools: c.parsed?.tools,
    topFields: c.topFields,
    reqTree: c.reqTree,
    respFrames: c.respFrames,
    err: c.err,
  })),
}, null, 2));
plan.cleanup();
server.close();
