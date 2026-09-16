#!/usr/bin/env node
// Realistic multi-turn comparison: same agentic prompt in the same repo,
// pure cursor-agent vs asx codex -> cursor grok-4.6.
import { spawn } from 'node:child_process';
import { execSync } from 'node:child_process';

const GW = 'http://127.0.0.1:8080';
const CURSOR_AGENT = '/Users/ed/.local/bin/cursor-agent';
const CURSOR_MODEL = process.env.CURSOR_MODEL || 'cursor-grok-4.6-high';
const ASX_MODEL = process.env.ASX_MODEL || 'p.cursor Grok 4.6';
const CWD = process.argv[3] || '/Users/ed/personal/asx';
const PROMPT = process.argv[2] || 'List the top-level directories of this repo, read package.json, and summarize what this project does in 3 sentences.';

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

const t0 = Date.now();
console.log('--- pure cursor-agent ---');
const pure = await run(CURSOR_AGENT, ['-p', PROMPT, '--model', CURSOR_MODEL, '-f', '--output-format', 'stream-json'], process.env, CWD);
const pureTools = (pure.out.match(/"subtype":"(started|completed)"/g) || []).length;
console.log(`pure: ${pure.ms}ms exit=${pure.code} toolEvents=${pureTools}`);
import('node:fs').then((fs) => fs.writeFileSync('/tmp/bench-pure.jsonl', pure.out));

console.log('--- asx codex -> cursor ---');
const plan = await planHostAgentLaunch(ASX_MODEL, 'codex',
  ['exec', '--dangerously-bypass-approvals-and-sandbox', '-m', ASX_MODEL, PROMPT],
  { gatewayUrl: GW, cwd: CWD });
const via = await run(plan.command, plan.args, plan.env, CWD);
plan.cleanup();
console.log(`asx: ${via.ms}ms exit=${via.code}`);
import('node:fs').then((fs) => fs.writeFileSync('/tmp/bench-asx.txt', via.out));

const rows = execSync(`sqlite3 "$HOME/Library/Application Support/asx/stats.sqlite" "select datetime(ts/1000,'unixepoch','localtime'), model, status, duration_ms from requests where ts > ${t0 - 2000} order by ts;"`).toString();
console.log('\ngateway rows in window:\n' + rows);
