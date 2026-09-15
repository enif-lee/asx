#!/usr/bin/env node
// Verify each installed harness can spawn a subagent through the ASX gateway.
// Launches the real CLI in headless/print mode via planHostAgentLaunch, then
// checks the process output and gateway request stats for the window.
import { spawn } from 'node:child_process';

// Harnesses read stdin for "additional input" (codex exec, claude -p). Give them
// a closed stdin so they proceed with just the positional prompt.
function runCapture(command, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, opts.timeout);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 1, out: `${out}\n${e.message}` }); });
  });
}

const GW = 'http://127.0.0.1:8080';

const CASES = [
  {
    harness: 'claude', backend: 'p.devin',
    args: ['-p', 'Use the Task tool exactly once: spawn a general-purpose subagent with the prompt "Reply with exactly: SUBAGENT_OK". Then reply with whatever the subagent returned.'],
    bypass: true, timeout: 240_000,
  },
  {
    harness: 'claude', backend: 'p.cursor',
    args: ['-p', 'Use the Task tool exactly once: spawn a general-purpose subagent with the prompt "Reply with exactly: SUBAGENT_OK". Then reply with whatever the subagent returned.'],
    bypass: true, timeout: 240_000,
  },
  {
    harness: 'codex', backend: 'ef.codex',
    args: ['exec', 'Use the spawn_agent tool to spawn a subagent that replies with exactly SUBAGENT_OK. Wait for it, then report what it returned.'],
    bypass: true, timeout: 240_000,
  },
  {
    harness: 'grok', backend: 'p.grok',
    args: ['-p', 'Use your Task/subagent tool exactly once to ask a subagent "reply with exactly SUBAGENT_OK", then report what it returned.', '--always-approve'],
    timeout: 240_000,
  },
  {
    harness: 'cursor', backend: 'p.cursor', install: true,
    args: ['-p', 'Use the Task tool exactly once to spawn a subagent with the prompt "Reply with exactly SUBAGENT_OK", then report what it returned.'],
    timeout: 300_000,
  },
  {
    harness: 'devin', backend: 'p.devin',
    args: ['-p', 'Use your Task/subagent tool exactly once to ask a subagent "reply with exactly SUBAGENT_OK", then report what it returned.'],
    bypass: true, timeout: 240_000,
  },
];

async function load() {
  const launch = await import('../src/gateway/launch.ts');
  return launch.planHostAgentLaunch ?? launch.default?.planHostAgentLaunch;
}

async function recentStats(since) {
  try {
    const res = await fetch(`${GW}/api/stats/requests?limit=50`);
    const rows = await res.json();
    const list = Array.isArray(rows) ? rows : rows.requests || [];
    return list.filter((r) => new Date(r.ts || r.time || r.at || 0).getTime() >= since);
  } catch { return []; }
}

async function main() {
  const planHostAgentLaunch = await load();
  const only = process.argv.slice(2);
  for (const c of CASES) {
    if (only.length && !only.includes(c.harness)) continue;
    const since = Date.now() - 2000;
    process.stdout.write(`\n=== ${c.harness} -> ${c.backend}\n`);
    let plan;
    try {
      plan = await planHostAgentLaunch(c.backend, c.harness, c.args, {
        gatewayUrl: GW, bypass: c.bypass, installCursorAgentLocal: c.install ? undefined : false,
      });
    } catch (e) {
      console.log(`LAUNCH_FAIL ${e.message}`);
      continue;
    }
    const { code, out } = await runCapture(plan.command, plan.args, {
      env: plan.env, cwd: plan.cwd, timeout: c.timeout,
    });
    plan.cleanup();
    // Strip the echoed prompt so SUBAGENT_OK only counts when a subagent emitted it.
    const scrubbed = c.args.map(String).reduce((s, a) => s.split(a).join(''), out);
    const tail = out.split('\n').filter(Boolean).slice(-12).join('\n');
    console.log(`exit=${code}${/SUBAGENT_OK/i.test(scrubbed) ? ' SUBAGENT_OK seen' : ''}`);
    console.log(tail.length > 2000 ? tail.slice(-2000) : tail);
    const stats = await recentStats(since);
    const bad = stats.filter((r) => r.status && r.status !== 'ok');
    console.log(`stats: ${stats.length} req, ${bad.length} non-ok`);
    for (const r of bad.slice(0, 5)) console.log(`  ${r.status} ${r.src || ''} -> ${r.dst || r.model || ''} ${r.error || ''}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
