#!/usr/bin/env node
// Dump Devin CLI RPC calls (path, content-type, body kind) then proxy to the gateway.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { planHostAgentLaunch } from '../src/gateway/launch.ts';
import { listAccounts } from '../src/storage/account-store.ts';

const GW = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const hits = [];

function summarize(buf, ct) {
  if (!buf.length) return { kind: 'empty', n: 0 };
  if (/json/i.test(ct)) {
    try { return { kind: 'json', n: buf.length, keys: Object.keys(JSON.parse(buf.toString('utf8') || '{}')) }; }
    catch { return { kind: 'json-bad', n: buf.length }; }
  }
  return { kind: 'bin', n: buf.length, hex: buf.subarray(0, 32).toString('hex') };
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const ct = String(req.headers['content-type'] || '');
  const accept = String(req.headers.accept || '');
  const rec = {
    method: req.method,
    url: req.url,
    ct,
    accept,
    connect: req.headers['connect-protocol-version'],
    body: summarize(raw, ct),
  };
  hits.push(rec);
  try {
    const up = await fetch(`${GW}${req.url}`, {
      method: req.method,
      headers: {
        'content-type': ct || 'application/json',
        accept,
        'connect-protocol-version': String(req.headers['connect-protocol-version'] || '1'),
      },
      body: raw.length ? raw : undefined,
    });
    const buf = Buffer.from(await up.arrayBuffer());
    rec.status = up.status;
    rec.respCt = up.headers.get('content-type');
    rec.resp = summarize(buf, rec.respCt || '');
    res.writeHead(up.status, { 'content-type': rec.respCt || 'application/json' });
    res.end(buf);
  } catch (e) {
    rec.err = e.message;
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const dumpUrl = `http://127.0.0.1:${port}`;

const acct = listAccounts().find((a) => a.provider === 'devin') || listAccounts()[0];
const plan = await planHostAgentLaunch(acct.name, 'devin', [], {
  gatewayUrl: dumpUrl,
  installCursorAgentLocal: false,
});

function run(args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const child = spawn(plan.command, args, { env: plan.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const t = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out: out.replace(/\s+/g, ' ').slice(0, 400) });
    });
  });
}

console.log('DUMP', dumpUrl);
console.log('MODELS', await run(['models', 'list'], 20_000));
console.log('PONG', await run([
  '-p', 'Reply with the single word PONG and nothing else.',
  '--permission-mode', 'dangerous',
], 60_000));
console.log('HITS');
for (const h of hits) console.log(JSON.stringify(h));
plan.cleanup();
server.close();
