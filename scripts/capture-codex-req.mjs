#!/usr/bin/env node
// MITM capture for codex: dumps each request body the harness sends to the gateway.
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const GW = 'http://127.0.0.1:8080';
const dir = fs.mkdtempSync('/tmp/asx-codex-cap-');
let n = 0;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks);
    const file = `${dir}/req-${String(++n).padStart(2, '0')}-${(req.url || '/').replace(/[^a-z0-9]+/gi, '_')}.json`;
    fs.writeFileSync(file, raw);
    try {
      const up = await fetch(`${GW}${req.url}`, {
        method: req.method,
        headers: { 'content-type': req.headers['content-type'] || 'application/json' },
        body: req.method === 'GET' ? undefined : raw,
      });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json' });
      const buf = Buffer.from(await up.arrayBuffer());
      fs.writeFileSync(file + '.resp', `${up.status}\n` + buf.toString('utf8').slice(0, 2000));
      res.end(buf);
    } catch (e) {
      res.writeHead(502).end(String(e));
    }
  });
});

await new Promise((r) => server.listen(0, r));
const port = server.address().port;
const { planHostAgentLaunch } = await import('../src/gateway/launch.ts');
const model = process.argv[3] || 'p.cursor Grok 4.6';
const prompt = process.argv[2] || 'Read util.py, then run python3 test_app.py, then reply DONE.';
const plan = await planHostAgentLaunch(model, 'codex',
  ['exec', '--dangerously-bypass-approvals-and-sandbox', '-m', model, prompt],
  { gatewayUrl: GW, cwd: '/tmp/benchrepo' });
// Route codex's gateway traffic through the relay.
for (const k of Object.keys(plan.env)) {
  if (k.includes('BASE_URL') || k.includes('ENDPOINT') || k.includes('URL')) {
    if (String(plan.env[k]).startsWith(GW)) plan.env[k] = `http://127.0.0.1:${port}`;
  }
}
console.log('capture dir:', dir);
const child = spawn(plan.command, plan.args, { env: plan.env, cwd: plan.cwd, stdio: ['ignore', 'inherit', 'inherit'] });
child.on('close', (code) => { plan.cleanup(); server.close(); console.log('exit', code); process.exit(code ?? 0); });
setTimeout(() => { child.kill('SIGKILL'); }, 300_000);
