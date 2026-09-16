#!/usr/bin/env node
// Cross-harness speed benchmark: native harness vs ASX-proxied harness.
// Each scenario runs the SAME task through both paths N times on a fresh dir.
//
//   npx vite-node scripts/bench-cross-harness.mjs [--only S1,S3] [--runs 3]
//
// Scenarios:
//   S1  grok  ->ASX-> cursor(grok-4.6)   vs  cursor-agent native(grok-4.6)
//   S2  claude->ASX-> devin(swe-2)       vs  devin native(swe-2)
//   S3  codex ->ASX-> zai(glm-5.3)       vs  codex native->zai api/v1 (responses)
//   S4  codex ->ASX-> cursor(grok-4.6)   vs  cursor-agent native(grok-4.6-high)
//   S5  grok  ->ASX-> grok(grok-4.6)     vs  grok native(grok-4.6)   (pure proxy overhead)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = '/Users/ed/personal/asx';
const { planHostAgentLaunch } = await import(path.join(ROOT, 'src/gateway/launch.ts'));
const GATEWAY = 'http://127.0.0.1:8080';
const CURSOR_AGENT = '/Users/ed/.local/bin/cursor-agent';
const ZAI_KEY = process.env.ZAI_API_KEY || '';
const TIMEOUT_MS = 540_000;

// Task requires file read + write + shell exec + web fetch (graceful fallback).
const TASK = [
  'This directory contains data.csv with columns name,value. Do ALL of these steps:',
  '1. Read data.csv.',
  '2. Write a Node.js script analyze.mjs that reads data.csv and prints exactly one JSON line {"count":<n>,"sum":<number>} for the value column.',
  '3. Run `node analyze.mjs` and save its stdout verbatim to result.json.',
  '4. Using a web fetch or web search tool, find the current Node.js LTS major version number and write just the number to node-lts.txt. If you have no web tool available, write "no-web-tool" to node-lts.txt.',
  '5. Write "DONE" to done.txt, then stop.',
].join('\n');

const CSV = ['name,value', ...Array.from({ length: 24 }, (_, i) => `item${i + 1},${(i * 37) % 100}`)].join('\n') + '\n';
const EXPECTED_SUM = Array.from({ length: 24 }, (_, i) => (i * 37) % 100).reduce((a, b) => a + b, 0);

// Native codex->zai: z.ai's dedicated OpenAI-Responses endpoint (docs.z.ai/devpack/tool/codex).
// Requires ZAI_API_KEY in the environment.
function makeCodexZaiHome() {
  if (!ZAI_KEY) throw new Error('S3 native run needs ZAI_API_KEY env');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-zai-'));
  fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({
    models: [{
      slug: 'glm-5.3', display_name: 'glm-5.3', description: 'zai flagship',
      default_reasoning_level: 'high',
      supported_reasoning_levels: [
        { effort: 'low', description: 'l' }, { effort: 'high', description: 'h' }, { effort: 'max', description: 'm' },
      ],
      shell_type: 'shell_command', visibility: 'list', supported_in_api: true, priority: 0,
      base_instructions: '', supports_reasoning_summaries: true, default_reasoning_summary: 'none',
      support_verbosity: false, apply_patch_tool_type: 'freeform',
      truncation_policy: { mode: 'bytes', limit: 10000 },
      context_window: 1048576, max_context_window: 1048576, effective_context_window_percent: 95,
      supports_parallel_tool_calls: true, experimental_supported_tools: [], input_modalities: ['text'],
    }],
  }));
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model_provider = "ZAI"', 'model = "glm-5.3"', 'model_reasoning_effort = "high"',
    `model_catalog_json = "${path.join(home, 'models.json')}"`,
    'approval_policy = "on-failure"', 'sandbox_mode = "workspace-write"', '',
    '[model_providers.ZAI]', 'name = "ZAI"', 'base_url = "https://api.z.ai/api/v1"',
    `experimental_bearer_token = "${ZAI_KEY}"`, 'wire_api = "responses"', '',
  ].join('\n'));
  return home;
}

const SCENARIOS = {
  S1: {
    label: 'grok->cursor(grok-4.6) vs cursor-agent',
    native: () => ({ cmd: CURSOR_AGENT, args: ['-p', TASK, '--model', 'grok-4.6', '-f', '--output-format', 'stream-json'], env: process.env }),
    asx: () => planHostAgentLaunch('p.cursor', 'grok', ['-p', TASK, '-m', 'p.cursor Grok 4.6', '--always-approve', '--output-format', 'streaming-json'], { gatewayUrl: GATEWAY }),
  },
  S2: {
    label: 'claude->devin(swe-2) vs devin native',
    native: () => ({ cmd: 'devin', args: ['-p', TASK, '--model', 'swe-2', '--permission-mode', 'dangerous', '--respect-workspace-trust', 'false'], env: process.env }),
    asx: () => planHostAgentLaunch('p.devin', 'claude', ['-p', TASK, '--model', 'p.devin SWE 2', '--dangerously-skip-permissions'], { gatewayUrl: GATEWAY }),
  },
  S3: {
    label: 'codex->zai(glm-5.3) vs codex->zai direct',
    native: () => ({ cmd: 'codex', args: ['exec', '--dangerously-bypass-approvals-and-sandbox', '-m', 'glm-5.3', TASK], env: { ...process.env, CODEX_HOME: makeCodexZaiHome() } }),
    asx: () => planHostAgentLaunch('p.zai', 'codex', ['exec', '--dangerously-bypass-approvals-and-sandbox', '-c', 'model_reasoning_effort=high', '-m', 'p.zai GLM5.3', TASK], { gatewayUrl: GATEWAY }),
  },
  S4: {
    label: 'codex->cursor(grok-4.6) vs cursor-agent',
    // effort-matched: codex config inherits xhigh; pin high to compare transport.
    native: () => ({ cmd: CURSOR_AGENT, args: ['-p', TASK, '--model', 'cursor-grok-4.6-high', '-f', '--output-format', 'stream-json'], env: process.env }),
    asx: () => planHostAgentLaunch('p.cursor', 'codex', ['exec', '--dangerously-bypass-approvals-and-sandbox', '-c', 'model_reasoning_effort=high', '-m', 'p.cursor Grok 4.6', TASK], { gatewayUrl: GATEWAY }),
  },
  S5: {
    label: 'grok->grok(grok-4.6) vs grok native (proxy overhead)',
    native: () => ({ cmd: 'grok', args: ['-p', TASK, '-m', 'grok-4.6', '--always-approve', '--output-format', 'streaming-json', '--cwd'], env: process.env }),
    asx: () => planHostAgentLaunch('p.grok', 'grok', ['-p', TASK, '-m', 'p.grok Grok 4.6', '--always-approve', '--output-format', 'streaming-json'], { gatewayUrl: GATEWAY }),
  },
};

// grok native needs --cwd <dir> appended (flag takes a value); handle per-run.
function runOne(cmd, args, env, cwd) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, TIMEOUT_MS);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ ms: Date.now() - t0, code, out, err, timedOut: code === null || code === undefined });
    });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ms: Date.now() - t0, code: -1, out, err: err + e.message }); });
  });
}

function checkArtifacts(cwd) {
  const r = { done: false, result: null, correctSum: false, web: 'missing' };
  try {
    r.done = fs.readFileSync(path.join(cwd, 'done.txt'), 'utf8').trim() === 'DONE';
  } catch {}
  try {
    r.result = fs.readFileSync(path.join(cwd, 'result.json'), 'utf8').trim();
    const j = JSON.parse(r.result);
    r.correctSum = j.count === 24 && j.sum === EXPECTED_SUM;
  } catch {}
  try {
    const w = fs.readFileSync(path.join(cwd, 'node-lts.txt'), 'utf8').trim();
    r.web = w === 'no-web-tool' ? 'no-tool' : (w.match(/^\d+$/) ? `v${w}` : w.slice(0, 30));
  } catch {}
  return r;
}

function countToolCalls(out) {
  let n = 0;
  for (const line of out.split('\n')) {
    try {
      const j = JSON.parse(line);
      if (j.type === 'tool_call' && j.subtype === 'started') n++;
      else if (j.type === 'item.completed' && ['command_execution', 'file_change', 'custom_tool_call', 'function_call', 'mcp_tool_call'].includes(j.item?.type)) n++;
      else if (j.type === 'content-block' && j.block?.type === 'tool_use') n++;
      else if (j.type === 'assistant' && Array.isArray(j.message?.content)) n += j.message.content.filter((c) => c.type === 'tool_use').length;
    } catch {}
  }
  return n;
}

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : Object.keys(SCENARIOS);
const RUNS = args.includes('--runs') ? Number(args[args.indexOf('--runs') + 1]) : 3;
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-bench-'));
console.log(`bench output: ${outDir}`);
console.log(`task expects sum=${EXPECTED_SUM}\n`);

const results = {};
for (const sid of only) {
  const sc = SCENARIOS[sid];
  if (!sc) continue;
  console.log(`\n=== ${sid}: ${sc.label} ===`);
  results[sid] = { label: sc.label, native: [], asx: [] };
  for (let i = 1; i <= RUNS; i++) {
    for (const side of ['native', 'asx']) {
      const cwd = fs.mkdtempSync(path.join(outDir, `${sid}-${side}-r${i}-`));
      fs.writeFileSync(path.join(cwd, 'data.csv'), CSV);
      fs.writeFileSync(path.join(cwd, 'package.json'), '{"name":"bench","type":"module"}\n');
      const spec = side === 'native' ? sc.native() : await sc.asx();
      const spawnArgs = [...spec.args];
      // grok native takes --cwd <dir>; append it now that dir exists.
      if (side === 'native' && spec.cmd === 'grok' && spawnArgs.includes('--cwd')) spawnArgs.push(cwd);
      const t0 = Date.now();
      const r = await runOne(spec.command || spec.cmd, spawnArgs, spec.env, cwd);
      spec.cleanup?.();
      fs.writeFileSync(path.join(cwd, 'stdout.log'), r.out);
      fs.writeFileSync(path.join(cwd, 'stderr.log'), r.err);
      const art = checkArtifacts(cwd);
      const tools = countToolCalls(r.out);
      results[sid][side].push({ ms: r.ms, code: r.code, ...art, tools });
      console.log(`  ${side} run${i}: ${(r.ms / 1000).toFixed(1)}s exit=${r.code} tools=${tools} done=${art.done} sum_ok=${art.correctSum} web=${art.web}`);
    }
  }
}

console.log('\n===== SUMMARY =====');
for (const sid of only) {
  const r = results[sid];
  if (!r) continue;
  const stats = (arr) => {
    const t = arr.map((x) => x.ms).sort((a, b) => a - b);
    const med = t[Math.floor(t.length / 2)];
    const ok = arr.filter((x) => x.done && x.correctSum).length;
    return `med=${(med / 1000).toFixed(1)}s min=${(t[0] / 1000).toFixed(1)}s max=${(t[t.length - 1] / 1000).toFixed(1)}s ok=${ok}/${arr.length}`;
  };
  console.log(`${sid} ${r.label}`);
  console.log(`   native: ${stats(r.native)}   [${r.native.map((x) => (x.ms / 1000).toFixed(0)).join(', ')}]`);
  console.log(`   asx   : ${stats(r.asx)}   [${r.asx.map((x) => (x.ms / 1000).toFixed(0)).join(', ')}]`);
}
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
console.log(`\nresults: ${path.join(outDir, 'results.json')}`);
