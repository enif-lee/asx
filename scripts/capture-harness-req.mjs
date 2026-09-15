#!/usr/bin/env node
// MITM capture: run claude -p against the gateway through a local relay that
// dumps request bodies to /tmp, so we can see the exact request that fails.
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const GW = 'http://127.0.0.1:8080';
const dir = fs.mkdtempSync('/tmp/asx-cap-');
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
        headers: { 'content-type': req.headers['content-type'] || 'application/json', 'anthropic-version': '2023-06-01' },
        body: req.method === 'GET' ? undefined : raw,
      });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json' });
      const buf = Buffer.from(await up.arrayBuffer());
      fs.writeFileSync(file + '.resp', `${up.status}\n` + buf.toString('utf8').slice(0, 4000));
      res.end(buf);
    } catch (e) {
      res.writeHead(502).end(String(e));
    }
  });
});

await new Promise((r) => server.listen(0, r));
const port = server.address().port;
const { planHostAgentLaunch } = await import('../src/gateway/launch.ts');
const plan = await planHostAgentLaunch(process.argv[3] || 'p.devin', 'claude', [
  '-p', process.argv[2] || 'Use the Task tool exactly once: spawn a general-purpose subagent with the prompt "Reply with exactly: SUBAGENT_OK". Then reply with whatever it returned.',
], { gatewayUrl: GW, bypass: true });
plan.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
console.log('capture dir:', dir);
const child = spawn(plan.command, plan.args, { env: plan.env, cwd: plan.cwd, stdio: ['ignore', 'inherit', 'inherit'] });
child.on('close', (code) => { plan.cleanup(); server.close(); console.log('exit', code); process.exit(code ?? 0); });
setTimeout(() => { child.kill('SIGKILL'); }, 240_000);
