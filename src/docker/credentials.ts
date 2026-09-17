import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { execInVault, isInVaultContainer } from './container.js';

const execFileAsync = promisify(execFile);

export function vaultHomeRoot(): string {
  return process.env.ASX_VAULT_HOME_ROOT || '/home';
}

export function getProviderCredPath(username: string, provider: string): string {
  return path.join(vaultHomeRoot(), username, providerCredRelPath(provider));
}

function providerCredRelPath(provider: string): string {
  const norm = provider.toLowerCase();
  switch (norm) {
    case 'claude':
      // Canonical write target: Claude Code stores OAuth tokens here. Writes
      // must land on the file readVaultCredential prefers (.claude.json is CLI
      // state — writing creds there clobbers state and is never read back).
      return path.join('.claude', '.credentials.json');
    case 'codex':
      return path.join('.codex', 'auth.json');
    case 'agy':
    case 'gemini':
      return path.join('.gemini', 'oauth_creds.json');
    case 'grok':
      return path.join('.grok', 'credentials.json');
    case 'cursor':
      // cursor-agent (Linux): $XDG_CONFIG_HOME/cursor/auth.json
      return path.join('.config', 'cursor', 'auth.json');
    case 'devin':
      // Devin CLI (Linux): $XDG_DATA_HOME/devin/credentials.toml
      return path.join('.local', 'share', 'devin', 'credentials.toml');
    default:
      return path.join(`.${norm}`, 'credentials.json');
  }
}

async function readLocalFile(filePath: string): Promise<string | null> {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Candidate credential files, best first. Claude's real OAuth tokens live in
 * `.claude/.credentials.json`; `.claude.json` is CLI state (no tokens) and the
 * undotted `credentials.json` fallback predates the real path.
 */
function claudeCredCandidates(username: string): string[] {
  const home = path.join(vaultHomeRoot(), username);
  return [
    path.join(home, '.claude', '.credentials.json'),
    path.join(home, '.claude.json'),
    path.join(home, '.claude', 'credentials.json'),
  ];
}

/**
 * agy (Antigravity CLI ≥1.2) stores its OAuth token via file token storage at
 * `.gemini/antigravity-cli/antigravity-oauth-token` (no keyring/D-Bus in the
 * vault container). `.gemini/oauth_creds.json` is where `asx login` writes
 * API-key credentials — the agy CLI never reads it.
 */
function agyCredCandidates(username: string): string[] {
  const home = path.join(vaultHomeRoot(), username);
  return [
    path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    path.join(home, '.gemini', 'oauth_creds.json'),
  ];
}

export async function readVaultCredential(username: string, provider: string): Promise<string | null> {
  const filePath = getProviderCredPath(username, provider);

  if (isInVaultContainer()) {
    if (provider.toLowerCase() === 'claude') {
      for (const cand of claudeCredCandidates(username)) {
        const hit = await readLocalFile(cand);
        if (hit) return hit;
      }
      return null;
    }
    if (provider.toLowerCase() === 'agy' || provider.toLowerCase() === 'gemini') {
      for (const cand of agyCredCandidates(username)) {
        const hit = await readLocalFile(cand);
        if (hit) return hit;
      }
      return null;
    }
    const direct = await readLocalFile(filePath);
    if (direct) return direct;
    if (provider.toLowerCase() === 'grok') {
      return readLocalFile(path.join(vaultHomeRoot(), username, '.grok', 'auth.json'));
    }
    if (provider.toLowerCase() === 'cursor') {
      return readLocalFile(path.join(vaultHomeRoot(), username, '.cursor', 'auth.json'));
    }
    return null;
  }

  if (provider.toLowerCase() === 'claude') {
    for (const cand of ['.claude/.credentials.json', '.claude.json', '.claude/credentials.json']) {
      const fRes = await execInVault(['cat', path.posix.join('/home', username, cand)], { user: username });
      if (fRes.code === 0 && fRes.stdout.trim().length > 0) {
        return fRes.stdout.trim();
      }
    }
    return null;
  }

  if (provider.toLowerCase() === 'agy' || provider.toLowerCase() === 'gemini') {
    for (const cand of ['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/oauth_creds.json']) {
      const fRes = await execInVault(['cat', path.posix.join('/home', username, cand)], { user: username });
      if (fRes.code === 0 && fRes.stdout.trim().length > 0) {
        return fRes.stdout.trim();
      }
    }
    return null;
  }

  const res = await execInVault(['cat', filePath], { user: username });
  if (res.code === 0 && res.stdout.trim().length > 0) {
    return res.stdout.trim();
  }

  if (provider.toLowerCase() === 'grok') {
    const fallbackPath = path.posix.join('/home', username, '.grok', 'auth.json');
    const fRes = await execInVault(['cat', fallbackPath], { user: username });
    if (fRes.code === 0 && fRes.stdout.trim().length > 0) {
      return fRes.stdout.trim();
    }
  }

  if (provider.toLowerCase() === 'cursor') {
    const fallbackPath = path.posix.join('/home', username, '.cursor', 'auth.json');
    const fRes = await execInVault(['cat', fallbackPath], { user: username });
    if (fRes.code === 0 && fRes.stdout.trim().length > 0) {
      return fRes.stdout.trim();
    }
  }

  return null;
}

async function writeLocalVaultCredential(username: string, relHomePath: string, content: string): Promise<void> {
  const filePath = path.join(vaultHomeRoot(), username, relHomePath);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
  try {
    await execFileAsync('chown', ['-R', `${username}:${username}`, path.join(vaultHomeRoot(), username)], { timeout: 3000 });
  } catch { /* tests and missing users: file is still written */ }
}

/**
 * Write a file under the vault user's home by home-relative path — for
 * provider-specific files that are not the canonical credential target
 * (e.g. agy's `.gemini/antigravity-cli/antigravity-oauth-token`).
 */
export async function writeVaultHomeFile(
  username: string,
  relHomePath: string,
  content: string,
): Promise<void> {
  if (isInVaultContainer()) {
    await writeLocalVaultCredential(username, relHomePath, content);
    return;
  }

  const filePath = path.posix.join('/home', username, relHomePath.split(path.sep).join('/'));
  const dir = path.posix.dirname(filePath);

  await execInVault(['mkdir', '-p', dir], { user: username });

  const b64 = Buffer.from(content).toString('base64');
  const script = `echo "${b64}" | base64 -d > "${filePath}" && chmod 600 "${filePath}" && chown ${username}:${username} "${filePath}"`;

  const res = await execInVault(['bash', '-c', script]);
  if (res.code !== 0) {
    throw new Error(`Failed to write vault file ${relHomePath} under ${username}: ${res.stderr || res.stdout}`);
  }
}

export async function writeVaultCredential(
  username: string,
  provider: string,
  content: string
): Promise<void> {
  return writeVaultHomeFile(username, providerCredRelPath(provider), content);
}
