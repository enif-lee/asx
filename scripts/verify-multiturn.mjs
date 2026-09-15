#!/usr/bin/env node
// Live multi-turn continuity: turn 1 plants a secret, turn 2 must recall it.
// Also runs one tool-loop prompt per harness (read package.json → name).
import { spawn } from 'node:child_process';

delete process.env.GROK_HOME;
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.CURSOR_CONFIG_DIR;

const SECRET = `BANANA-${Date.now().toString(36).toUpperCase()}`;
const TURN1 = `Remember this secret token exactly: ${SECRET}. Reply with the single word ACK and nothing else.`;
const TURN2 = 'What was the secret token I told you to remember? Reply with only that token.';
const TOOL = 'Use your file/read tools to read package.json in the current working directory. Reply with only the name field value.';

async function load() {
  const launch = await import('../src/gateway/launch.ts');
  const models = await import('../src/gateway/models.ts');
  const store = await import('../src/storage/account-store.ts');
  return {
    planHostAgentLaunch: launch.planHostAgentLaunch,
    virtualModelIdsForLaunch: models.virtualModelIdsForLaunch,
    listAccounts: store.listAccounts,
  };
}

function cap(command, args, env, timeoutMs = 180_000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, out: `${out}\n${err.message}` });
    });
  });
}

function sessionIdFrom(out, harness) {
  const grok = out.match(/"sessionId"\s*:\s*"([^"]+)"/);
  if (grok) return grok[1];
  const claude = out.match(/"session_id"\s*:\s*"([^"]+)"/);
  if (claude) return claude[1];
  const uuid = out.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
  return uuid ? uuid[0] : '';
}

const JOBS = [
  {
    harness: 'grok',
    turn: (model, prompt) => ['-m', model, '-p', prompt, '--output-format', 'json'],
    resume: (model, prompt, sid) => ['-c', '-m', model, '-p', prompt, '--output-format', 'json'],
    tool: (model, prompt) => ['-m', model, '-p', prompt, '--output-format', 'json', '--max-turns', '8'],
  },
  {
    harness: 'claude',
    turn: (model, prompt) => ['-p', prompt, '--model', model, '--output-format', 'json'],
    resume: (model, prompt) => ['-c', '-p', prompt, '--model', model, '--output-format', 'json'],
    tool: (model, prompt) => ['-p', prompt, '--model', model, '--output-format', 'json'],
  },
  {
    harness: 'codex',
    turn: (model, prompt) => ['exec', '--skip-git-repo-check', '-m', model, prompt],
    resume: (model, prompt, sid) => sid
      ? ['exec', '--skip-git-repo-check', 'resume', sid, prompt]
      : ['exec', '--skip-git-repo-check', 'resume', '--last', prompt],
    tool: (model, prompt) => ['exec', '--skip-git-repo-check', '-m', model, prompt],
  },
  {
    harness: 'devin',
    turn: (_model, prompt) => ['-p', prompt, '--permission-mode', 'dangerous'],
    resume: (_model, prompt) => ['-c', '-p', prompt, '--permission-mode', 'dangerous'],
    tool: (_model, prompt) => ['-p', prompt, '--permission-mode', 'dangerous'],
  },
];

async function main() {
  const { planHostAgentLaunch, virtualModelIdsForLaunch, listAccounts } = await load();
  const accounts = listAccounts();
  const rows = [];
  for (const job of JOBS) {
    const acct = job.harness === 'devin'
      ? (accounts.find((a) => a.provider === 'devin') || accounts[0])
      : (accounts.find((a) => a.provider === 'grok')
        || accounts.find((a) => a.provider === job.harness)
        || accounts[0]);
    if (!acct) {
      rows.push({ harness: job.harness, ok: false, detail: 'no account' });
      continue;
    }
    const virtual = virtualModelIdsForLaunch(acct.name).find((id) => id.startsWith(acct.name))
      || virtualModelIdsForLaunch(acct.name)[0];
    const model = virtual;
    const gw = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
    let t1;
    let t2;
    let t3;
    let sid = '';
    const plan = await planHostAgentLaunch(acct.name, job.harness, [], {
      gatewayUrl: gw,
      installCursorAgentLocal: false,
    });
    t1 = await cap(plan.command, job.turn(model, TURN1), plan.env);
    sid = sessionIdFrom(t1.out, job.harness);
    t2 = await cap(plan.command, job.resume(model, TURN2, sid), plan.env);
    t3 = await cap(plan.command, job.tool(model, TOOL), plan.env);
    const ack = /\bACK\b/i.test(t1.out);
    const recalled = t2.out.includes(SECRET);
    const pkg = /\basx\b/.test(t3.out);
    const login = /session has expired|Run \/login|Authentication required/i.test(`${t1.out}\n${t2.out}\n${t3.out}`);
    const ok = ack && recalled && pkg && !login;
    const clip = (s) => s.slice(0, 160).replace(/\s+/g, ' ');
    const detail = [
      `acct=${acct.name}`,
      `ack=${ack}`,
      `recalled=${recalled}`,
      `pkg=${pkg}`,
      `sid=${sid || '-'}`,
      `login=${login}`,
      `t1=${clip(t1.out)}`,
      `t2=${clip(t2.out)}`,
      `t3=${clip(t3.out)}`,
    ].join(' | ');
    rows.push({ harness: job.harness, ok, detail });
    console.log(`${ok ? 'ok' : 'FAIL'}\t${job.harness}\t${detail}`);
    plan?.cleanup();
  }
  const fail = rows.filter((r) => !r.ok);
  console.log(`\nsecret=${SECRET}`);
  console.log(`${rows.length - fail.length}/${rows.length} passed`);
  process.exit(fail.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
