#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

delete process.env.GROK_HOME;
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const exec = promisify(execFile);
const SECRET = `KIWI-${Date.now().toString(36)}`;

const { planHostAgentLaunch } = await import('../src/gateway/launch.ts');
const { virtualModelIdsForLaunch } = await import('../src/gateway/models.ts');
const { listAccounts } = await import('../src/storage/account-store.ts');

const acct = listAccounts().find((a) => a.provider === 'grok') || listAccounts()[0];
const model = virtualModelIdsForLaunch(acct.name).find((id) => id.startsWith(acct.name));
const plan = await planHostAgentLaunch(acct.name, 'grok', [], { gatewayUrl: 'http://127.0.0.1:8080' });
const home = plan.env.GROK_HOME;
const sess = path.join(home, 'sessions');
let sessionsLink = 'missing';
let sessionsTarget = null;
try {
  sessionsLink = String(fs.lstatSync(sess).isSymbolicLink());
  sessionsTarget = fs.readlinkSync(sess);
} catch {}
console.log(JSON.stringify({ acct: acct.name, model, home, sessionsLink, sessionsTarget }, null, 2));

function cap(args) {
  return exec(plan.command, args, { env: plan.env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 })
    .then((r) => ({ code: 0, out: `${r.stdout}\n${r.stderr}` }))
    .catch((e) => ({
      code: typeof e.code === 'number' ? e.code : 1,
      out: `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`,
    }));
}

const t1 = await cap(['-m', model, '-p', `Remember token ${SECRET}. Reply ACK only.`, '--output-format', 'json']);
const t2 = await cap(['-c', '-m', model, '-p', 'Reply with only the token I asked you to remember.', '--output-format', 'json']);
console.log('T1', t1.code, t1.out.slice(0, 400).replace(/\s+/g, ' '));
console.log('T2', t2.code, t2.out.slice(0, 400).replace(/\s+/g, ' '));
const recalled = t2.out.includes(SECRET);
const sid = (t1.out.match(/"sessionId"\s*:\s*"([^"]+)"/) || [])[1];
plan.cleanup();

const plan2 = await planHostAgentLaunch(acct.name, 'grok', [], { gatewayUrl: 'http://127.0.0.1:8080' });
const t4 = await exec(plan2.command, ['-c', '-m', model, '-p', 'Reply with only the token I asked you to remember.', '--output-format', 'json'], {
  env: plan2.env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
}).then((r) => ({ code: 0, out: `${r.stdout}\n${r.stderr}` })).catch((e) => ({
  code: typeof e.code === 'number' ? e.code : 1,
  out: `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`,
}));
const relaunch = t4.out.includes(SECRET);
console.log('T4 relaunch-c', t4.code, t4.out.slice(0, 300).replace(/\s+/g, ' '));

const t3 = await exec(plan2.command, [
  '-m', model, '-p',
  'Use your file tools to read package.json in the current directory. Reply with only the name field value.',
  '--output-format', 'json', '--max-turns', '8',
], { env: plan2.env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 })
  .then((r) => ({ code: 0, out: `${r.stdout}\n${r.stderr}` })).catch((e) => ({
    code: typeof e.code === 'number' ? e.code : 1,
    out: `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`,
  }));
const pkg = /\basx\b/.test(t3.out);
console.log('T3', t3.code, t3.out.slice(0, 400).replace(/\s+/g, ' '));
console.log(JSON.stringify({ recalled, relaunch, pkg, secret: SECRET, sid }));
plan2.cleanup();
process.exit(recalled && relaunch && pkg ? 0 : 1);
