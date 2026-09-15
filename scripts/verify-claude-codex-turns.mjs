import { planHostAgentLaunch } from '../src/gateway/launch.ts';
import { virtualModelIdsForLaunch } from '../src/gateway/models.ts';
import { listAccounts } from '../src/storage/account-store.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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
for (const harness of ['claude', 'codex']) {
  for (const acct of listAccounts()) {
    const model = virtualModelIdsForLaunch(acct.name).find((id) => id.startsWith(acct.name));
    if (!model) continue;
    const plan = await planHostAgentLaunch(acct.name, harness, [], { gatewayUrl: 'http://127.0.0.1:8080' });
    const args = harness === 'claude'
      ? ['-p', prompt, '--model', model, '--output-format', 'json']
      : ['exec', '--skip-git-repo-check', '-m', model, prompt];
    const turn = await cap(plan.command, args, plan.env, 90_000);
    const expired = /session has expired|Run \/login|Not logged in/i.test(turn.out);
    const pong = /PONG|pong/i.test(turn.out);
    console.log(`TURN ${harness}×${acct.provider} code=${turn.code} pong=${pong} expired=${expired} ${turn.out.slice(0, 220).replace(/\s+/g, ' ')}`);
    if (expired) failed++;
    if (!pong && !/permission_denied|resource_exhausted|rate.?limit/i.test(turn.out)) failed++;

    const rargs = harness === 'claude'
      ? ['-c', '-p', prompt, '--model', model]
      : ['exec', 'resume', '--last', prompt];
    const resume = await cap(plan.command, rargs, plan.env, 90_000);
    console.log(`RESUME ${harness}×${acct.provider} code=${resume.code} pong=${/PONG|pong/i.test(resume.out)} ${resume.out.slice(0, 180).replace(/\s+/g, ' ')}`);
    plan.cleanup();
  }
}

const grokSessions = path.join(os.homedir(), '.grok', 'sessions');
const persisted = fs.existsSync(grokSessions);
console.log(`GROK_SESSIONS_PERSIST dir=${grokSessions} exists=${persisted}`);
console.log(failed ? `FAILED ${failed}` : 'ALL_OK');
process.exit(failed ? 1 : 0);
