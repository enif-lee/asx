import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planHostAgentLaunch } from '/Users/ed/personal/asx/src/gateway/launch.ts';

const CWD = mkdtempSync(join(tmpdir(), 'asx-codex-'));
writeFileSync(join(CWD, 'calc.js'), 'export function add(a, b) { return a + b; }\n');
writeFileSync(join(CWD, 'package.json'), '{"name":"t","type":"module"}\n');

const PROMPT = 'Add a multiply(a,b) function to calc.js using apply_patch, then run "node -e \'import(\\"./calc.js\\").then(m=>console.log(m.multiply(3,4)))\'" to verify it prints 12.';

const plan = await planHostAgentLaunch('p.cursor Grok 4.6', 'codex',
  ['exec', '--dangerously-bypass-approvals-and-sandbox', '-m', 'p.cursor Grok 4.6', '--json', PROMPT],
  {}, CWD);
console.log('launch:', plan.command, plan.args.slice(0, -1).join(' '));
const t0 = Date.now();
const child = spawn(plan.command, plan.args, { env: plan.env, cwd: CWD, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '', err = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { err += d; });
child.on('exit', (code) => {
  console.log(`exit=${code} dur=${((Date.now() - t0) / 1000).toFixed(1)}s`);
  // summarize stream-json events
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      const t = j.type || j.msg?.type || '';
      if (t.includes('tool') || t.includes('error') || t === 'turn.completed' || t === 'item.completed') {
        const item = j.item || j.msg || {};
        console.log(`  ${t}: ${item.type || ''} ${item.name || item.command?.slice?.(0,60) || ''} ${(item.text || item.output || '').slice?.(0, 100) || ''}`);
      }
    } catch {}
  }
  if (err.trim()) console.log('stderr:', err.slice(0, 500));
});
