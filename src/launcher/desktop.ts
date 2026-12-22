import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { registerProfilePid } from '../platform/process.js';
import { getAccount, registrationLock } from '../store/accounts.js';
import { withDirLock } from '../store/lock.js';
import { ensureDir } from '../store/fsutil.js';
import { buildLaunchPlan } from './run.js';

export function desktopAccount(name: string) {
  const account = getAccount(name);
  if (!account || account.disabled) throw new Error(`No enabled account named "${name}"`);
  if (account.kind !== 'native_profile' || (account.provider !== 'codex' && account.provider !== 'claude')) {
    throw new Error('Isolated desktop launch requires a native Codex or Claude account.');
  }
  return account;
}

export function desktopPlan(account: ReturnType<typeof desktopAccount>) {
  const plan = buildLaunchPlan(account.provider, account);
  delete plan.env.CLAUDE_CODE_OAUTH_TOKEN;
  const profileDir = plan.profileDir!;
  const data = path.join(profileDir, 'desktop-user-data');
  ensureDir(data, 0o700);
  if (account.provider === 'codex') plan.env.CODEX_ELECTRON_USER_DATA_PATH = data;
  return { profileDir, env: plan.env, args: [`--user-data-dir=${data}`] };
}

export async function launchDesktop(name: string) {
  await withDirLock(registrationLock(name), async () => {
    const account = desktopAccount(name);
    const app = account.provider === 'claude' ? 'Claude' : 'ChatGPT';
    const binary = `/Applications/${app}.app/Contents/MacOS/${app}`;
    if (process.platform !== 'darwin' || !fs.existsSync(binary)) {
      throw new Error(`Install ${app}.app in /Applications on macOS to launch this profile.`);
    }
    const plan = desktopPlan(account);
    // Track the app itself, not a short-lived "open" process. The PID scan removes stale markers.
    const child = spawn(binary, plan.args, { env: plan.env, detached: true, stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    registerProfilePid(plan.profileDir, child.pid!);
    child.unref();
    if (account.provider === 'claude') {
      console.error('Claude Desktop requires a separate sign-in for each profile. CLI credentials are not transferred.');
    }
  });
}
