import { spawn } from 'node:child_process';
import { planHostAgentLaunch } from '../src/gateway/launch.ts';
import { listAccounts } from '../src/storage/account-store.ts';
import { virtualModelIdsForLaunch } from '../src/gateway/models.ts';
import { slugPresentedModelId } from '../src/proxy/model-id.ts';

const acct = listAccounts().find((a) => a.provider === 'devin') || listAccounts()[0];
const virtual = virtualModelIdsForLaunch(acct.name).find((id) => id.startsWith(acct.name));
const model = slugPresentedModelId(virtual);
const plan = await planHostAgentLaunch(acct.name, 'devin', [], {
  gatewayUrl: process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080',
  installCursorAgentLocal: false,
});
console.log({ acct: acct.name, virtual, model, DEVIN_MODEL: plan.env.DEVIN_MODEL });

function run(args, ms = 90_000) {
  return new Promise((resolve) => {
    const child = spawn(plan.command, args, { env: plan.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const t = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, ms);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out: out.replace(/\s+/g, ' ').slice(0, 800) });
    });
  });
}

console.log('T1', await run([
  '-p', 'Reply with the single word PONG and nothing else.',
  '--permission-mode', 'dangerous',
]));
try {
  const fs = await import('node:fs');
  const logDir = `${plan.env.XDG_DATA_HOME}/devin/cli/logs`;
  const files = fs.readdirSync(logDir).filter((f) => f.endsWith('.log')).sort();
  for (const f of files.slice(-2)) {
    const lines = fs.readFileSync(`${logDir}/${f}`, 'utf8').split('\n')
      .filter((l) => /error|ERROR|WARN|GetChat|timestamp|decode|PONG|delta/i.test(l));
    console.log('LOG', f);
    console.log(lines.slice(-30).join('\n'));
  }
} catch (e) {
  console.log('NOLOG', e.message);
}
plan.cleanup();
