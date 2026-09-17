import { execInVault } from './container.js';
import { listAccounts } from '../storage/account-store.js';
import type { VaultUser } from './types.js';

/** Image/system accounts that must never be reused as vault POSIX users. */
const RESERVED_VAULT_USERS = new Set([
  'root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail',
  'news', 'uucp', 'proxy', 'www-data', 'backup', 'list', 'irc', 'gnats',
  'nobody', 'node', 'ubuntu', 'admin', 'sshd', 'systemd-network', 'messagebus',
]);

/**
 * One Linux user per asx account. Do not use the `personal` prefix of
 * `personal.cursor` / `personal.codex` — those would share /home/personal.
 */
export function vaultUsernameForAccount(accountName: string): string {
  let u = accountName.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
  u = u.replace(/^[._-]+/, '').replace(/[._-]+$/, '') || 'asx';
  if (/^[0-9]/.test(u)) u = `u_${u}`;
  if (RESERVED_VAULT_USERS.has(u)) u = `asx_${u}`;
  if (u.length > 32) {
    u = u.slice(0, 32).replace(/[._-]+$/, '') || u.slice(0, 32);
    if (RESERVED_VAULT_USERS.has(u)) u = `asx_${u}`.slice(0, 32);
  }
  return u;
}

export async function ensureVaultUser(username: string): Promise<VaultUser> {
  // Validate username format (safe linux username)
  if (!/^[a-zA-Z0-9._-]+$/.test(username)) {
    throw new Error(`Invalid Linux username for vault: "${username}". Use alphanumeric, dots, underscores, or dashes.`);
  }

  // Check if user already exists
  const check = await execInVault(['id', '-u', username]);
  if (check.code !== 0) {
    // User does not exist, create it with home directory
    const create = await execInVault(['useradd', '-m', '-s', '/bin/bash', username]);
    if (create.code !== 0) {
      throw new Error(`Failed to create vault user "${username}": ${create.stderr || create.stdout}`);
    }

    // Set up default agent config directories
    await execInVault([
      'bash', '-c',
      `mkdir -p /home/${username}/.claude /home/${username}/.codex /home/${username}/.gemini /home/${username}/.cursor /home/${username}/.config/cursor /home/${username}/.grok && chown -R ${username}:${username} /home/${username}`
    ]);
  }

  // Get UID
  const idRes = await execInVault(['id', '-u', username]);
  const uid = Number(idRes.stdout.trim()) || undefined;

  const creds = await inspectUserCredentials(username);

  return {
    username,
    uid,
    homeDir: `/home/${username}`,
    credentials: creds,
  };
}

export async function listVaultUsers(): Promise<VaultUser[]> {
  const res = await execInVault(['cat', '/etc/passwd']);
  if (res.code !== 0) return [];

  const users: VaultUser[] = [];
  const lines = res.stdout.split('\n');

  for (const line of lines) {
    const parts = line.split(':');
    if (parts.length < 6) continue;
    const username = parts[0];
    const uid = Number(parts[2]);
    const homeDir = parts[5];

    // Filter normal users (UID >= 1000 and home under /home)
    if (uid >= 1000 && homeDir.startsWith('/home/') && username !== 'nobody') {
      const credentials = await inspectUserCredentials(username);
      users.push({
        username,
        uid,
        homeDir,
        credentials,
      });
    }
  }

  return users;
}

export async function deleteVaultUser(username: string, removeHome = false): Promise<boolean> {
  const args = ['userdel'];
  if (removeHome) args.push('-r');
  args.push(username);

  const res = await execInVault(args);
  return res.code === 0;
}

export async function inspectUserCredentials(username: string): Promise<VaultUser['credentials']> {
  const checkCmd = `
    echo -n "claude:"
    ([ -f /home/${username}/.claude/.credentials.json ] || [ -f /home/${username}/.claude.json ] || [ -f /home/${username}/.claude/credentials.json ]) && echo "1" || echo "0"

    echo -n "codex:"
    ([ -f /home/${username}/.codex/auth.json ] || [ -f /home/${username}/.codex/config.json ]) && echo "1" || echo "0"

    echo -n "agy:"
    ([ -f /home/${username}/.gemini/antigravity-cli/antigravity-oauth-token ] || [ -f /home/${username}/.gemini/oauth_creds.json ] || [ -f /home/${username}/.gemini/antigravity-cli/settings.json ]) && echo "1" || echo "0"

    echo -n "grok:"
    ([ -f /home/${username}/.grok/auth.json ] || [ -f /home/${username}/.grok/credentials.json ]) && echo "1" || echo "0"

    echo -n "cursor:"
    ([ -f /home/${username}/.config/cursor/auth.json ] || [ -f /home/${username}/.cursor/auth.json ] || [ -f /home/${username}/.cursor/settings.json ]) && echo "1" || echo "0"
  `;

  const res = await execInVault(['bash', '-c', checkCmd], { user: username });
  const creds: VaultUser['credentials'] = {};

  if (res.code === 0) {
    for (const line of res.stdout.split('\n')) {
      const [k, v] = line.trim().split(':');
      if (k && v !== undefined) {
        creds[k] = v === '1';
      }
    }
  }

  return creds;
}

/**
 * Recreate POSIX users wiped by a fresh vault image. /home/* persists in the
 * volume, so after a container recreate every known vault account still has a
 * home dir but no Linux user — execInVault as that user (usage, refresh,
 * login status) fails until the user exists again.
 *
 * Idempotent: existing users are untouched; ensureVaultUser also re-fixes
 * home-dir ownership (fresh images assign new UIDs).
 */
export async function reprovisionVaultUsers(): Promise<string[]> {
  let accounts: Array<{ profileType?: string; vaultUser?: string }>;
  try {
    accounts = listAccounts();
  } catch {
    return [];
  }
  const users = new Set<string>();
  for (const a of accounts) {
    const u = a.vaultUser;
    if (a.profileType === 'vault' && typeof u === 'string' && /^[a-zA-Z0-9._-]+$/.test(u)) {
      users.add(u);
    }
  }
  const fixed: string[] = [];
  for (const u of users) {
    try {
      const check = await execInVault(['id', '-u', u]);
      if (check.code === 0) continue;
      await ensureVaultUser(u);
      fixed.push(u);
    } catch {
      // One bad account must not block the rest.
    }
  }
  return fixed;
}
