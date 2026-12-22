import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { claudeKeychainService, deleteKeychainPassword, isMacOS, readKeychainPassword, writeKeychainPassword } from '../platform/macos-keychain.js';
import { getLiveProfilePids, registerProfilePid } from '../platform/process.js';
import {
  checkIdentity, registrationLock, registrationProfile, upsertAccount, validateRegistration, type AccountRecord,
} from '../store/accounts.js';
import { atomicWriteText, ensureDir } from '../store/fsutil.js';
import { withDirLock } from '../store/lock.js';
import { getLocksDir } from '../store/paths.js';
import type { LoginOptions } from './types.js';

const loginFlags: Record<string, string[]> = {
  claude: ['browser', 'email', 'sso', 'claudeai', 'console', 'longLived'],
  codex: ['deviceAuth', 'withApiKey', 'withAccessToken'],
  grok: ['deviceAuth', 'oauth'],
  devin: ['forceManualTokenFlow'],
  agy: ['fromLive'],
};

export function validateLoginOptions(provider: string, options: LoginOptions): void {
  const flags = Object.entries(options).filter(([key, v]) => key !== 'label' && v !== false && v != null)
    .map(([key]) => key);
  for (const key of flags) {
    if (!loginFlags[provider]?.includes(key)) {
      const flag = key.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
      throw new Error(`--${flag} is not available for ${provider} login`);
    }
  }
  const modes = flags.filter(key => !['browser', 'email', 'sso'].includes(key));
  if (modes.length > 1 || (options.longLived && flags.length > 1)) {
    throw new Error('Choose a single login method');
  }
}

export function loginEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    'ASX_AGY_OAUTH_CLIENT_SECRET', 'ASX_ZAI_API_KEY', 'PI_AUTH_JSON',
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'XAI_API_KEY', 'GROK_API_KEY',
    'DEVIN_API_KEY', 'WINDSURF_API_KEY',
  ]) delete env[key];
  return env;
}

// Keep the event loop free for lock heartbeats throughout the interactive flow.
export async function runLogin(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<void> {
  const child = spawn(binary, args, { cwd, env, stdio: 'inherit' });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${binary} login exited with ${signal ?? 'code ' + code}`));
      });
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

export function readOptional(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function replaceFile(file: string, raw: string | null): void {
  if (raw === null) fs.rmSync(file, { force: true });
  else atomicWriteText(file, raw);
}

// The registration in accounts.json is the commit point. Keep the old credentials
// available for rollback if a later file write or the registration itself fails.
export function commitFiles<T>(dir: string, files: Record<string, string | null>, commit: () => T): T {
  const previous = new Map<string, string | null>();
  try {
    for (const [name, value] of Object.entries(files)) {
      const file = path.join(dir, name);
      const old = readOptional(file);
      if (old === value) continue;
      replaceFile(file, value);
      previous.set(file, old);
    }
    return commit();
  } catch (error) {
    for (const [file, raw] of previous) replaceFile(file, raw);
    throw error;
  }
}

interface LoginResult {
  identity?: AccountRecord['identity'];
  files: Record<string, string | null>;
}

export async function nativeLogin(
  provider: string,
  name: string,
  options: LoginOptions,
  authenticate: (dir: string, profile: string) => Promise<LoginResult>,
): Promise<AccountRecord> {
  validateRegistration(provider, name, 'native_profile');
  return withDirLock(registrationLock(name), () =>
    withDirLock(path.join(getLocksDir(), `consume-${name}.lock`), async () => {
      const existing = validateRegistration(provider, name, 'native_profile');
      const profileDir = registrationProfile(provider, name, existing);
      if (getLiveProfilePids(profileDir).length) throw new Error(`Exit running sessions for "${name}" before login.`);
      const service = provider === 'claude' && isMacOS() ? claudeKeychainService(profileDir) : null;
      if (!existing && service && readKeychainPassword(service) !== null) {
        throw new Error('Target profile already has a Keychain credential. Choose a different name.');
      }
      ensureDir(profileDir);
      // A new login must produce its own credential. Never accept a stale file
      // left over from a previous successful login or overwrite it on cancellation.
      const dir = existing ? fs.mkdtempSync(path.join(profileDir, '.login-')) : profileDir;
      const unregister = registerProfilePid(profileDir, process.pid);
      let saved = false;
      try {
        const { identity, files } = await authenticate(dir, profileDir);
        checkIdentity(existing, identity);
        const record = commitFiles(profileDir, files, () => {
          // A previous Keychain item would shadow the replacement file. Only
          // clear it at commit, and restore the original item on failure.
          const old = existing && service ? readKeychainPassword(service) : null;
          if (service && old !== null && !deleteKeychainPassword(service)) {
            throw new Error('Could not clear previous Claude Keychain item');
          }
          try {
            return upsertAccount(
              { name, provider, kind: 'native_profile', profileDir, identity, label: options.label },
              { setActive: true },
            );
          } catch (error) {
            if (service && old !== null) writeKeychainPassword(service, old);
            throw error;
          }
        });
        saved = true;
        return record;
      } finally {
        unregister();
        if (existing || !saved) {
          if (provider === 'claude' && isMacOS() && !deleteKeychainPassword(claudeKeychainService(dir))) {
            console.warn('Could not remove temporary Claude Keychain item.');
          }
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            console.warn(`Could not remove temporary login directory ${dir}`);
          }
        }
      }
    }, { timeoutMs: 60_000 }),
  );
}
