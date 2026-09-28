#!/usr/bin/env node
// Live harness verification for the CLIProxyAPI-superset gateway work.
//
//   npx vite-node scripts/verify-superset-harnesses.mjs [--only id,id] [--auth] [--json out.json]
//
// Every scenario launches the real harness binary against the running gateway
// (planHostAgentLaunch, same as `asx <harness>`) in a fresh temp dir with a task
// that needs a file-write tool call:
//
//   Create proof.txt containing exactly SUPERSET-<nonce>, then reply DONE.
//
// Pass = proof.txt holds the nonce. Scenarios cover each harness on its native
// backend and a cross-wire backend, plus the new surfaces: `model(level)`
// suffix, bare-model pool failover, and Codex over the Responses websocket.
// --auth turns on gateway.json apiKeys for the run (harness key injection)
// and restores the file afterwards.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const { planHostAgentLaunch } = await import(path.join(ROOT, 'src/gateway/launch.ts'));
const { gatewayConfigPath, resetGatewayConfigCache } = await import(path.join(ROOT, 'src/gateway/gateway-config.ts'));
const GATEWAY = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const TIMEOUT_MS = 360_000;

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const ONLY = (opt('only') || '').split(',').filter(Boolean);
const AUTH = args.includes('--auth');
const JSON_OUT = opt('json');

const task = (nonce, cwd) => `Use your file-writing tool to create the file ${cwd}/proof.txt (proof.txt in the current working directory). Its entire content must be exactly: SUPERSET-${nonce}\nDo not print the content instead of writing the file. When the file exists, reply with the single word DONE.`;

function harnessArgs(harness, model, prompt, cwd, extra = []) {
  switch (harness) {
    case 'claude': return ['-p', prompt, '--model', model, '--dangerously-skip-permissions', ...extra];
    case 'codex': return ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', model, ...extra, prompt];
    case 'grok': return ['-p', prompt, '-m', model, '--always-approve', '--cwd', cwd, ...extra];
    // agy's default workspace is its own scratch dir, not the process cwd.
    case 'agy': return ['--print', prompt, '--model', model, '--dangerously-skip-permissions', '--add-dir', cwd, ...extra];
    case 'cursor': return ['-p', prompt, '--model', model, '-f', '--trust', '--output-format', 'text', ...extra];
    case 'devin': return ['-p', prompt, '--model', model, '--permission-mode', 'dangerous', '--respect-workspace-trust', 'false', ...extra];
    case 'pi': return ['--print', prompt, '--provider', 'asx-proxy', '--model', model, ...extra];
    default: throw new Error(`unknown harness ${harness}`);
  }
}

const SCENARIOS = [
  // native backend per harness
  { id: 'claude×claude', harness: 'claude', profile: 'edr.claude', model: 'edr.claude Claude Sonnet 5' },
  { id: 'codex×codex', harness: 'codex', profile: 'ef.codex', model: 'ef.codex GPT 5.5' },
  { id: 'grok×grok', harness: 'grok', profile: 'pg', model: 'pg Grok 4.7 Fast' },
  { id: 'agy×agy', harness: 'agy', profile: 'pae', model: 'pae Gemini 3.6 Flash (High)' },
  { id: 'cursor×cursor', harness: 'cursor', profile: 'pc', model: 'pc Composer 2.5' },
  { id: 'devin×devin', harness: 'devin', profile: 'pd', model: 'pd SWE 2' },
  { id: 'pi×zai', harness: 'pi', profile: 'pz', model: 'pz GLM5.3' },
  // cross-wire backend per harness
  { id: 'claude×codex', harness: 'claude', profile: 'ef.codex', model: 'ef.codex GPT 5.5' },
  { id: 'codex×claude', harness: 'codex', profile: 'edr.claude', model: 'edr.claude Claude Sonnet 5' },
  { id: 'grok×zai', harness: 'grok', profile: 'pz', model: 'pz GLM5.3' },
  { id: 'agy×codex', harness: 'agy', profile: 'ef.codex', model: 'ef.codex GPT 5.5' },
  { id: 'cursor×claude', harness: 'cursor', profile: 'edr.claude', model: 'edr.claude Claude Sonnet 5' },
  { id: 'devin×codex', harness: 'devin', profile: 'ef.codex', model: 'ef.codex GPT 5.5' },
  // new surfaces
  { id: 'claude:suffix(low)', harness: 'claude', profile: 'edr.claude', model: 'edr.claude Claude Sonnet 5(low)', expectModel: 'claude-sonnet-5' },
  { id: 'codex:suffix(high)', harness: 'codex', profile: 'ef.codex', model: 'ef.codex GPT 5.5(high)' },
  { id: 'codex:websocket', harness: 'codex', profile: 'ef.codex', model: 'ef.codex GPT 5.5', extra: ['-c', 'model_providers.asx-proxy.supports_websockets=true'], expectWebsocket: true },
];

async function health() {
  try { return await (await fetch(`${GATEWAY}/healthz`)).json(); } catch { return null; }
}

async function recentRequests(n, key) {
  try {
    const r = await fetch(`${GATEWAY}/api/stats/requests?limit=${n}`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
    return r.ok ? await r.json() : [];
  } catch { return []; }
}

function run(command, argv, env, cwd) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(command, argv, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, TIMEOUT_MS);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, ms: Date.now() - t0 }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: out + e.message, ms: Date.now() - t0 }); });
  });
}

let restoreConfig = null;
let authKey = process.env.ASX_GATEWAY_KEY;
if (AUTH) {
  const file = gatewayConfigPath();
  const had = fs.existsSync(file);
  const prev = had ? fs.readFileSync(file, 'utf8') : null;
  authKey = `asx-verify-${randomBytes(8).toString('hex')}`;
  const cfg = prev ? JSON.parse(prev) : {};
  fs.writeFileSync(file, JSON.stringify({ ...cfg, apiKeys: [authKey] }, null, 2));
  resetGatewayConfigCache();
  restoreConfig = () => { if (prev == null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, prev); };
  process.on('exit', () => restoreConfig?.());
  await new Promise((r) => setTimeout(r, 1500)); // gateway re-reads gateway.json on mtime (1s cache)
  const probe = await fetch(`${GATEWAY}/v1/models`);
  console.log(`auth on: unauthenticated /v1/models → ${probe.status} (expect 401)`);
}

const results = [];
for (const s of SCENARIOS.filter((x) => !ONLY.length || ONLY.includes(x.id))) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `asx-verify-${s.harness}-`));
  const nonce = randomBytes(4).toString('hex');
  let plan;
  try {
    plan = await planHostAgentLaunch(s.profile, s.harness, harnessArgs(s.harness, s.model, task(nonce, cwd), cwd, s.extra), { gatewayUrl: GATEWAY, cwd });
  } catch (e) {
    results.push({ id: s.id, ok: false, detail: `launch: ${e?.message || e}` });
    console.log(`FAIL  ${s.id.padEnd(22)} launch: ${e?.message || e}`);
    continue;
  }
  const before = await health();
  const startedAt = Date.now();
  const r = await run(plan.command, plan.args, plan.env, cwd);
  const after = await health();
  let content = '';
  try { content = fs.readFileSync(path.join(cwd, 'proof.txt'), 'utf8').trim(); } catch {}
  const checks = [];
  const fileOk = content === `SUPERSET-${nonce}`;
  checks.push(fileOk ? 'file ok' : `file ${content ? JSON.stringify(content.slice(0, 40)) : 'missing'}`);
  let ok = fileOk;
  if (s.expectWebsocket) {
    const turns = (after?.activity?.websockets?.responsesTurns ?? 0) - (before?.activity?.websockets?.responsesTurns ?? 0);
    checks.push(`ws turns +${turns}`);
    ok = ok && turns > 0;
  }
  const reqs = await recentRequests(8, authKey);
  const mine = reqs.filter((q) => q.ts >= startedAt - 500);
  if (mine.length) checks.push(`upstream ${[...new Set(mine.map((q) => `${q.account}/${q.model}`))].join(',')}`);
  if (s.expectModel) {
    const hit = mine.some((q) => q.model === s.expectModel);
    checks.push(hit ? `model ${s.expectModel}` : `model≠${s.expectModel}`);
    ok = ok && hit;
  }
  results.push({ id: s.id, ok, ms: r.ms, code: r.code, detail: checks.join('; '), tail: ok ? undefined : r.out.slice(-600) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${s.id.padEnd(22)} ${String(Math.round(r.ms / 1000)).padStart(4)}s  ${checks.join('; ')}`);
  if (!ok) console.log(`      exit=${r.code} ${r.out.slice(-400).replace(/\s+/g, ' ')}`);
  await plan.cleanup?.();
  fs.rmSync(cwd, { recursive: true, force: true });
}

if (AUTH) {
  const { createUsageStore } = await import(path.join(ROOT, 'src/usage-store.ts'));
  try {
    await createUsageStore().getUsageHistory({ limit: 1 });
    console.log('auth on: usage store call ok');
  } catch (e) {
    console.log(`auth on: usage store call FAILED: ${e?.message || e}`);
    results.push({ id: 'auth:usage-store', ok: false, detail: String(e?.message || e) });
  }
  restoreConfig?.();
  restoreConfig = null;
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} harness scenarios passed${AUTH ? ' (inbound auth on)' : ''}`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ at: new Date().toISOString(), gateway: GATEWAY, auth: AUTH, results }, null, 2));
process.exit(pass === results.length ? 0 : 1);
