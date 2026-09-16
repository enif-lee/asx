#!/usr/bin/env node
// Benchmark: pure cursor-agent vs asx codex harness + cursor backend, same model+prompt.
// Usage: vite-node scripts/bench-cursor-speed.mjs [runs]
import { spawn } from 'node:child_process';

const GW = 'http://127.0.0.1:8080';
const CURSOR_AGENT = '/Users/ed/.local/bin/cursor-agent';
const CURSOR_MODEL = process.env.CURSOR_MODEL || 'cursor-grok-4.6-high';
const ASX_MODEL = process.env.ASX_MODEL || 'p.cursor Grok 4.6';
const RUNS = Number(process.argv[2] || 3);

const PROMPTS = [
  'Reply with exactly: PONG',
  'Write a Python function that finds all prime numbers below 1000 using the Sieve of Eratosthenes. Include a docstring and one usage example.',
];

async function load() {
  const launch = await import('../src/gateway/launch.ts');
  return launch.planHostAgentLaunch;
}
const planHostAgentLaunch = await load();

function run(command, args, env, cwd, timeout = 300_000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let firstByteAt = 0;
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { if (!firstByteAt) firstByteAt = Date.now(); out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, ms: Date.now() - t0, ttfbMs: firstByteAt ? firstByteAt - t0 : 0, out });
    });
  });
}

for (const prompt of PROMPTS) {
  console.log(`\n### prompt: ${prompt.slice(0, 60)}${prompt.length > 60 ? '…' : ''}`);
  for (let i = 0; i < RUNS; i++) {
    // Pure cursor-agent, direct to Cursor backend.
    const pure = await run(CURSOR_AGENT, ['-p', prompt, '--model', CURSOR_MODEL, '-f', '--output-format', 'text'], process.env, '/tmp');
    console.log(`  pure cursor  run${i + 1}: ${pure.ms}ms (ttfb ${pure.ttfbMs}ms, exit ${pure.code}) ${pure.out.trim().slice(-80).replace(/\n/g, ' ')}`);

    // asx: codex harness -> gateway -> cursor backend.
    const plan = await planHostAgentLaunch(ASX_MODEL, 'codex',
      ['exec', '--dangerously-bypass-approvals-and-sandbox', '-m', ASX_MODEL, prompt],
      { gatewayUrl: GW, cwd: '/tmp' });
    const via = await run(plan.command, plan.args, plan.env, '/tmp');
    plan.cleanup();
    console.log(`  asx codex    run${i + 1}: ${via.ms}ms (ttfb ${via.ttfbMs}ms, exit ${via.code}) ${via.out.trim().slice(-80).replace(/\n/g, ' ')}`);
  }
}
