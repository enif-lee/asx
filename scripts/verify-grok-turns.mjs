import { planHostAgentLaunch } from '../src/gateway/launch.ts';
import { virtualModelIdsForLaunch } from '../src/gateway/models.ts';
import { listAccounts } from '../src/storage/account-store.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const prompt = 'Reply with the single word PONG and nothing else.';

function cap(cmd, args, env, ms = 90_000) {
  return exec(cmd, args, { env, timeout: ms, maxBuffer: 4 * 1024 * 1024 })
    .then(({ stdout, stderr }) => ({ code: 0, out: stdout + '\n' + stderr }))
    .catch((e) => ({
      code: typeof e.code === 'number' ? e.code : 1,
      out: `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`,
    }));
}

let failed = 0;
for (const acct of listAccounts()) {
  const model = virtualModelIdsForLaunch(acct.name).find((id) => id.startsWith(acct.name));
  if (!model) {
    console.log('NO_MODEL', acct.name);
    failed++;
    continue;
  }
  const plan = await planHostAgentLaunch(acct.name, 'grok', [], { gatewayUrl: 'http://127.0.0.1:8080' });
  const listed = await cap(plan.command, ['models'], plan.env, 15_000);
  const hasBuiltin = /^\s*[-*]\s+grok-4\.\d+\s*$/m.test(listed.out);
  const hasVirtual = listed.out.includes(model);
  console.log(`PICKER ${acct.name} builtin4x=${hasBuiltin} virtual=${hasVirtual}`);
  if (hasBuiltin || !hasVirtual) failed++;

  const turn = await cap(plan.command, ['-m', model, '-p', prompt, '--output-format', 'json'], plan.env, 90_000);
  const expired = /session has expired|Run \/login/i.test(turn.out);
  const pong = /PONG|pong/i.test(turn.out);
  console.log(`TURN ${acct.provider}/${acct.name} code=${turn.code} pong=${pong} expired=${expired} ${turn.out.slice(0, 240).replace(/\s+/g, ' ')}`);
  if (expired || !pong) failed++;

  const resume = await cap(plan.command, ['-c', '-m', model, '-p', prompt, '--output-format', 'json'], plan.env, 90_000);
  const rp = /PONG|pong/i.test(resume.out);
  const re = /session has expired/i.test(resume.out);
  console.log(`RESUME ${acct.name} code=${resume.code} pong=${rp} expired=${re} ${resume.out.slice(0, 200).replace(/\s+/g, ' ')}`);
  if (re || !rp) failed++;
  plan.cleanup();
}
console.log(failed ? `FAILED ${failed}` : 'ALL_OK');
process.exit(failed ? 1 : 0);
