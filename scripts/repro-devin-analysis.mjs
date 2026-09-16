#!/usr/bin/env node
// Repro: claude (agent) -> p.devin SWE 2 (backend), long analysis prompt.
// Reports exit code, output tail, and gateway request stats for the window.
import { spawn } from 'node:child_process';

const GW = 'http://127.0.0.1:8080';
const backend = process.argv[2] || 'p.devin SWE 2';
const prompt = process.argv[3] || '이 프로젝트에 대해서 분석해 주시길 바랍니다.';
const cwd = process.argv[4] || process.cwd();

async function load() {
  const launch = await import('../src/gateway/launch.ts');
  return launch.planHostAgentLaunch;
}
const planHostAgentLaunch = await load();
const plan = await planHostAgentLaunch(backend, 'claude',
  ['-p', prompt, '--model', backend, '--output-format', 'stream-json', '--verbose'],
  { gatewayUrl: GW, bypass: true, cwd });

const t0 = Date.now();
const statsBefore = await fetch(`${GW}/api/request-log?limit=500`).then((r) => r.json()).catch(() => null);

const child = spawn(plan.command, plan.args, { env: plan.env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
let bytes = 0;
child.stdout.on('data', (d) => { out += d; bytes += d.length; });
child.stderr.on('data', (d) => { out += `[stderr] ${d}`; });
const timer = setTimeout(() => { console.log('\n=== TIMEOUT 600s — killing'); try { child.kill('SIGKILL'); } catch {} }, 600_000);

child.on('close', async (code) => {
  clearTimeout(timer);
  const dur = ((Date.now() - t0) / 1000).toFixed(1);
  const fs = await import('node:fs');
  const dump = `/tmp/repro-devin-${Date.now()}.jsonl`;
  fs.writeFileSync(dump, out);
  console.log(`\n=== exit=${code} dur=${dur}s bytes=${bytes} dump=${dump}`);
  // Summarize the stream-json: count events, last assistant text, stop reason.
  let textLen = 0, toolUses = 0, lastType = '', stopReason = '', resultText = '';
  for (const line of out.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    lastType = j.type || lastType;
    if (j.type === 'assistant') {
      for (const c of j.message?.content || []) {
        if (c.type === 'text') textLen += c.text.length;
        if (c.type === 'tool_use') toolUses++;
      }
    }
    if (j.type === 'result') { stopReason = `${j.subtype} is_error=${j.is_error}`; resultText = (j.result || '').slice(0, 300); }
  }
  console.log(`events: textLen=${textLen} toolUses=${toolUses} lastType=${lastType} result=${stopReason}`);
  console.log(`result text: ${resultText}`);
  const stats = await fetch(`${GW}/api/request-log?limit=500`).then((r) => r.json()).catch(() => null);
  const rows = (stats?.requests || stats || []).filter((r) => r.ts > t0 - 5000);
  for (const r of rows) console.log(`  req ${r.status} ${r.http_status} ${r.model} ${r.duration_ms}ms ${r.error || ''}`.slice(0, 140));
  plan.cleanup();
  process.exit(0);
});
