#!/usr/bin/env node
// Live: "이 프로젝트에 대해서 분석하세요." must read the repo on each harness.
import { spawn } from 'node:child_process';

delete process.env.GROK_HOME;
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.CURSOR_CONFIG_DIR;

const PROMPT = '이 프로젝트에 대해서 분석하세요.';
const MARKERS = [
  /\basx\b/i,
  /vault|gateway|harness|credential|게이트웨이|자격증명|볼트|하네스/i,
  /README|package\.json|ARCHITECTURE/i,
];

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

function cap(command, args, env, timeoutMs = 360_000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: process.cwd() });
    let out = '';
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, timeoutMs);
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

const JOBS = [
  {
    harness: 'grok',
    args: (model) => ['-m', model, '-p', PROMPT, '--output-format', 'json', '--max-turns', '12'],
  },
  {
    harness: 'claude',
    args: (model) => ['-p', PROMPT, '--model', model, '--output-format', 'json', '--max-turns', '12'],
  },
  {
    harness: 'codex',
    args: (model) => ['exec', '--skip-git-repo-check', '-m', model, PROMPT],
  },
  {
    harness: 'devin',
    args: () => ['-p', PROMPT],
  },
];

function judged(out) {
  const noTools = /don't actually have file-reading tools|no file-reading tools|파일.?읽기.?도구가 없/i.test(out);
  const login = /session has expired|Run \/login|Authentication required/i.test(out);
  const empty = /The model returned no content|Empty response\b/i.test(out);
  const hits = MARKERS.filter((re) => re.test(out)).length;
  const ok = hits >= 2 && !noTools && !login && !empty;
  return { ok, hits, noTools, login, empty };
}

async function main() {
  const { planHostAgentLaunch, virtualModelIdsForLaunch, listAccounts } = await load();
  const accounts = listAccounts();
  const only = process.argv[2];
  const jobs = only ? JOBS.filter((j) => j.harness === only) : JOBS;
  const rows = [];
  await Promise.all(jobs.map(async (job) => {
    const acct = job.harness === 'devin'
      ? (accounts.find((a) => a.provider === 'devin') || accounts[0])
      : (accounts.find((a) => a.provider === job.harness)
        || accounts.find((a) => a.provider === 'grok')
        || accounts[0]);
    if (!acct) {
      rows.push({ harness: job.harness, ok: false, detail: 'no account' });
      return;
    }
    const mine = virtualModelIdsForLaunch(acct.name).filter((id) => id.startsWith(acct.name));
    const virtual = (job.harness === 'claude'
      ? mine.find((id) => !/fable/i.test(id))
      : mine[0])
      || virtualModelIdsForLaunch(acct.name)[0];
    const gw = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
    const plan = await planHostAgentLaunch(acct.name, job.harness, [], {
      gatewayUrl: gw,
      installCursorAgentLocal: false,
    });
    const r = await cap(plan.command, job.args(virtual), plan.env);
    const j = judged(r.out);
    const clip = r.out.slice(0, 280).replace(/\s+/g, ' ');
    const detail = `acct=${acct.name} hits=${j.hits} noTools=${j.noTools} login=${j.login} empty=${j.empty} out=${clip}`;
    rows.push({ harness: job.harness, ok: j.ok, detail });
    console.log(`${j.ok ? 'ok' : 'FAIL'}\t${job.harness}\t${detail}`);
    plan.cleanup();
  }));
  const fail = rows.filter((r) => !r.ok);
  console.log(`${rows.length - fail.length}/${rows.length} passed`);
  process.exit(fail.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
