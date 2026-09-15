#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const { planHostAgentLaunch } = await import('../src/gateway/launch.ts');
const { listAccounts } = await import('../src/storage/account-store.ts');
const { virtualModelIdsForLaunch } = await import('../src/gateway/models.ts');

const accounts = listAccounts();
const acct = accounts.find((a) => a.provider === 'devin')
  || accounts.find((a) => a.provider === 'grok')
  || accounts[0];
const models = virtualModelIdsForLaunch(acct.name);
console.log(JSON.stringify({
  acct: acct.name,
  provider: acct.provider,
  sample: models.slice(0, 8),
}, null, 2));

const plan = await planHostAgentLaunch(acct.name, 'devin', [], {
  gatewayUrl: process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080',
  installCursorAgentLocal: false,
});

function run(args, timeoutMs = 25_000) {
  return new Promise((resolve) => {
    const child = spawn(plan.command, args, { env: plan.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const t = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out: out.replace(/\s+/g, ' ').slice(0, 2500) });
    });
  });
}

const cred = path.join(plan.env.XDG_DATA_HOME, 'devin', 'credentials.toml');
console.log(JSON.stringify({
  XDG: plan.env.XDG_DATA_HOME,
  WINDSURF: plan.env.WINDSURF_API_SERVER_URL,
  cred: fs.existsSync(cred),
}, null, 2));

console.log('MODELS', await run(['models', 'list']));
console.log('PONG_NO_MODEL', await run([
  '-p', 'Reply with the single word PONG and nothing else.',
  '--permission-mode', 'dangerous',
], 90_000));

const candidates = [
  models.find((id) => id.startsWith(acct.name)),
  'adaptive',
  'swe-2-high',
  'grok-4-6',
  'opus',
].filter(Boolean);
for (const m of candidates) {
  console.log(`TRY ${m}`, await run([
    '-p', 'Reply with the single word PONG and nothing else.',
    '--model', m,
    '--permission-mode', 'dangerous',
  ], 45_000));
}

plan.cleanup();
