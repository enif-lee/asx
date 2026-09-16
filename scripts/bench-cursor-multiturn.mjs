#!/usr/bin/env node
// Multi-turn benchmark: a prompt that forces tool calls, comparing
// pure cursor-agent vs asx codex -> cursor backend.
import { spawn } from 'node:child_process';

const GW = 'http://127.0.0.1:8080';
const CURSOR_AGENT = '/Users/ed/.local/bin/cursor-agent';
const CURSOR_MODEL = process.env.CURSOR_MODEL || 'cursor-grok-4.6-high';
const ASX_MODEL = process.env.ASX_MODEL || 'p.cursor Grok 4.6';

const PROMPT = 'Create a file /tmp/asx_bench_hello.txt containing "hello", then read it back and tell me its contents.';

async function load() {
  const launch = await import('../src/gateway/launch.ts');
  return launch.planHostAgentLaunch;
}
const planHostAgentLaunch = await load();

function run(command, args, env, cwd, timeout = 300_000) {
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

try { await import('node:fs').then((fs) => fs.unlinkSync('/tmp/asx_bench_hello.txt')); } catch {}

const t0 = Date.now();
for (let i = 0; i < 2; i++) {
  const pure = await run(CURSOR_AGENT, ['-p', PROMPT, '--model', CURSOR_MODEL, '-f', '--output-format', 'stream-json'], process.env, '/tmp');
  console.log(`pure cursor run${i + 1}: ${pure.ms}ms exit=${pure.code}`);
  // count tool calls in stream-json
  const tools = (pure.out.match(/"type":"tool_call"/g) || []).length;
  console.log(`  tool calls seen: ${tools}`);
}
for (let i = 0; i < 2; i++) {
  const plan = await planHostAgentLaunch(ASX_MODEL, 'codex',
    ['exec', '--dangerously-bypass-approvals-and-sandbox', '-m', ASX_MODEL, PROMPT],
    { gatewayUrl: GW, cwd: '/tmp' });
  const via = await run(plan.command, plan.args, plan.env, '/tmp');
  plan.cleanup();
  console.log(`asx codex run${i + 1}: ${via.ms}ms exit=${via.code}`);
}
// gateway request rows for the window
const stats = await fetch(`${GW}/api/stats`).then((r) => r.json()).catch(() => null);
const { execSync } = await import('node:child_process');
const rows = execSync(`sqlite3 "$HOME/Library/Application Support/asx/stats.sqlite" "select datetime(ts/1000,'unixepoch','localtime'), account, model, status, duration_ms from requests where ts > ${t0 - 2000} order by ts;"`).toString();
console.log('\ngateway rows in window:\n' + rows);
