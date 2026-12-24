import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountRecord } from '../store/accounts.js';
import { ensureDir, symlinkPointsTo } from '../store/fsutil.js';
import { getAsxHome, getDefaultCodexHome } from '../store/paths.js';
import { loadSettings } from '../store/settings.js';

export function sharesCodexSessions(account: AccountRecord, settings = loadSettings()) {
  return account.kind === 'native_profile' && account.provider === 'codex'
    && (account.sessions ?? settings.sessions) === 'shared';
}

function link(home: string, source: string, name: string) {
  const dest = path.join(home, name);
  const target = path.resolve(source, name);
  if (symlinkPointsTo(dest, target)) return;
  try {
    fs.symlinkSync(target, dest);
  } catch (error) {
    if (!symlinkPointsTo(dest, target)) throw error;
  }
}

function viewPath(profile: string) {
  const key = createHash('sha256').update(path.resolve(profile)).digest('hex');
  return path.join(getAsxHome(), 'codex-session-homes', key);
}

// Once native logout removed the profile credential, a dangling link is safe.
export function prepareCodexLogin(profile: string) {
  const home = viewPath(profile);
  if (!fs.existsSync(path.join(profile, 'auth.json')) && fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory()
      && symlinkPointsTo(path.join(home, 'auth.lock'), path.join(profile, 'auth.lock'))) {
    link(home, profile, 'auth.json');
  }
}

// Codex stores absolute rollout paths. Keep this view stable across mode changes
// and profile renames/removal. Never move or replace a profile's own sessions.
export function sharedCodexHome(profile: string) {
  const root = getDefaultCodexHome();
  const config = path.join(profile, 'config.toml');
  if (fs.existsSync(config)) {
    const settings = Bun.TOML.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    if (settings.sqlite_home || (settings.cli_auth_credentials_store && settings.cli_auth_credentials_store !== 'file')) {
      throw new Error('Shared Codex sessions require default SQLite paths and file-based authentication');
    }
  }
  const home = viewPath(profile);
  ensureDir(home);
  if (fs.lstatSync(home).isSymbolicLink()) throw new Error('Invalid Codex session home');
  // An in-app logout can unlink auth.json instead of following it. Never
  // silently reattach a still-valid credential after that.
  if (symlinkPointsTo(path.join(home, 'auth.lock'), path.join(profile, 'auth.lock'))
      && !fs.lstatSync(path.join(home, 'auth.json'), { throwIfNoEntry: false })
      && fs.existsSync(path.join(profile, 'auth.json'))) {
    throw new Error('Shared Codex authentication was unlinked. Run asx codex <account> logout followed by asx codex <account> login.');
  }
  for (const dir of ['sessions', 'archived_sessions', 'thread-writer-locks']) {
    ensureDir(path.join(root, dir));
    link(home, root, dir);
  }
  // Share the native store, not auth, logs, memories or the app-server socket.
  // SQLite resolves symlinks to the same DB and WAL. Never link WAL/SHM files.
  for (const name of ['state_5.sqlite', 'thread_history_1.sqlite', 'turn_metadata_1.sqlite', 'goals_1.sqlite',
    'session_index.jsonl', 'session_index.jsonl.lock']) link(home, root, name);
  for (const name of ['auth.json', 'auth.lock', 'config.toml', 'AGENTS.md', 'skills', 'rules', 'agents', 'hooks.json']) {
    link(home, profile, name);
  }
  return home;
}
