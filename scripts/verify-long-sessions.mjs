#!/usr/bin/env node
// Long-session cross-harness verification: subagents, /goal, multi-turn resume.
//
//   npx vite-node scripts/verify-long-sessions.mjs [--only claude×codex:subagent,...]
//     [--harness claude,codex,grok] [--backend claude,codex,grok] [--kind subagent,goal,long]
//
// Each scenario runs the real harness through the gateway (planHostAgentLaunch,
// as `asx <harness>` does) in a fresh temp dir and checks files it must write:
//
//   subagent  spawn one subagent that writes sub.txt; parent writes main.txt from it
//   goal      /goal with three files; the harness's goal loop must finish it
//   long      three turns on one session (resume); turn 3 needs a turn-1 secret
//
// It also lists every gateway request the scenario made (stats log) and flags
// upstream errors and requests that left the chosen backend account.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const { planHostAgentLaunch } = await import(path.join(ROOT, 'src/gateway/launch.ts'));
const GATEWAY = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const TURN_TIMEOUT_MS = 600_000;

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const list = (n) => (opt(n) || '').split(',').filter(Boolean);
const ONLY = list('only');
const HARNESSES = list('harness').length ? list('harness') : ['claude', 'codex', 'grok'];
const BACKENDS = list('backend').length ? list('backend') : ['claude', 'codex', 'grok'];
const KINDS = list('kind').length ? list('kind') : ['subagent', 'goal', 'long'];
const JSON_OUT = opt('json');

const BACKEND = {
  claude: { profile: 'edr.claude', model: 'edr.claude Claude Sonnet 5' },
  codex: { profile: 'ef.codex', model: 'ef.codex GPT 5.5' },
  grok: { profile: 'pg', model: 'pg Grok 4.7 Fast' },
  cursor: { profile: 'pc', model: 'pc Composer 2.5' },
};

function baseArgs(harness, model, prompt, cwd, resume) {
  switch (harness) {
    case 'claude':
      return [...(resume ? ['-c'] : []), '-p', prompt, '--model', model, '--dangerously-skip-permissions'];
    case 'codex':
      return resume
        ? ['exec', 'resume', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', model, resume, prompt]
        : ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', model, prompt];
    case 'grok':
      return [...(resume ? ['-c'] : []), '-p', prompt, '-m', model, '--always-approve', '--cwd', cwd];
    case 'cursor':
      return [...(resume ? ['--continue'] : []), '-p', prompt, '--model', model, '-f', '--trust', '--output-format', 'text'];
    default: throw new Error(harness);
  }
}

const SUBAGENT_TOOL = { claude: 'Task/Agent tool', codex: 'spawn_agent tool', grok: 'subagent tool', cursor: 'subagent (Task) tool' };

function prompts(kind, harness, cwd, n) {
  if (kind === 'subagent') {
    return [
      `You must delegate part of this task. Spawn exactly one subagent with your ${SUBAGENT_TOOL[harness]}. `
      + `Tell the subagent to create the file ${cwd}/sub.txt containing exactly SUB-${n} and nothing else. Wait until it has finished. `
      + `Then read ${cwd}/sub.txt yourself and create ${cwd}/main.txt containing exactly MAIN-<the content of sub.txt>. `
      + 'Do not write sub.txt yourself. Reply with the single word DONE at the end.',
    ];
  }
  if (kind === 'websearch') {
    return [
      `Use your web search tool (not your memory) to find the current version number of the Node.js LTS release line named "Jod" or the latest Node.js LTS. `
      + `Write only the version number you found (for example 22.12.0) into ${cwd}/web.txt, then reply DONE. If you have no web search tool, write NO-WEB into web.txt.`,
    ];
  }
  if (kind === 'goal') {
    return [
      `/goal The files ${cwd}/g1.txt, ${cwd}/g2.txt and ${cwd}/g3.txt all exist and contain exactly ONE-${n}, TWO-${n} and THREE-${n} respectively (no other text).`,
    ];
  }
  return [
    `Create the file ${cwd}/notes.txt containing a single line: ALPHA. Also remember the code word ZEBRA-${n}; you will add it to the file in a later step. Reply OK.`,
    `Append a second line BETA to ${cwd}/notes.txt. Reply OK.`,
    `Append a third line to ${cwd}/notes.txt containing the code word I gave you in my first message, as planned. Reply DONE.`,
  ];
}

function check(kind, cwd, n) {
  const read = (f) => { try { return fs.readFileSync(path.join(cwd, f), 'utf8').trim(); } catch { return null; } };
  if (kind === 'subagent') {
    const sub = read('sub.txt');
    const main = read('main.txt');
    const ok = sub === `SUB-${n}` && main === `MAIN-SUB-${n}`;
    return { ok, detail: `sub=${JSON.stringify(sub)} main=${JSON.stringify(main)}` };
  }
  if (kind === 'websearch') {
    const v = read('web.txt');
    return { ok: !!v && /^v?\d+\.\d+\.\d+$/.test(v), detail: `web=${JSON.stringify(v)}` };
  }
  if (kind === 'goal') {
    const got = ['g1.txt', 'g2.txt', 'g3.txt'].map(read);
    const ok = got[0] === `ONE-${n}` && got[1] === `TWO-${n}` && got[2] === `THREE-${n}`;
    return { ok, detail: `files=${JSON.stringify(got)}` };
  }
  const notes = read('notes.txt');
  const lines = (notes || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const ok = lines.length === 3 && lines[0] === 'ALPHA' && lines[1] === 'BETA' && lines[2].includes(`ZEBRA-${n}`);
  return { ok, detail: `notes=${JSON.stringify(lines)}` };
}

function run(command, args, env, cwd) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(command, args, { env: { ...env, NO_COLOR: '1' }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, TURN_TIMEOUT_MS);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, ms: Date.now() - t0 }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: out + e.message, ms: Date.now() - t0 }); });
  });
}

async function requestsSince(ts, source) {
  try {
    const rows = await (await fetch(`${GATEWAY}/api/stats/requests?limit=400`)).json();
    return rows.filter((r) => r.ts >= ts && r.source === source).reverse();
  } catch { return []; }
}

// This verifier may itself run inside a Claude Code session routed through the
// gateway; ignore that session's own models when the harness is claude.
const OWN_SESSION_MODELS = new Set((process.env.ASX_VERIFY_IGNORE_MODELS || 'claude-opus-5-5,claude-opus-5,claude-fable-5-1').split(','));

const results = [];
for (const harness of HARNESSES) {
  for (const backend of BACKENDS) {
    for (const kind of KINDS) {
      const id = `${harness}×${backend}:${kind}`;
      if (ONLY.length && !ONLY.includes(id)) continue;
      const { profile, model } = BACKEND[backend];
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `asx-long-${harness}-`));
      const n = randomBytes(3).toString('hex');
      const t0 = Date.now();
      const turns = prompts(kind, harness, cwd, n);
      let sessionId;
      let last;
      let plan;
      for (let t = 0; t < turns.length; t++) {
        const resume = t === 0 ? undefined : harness === 'codex' ? sessionId : true;
        if (t > 0 && harness === 'codex' && !sessionId) break;
        const args = baseArgs(harness, model, turns[t], cwd, resume);
        plan = await planHostAgentLaunch(profile, harness, args, { gatewayUrl: GATEWAY, cwd });
        last = await run(plan.command, plan.args, plan.env, cwd);
        if (harness === 'codex' && t === 0) sessionId = last.out.replace(/\x1b\[[0-9;]*m/g, '').match(/session id:\s*([0-9a-f-]{36})/i)?.[1];
        plan.cleanup?.();
        if (last.code !== 0) break;
      }
      const c = check(kind, cwd, n);
      const reqs = (await requestsSince(t0 - 500, harness))
        .filter((r) => harness !== 'claude' || !OWN_SESSION_MODELS.has(r.model) || r.account === profile);
      const errors = reqs.filter((r) => r.status === 'upstream_error' || r.status === 'error');
      const leaked = reqs.filter((r) => r.account !== profile);
      const byAcct = {};
      for (const r of reqs) { const k = `${r.account}/${r.model}`; byAcct[k] = (byAcct[k] || 0) + 1; }
      const secs = Math.round((Date.now() - t0) / 1000);
      const row = {
        id, ok: c.ok, secs, detail: c.detail, exit: last?.code,
        requests: byAcct,
        errors: errors.map((r) => `${r.httpStatus} ${r.account}/${r.model}: ${(r.error || '').replace(/\s+/g, ' ').slice(0, 200)}`),
        leaked: leaked.length,
        tail: c.ok ? undefined : (last?.out || '').slice(-1500),
      };
      results.push(row);
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${id.padEnd(24)} ${String(secs).padStart(4)}s  ${c.detail}`);
      console.log(`      requests ${JSON.stringify(byAcct)}${leaked.length ? `  (${leaked.length} left ${profile})` : ''}`);
      for (const e of row.errors.slice(0, 4)) console.log(`      error ${e}`);
      if (!c.ok) console.log(`      exit=${last?.code} ${(last?.out || '').slice(-500).replace(/\s+/g, ' ')}`);
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
}
const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} long-session scenarios passed`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
process.exit(pass === results.length ? 0 : 1);
