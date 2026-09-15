#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { decodeFields, fieldString } from '../src/proxy/adapters/cursor-proto.ts';
import { protoChatToJson } from '../src/gateway/devin-rpc.ts';
import { planHostAgentLaunch } from '../src/gateway/launch.ts';
import { listAccounts } from '../src/storage/account-store.ts';

const GW = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const outDir = fs.mkdtempSync('/tmp/asx-devin-chat-');

function walk(buf, prefix = '') {
  const rows = [];
  for (const f of decodeFields(buf)) {
    if (f.wire === 2 && f.value instanceof Uint8Array) {
      const text = new TextDecoder().decode(f.value);
      const printable = /^[\x09\x0a\x0d\x20-\x7e]+$/.test(text) && text.length < 120;
      rows.push(`${prefix}f${f.field} len ${f.value.length}${printable ? ` ${JSON.stringify(text)}` : ''}`);
      if (!printable && f.value.length < 4000) {
        try { rows.push(...walk(f.value, prefix + '  ')); } catch {}
      }
    } else if (f.wire === 0) {
      rows.push(`${prefix}f${f.field} var ${f.value}`);
    } else {
      rows.push(`${prefix}f${f.field} w${f.wire}`);
    }
  }
  return rows;
}

const hits = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const rec = { url: req.url, ct: req.headers['content-type'], n: raw.length };
  if (String(req.url || '').includes('GetChatMessage')) {
    fs.writeFileSync(`${outDir}/chat.bin`, raw);
    rec.parsed = protoChatToJson(raw);
    rec.tree = walk(raw).slice(0, 80);
  }
  hits.push(rec);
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
    res.writeHead(up.status, { 'content-type': rec.respCt || 'application/proto' });
    res.end(buf);
  } catch (e) {
    rec.err = e.message;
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
  '-p', 'Reply with the single word PONG and nothing else.',
  '--model', 'p.devin-claude-opus-5',
  '--permission-mode', 'dangerous',
], { env: plan.env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, 45_000);
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });
await new Promise((r) => child.on('close', r));
clearTimeout(timer);
console.log(JSON.stringify({
  out: out.replace(/\s+/g, ' ').slice(0, 400),
  outDir,
  hits: hits.filter((h) => /Chat|Assign|Model/.test(h.url || '')),
}, null, 2));
plan.cleanup();
server.close();
