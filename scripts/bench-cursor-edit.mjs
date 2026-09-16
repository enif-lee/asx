#!/usr/bin/env node
// Fair A/B: reset the repo before each run; same edit task on both paths.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';

const GW = 'http://127.0.0.1:8080';
const CURSOR_AGENT = '/Users/ed/.local/bin/cursor-agent';
const CURSOR_MODEL = process.env.CURSOR_MODEL || 'cursor-grok-4.6-high';
const ASX_MODEL = process.env.ASX_MODEL || 'p.cursor Grok 4.6';
const CWD = '/tmp/benchrepo';
const PROMPT = 'In this repo: add a farewell() function to util.py, call it from app.py main(), and create a test file test_app.py that tests greet(). Run the test with python3 test_app.py to verify it passes.';

function resetRepo() {
  fs.writeFileSync(`${CWD}/app.py`, 'def greet(name):\n    return f"Hello, {name}!"\n\ndef main():\n    print(greet("world"))\n');
  fs.writeFileSync(`${CWD}/util.py`, 'def add(a, b):\n    return a + b\n');
  try { fs.unlinkSync(`${CWD}/test_app.py`); } catch {}
}

async function load() {
  const launch = await import('../src/gateway/launch.ts');
  return launch.planHostAgentLaunch;
}
const planHostAgentLaunch = await load();

function run(command, args, env, cwd, timeout = 600_000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeout);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, ms: Date.now() - t0, out }); });
  });
}

for (const [label, which] of [['pure', 0], ['asx', 0], ['pure', 1], ['asx', 1]]) {
  resetRepo();
  const t0 = Date.now();
  let r;
  if (which !== undefined && label === 'pure') {
    r = await run(CURSOR_AGENT, ['-p', PROMPT, '--model', CURSOR_MODEL, '-f', '--output-format', 'stream-json'], process.env, CWD);
    fs.writeFileSync(`/tmp/bench-${label}${which}.jsonl`, r.out);
    const toolCalls = (r.out.match(/"tool_call"/g) || []).length;
    console.log(`${label} run${which}: ${r.ms}ms exit=${r.code} toolCalls≈${toolCalls} files=${fs.readdirSync(CWD).join(',')}`);
  } else {
    const plan = await planHostAgentLaunch(ASX_MODEL, 'codex',
      ['exec', '--dangerously-bypass-approvals-and-sandbox', '-m', ASX_MODEL, PROMPT],
      { gatewayUrl: GW, cwd: CWD });
    r = await run(plan.command, plan.args, plan.env, CWD);
    plan.cleanup();
    fs.writeFileSync(`/tmp/bench-${label}${which}.txt`, r.out);
    console.log(`${label} run${which}: ${r.ms}ms exit=${r.code} files=${fs.readdirSync(CWD).join(',')}`);
  }
}
const rows = execSync(`sqlite3 "$HOME/Library/Application Support/asx/stats.sqlite" "select datetime(ts/1000,'unixepoch','localtime'), model, status, duration_ms, input_tokens, output_tokens from requests where ts > ${Date.now() - 600000} order by ts desc limit 30;"`).toString();
console.log('\nrecent gateway rows:\n' + rows);
