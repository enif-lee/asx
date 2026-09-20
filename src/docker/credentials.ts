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
 * Home-relative credential candidates per provider, best first.
 * - claude: real OAuth tokens live in `.claude/.credentials.json`;
 *   `.claude.json` is CLI state (written on startup even when OAuth never
 *   completes — it only counts via the content check below) and the undotted
 *   `credentials.json` predates the real path.
 * - agy (Antigravity ≥1.2): file token storage at
 *   `.gemini/antigravity-cli/antigravity-oauth-token` (no keyring/D-Bus in the
 *   vault container); `.gemini/oauth_creds.json` is where `asx login` writes
 *   API-key credentials — the agy CLI never reads it.
 * - pi: the TUI stores auth at `$PI_CODING_AGENT_DIR/auth.json` (`~/.pi/agent`
 *   by default); `.pi/credentials.json` is asx's own store (PI_AUTH_JSON path).
 */
function credRelCandidates(provider: string): string[] {
  switch (provider.toLowerCase()) {
    case 'claude':
      return ['.claude/.credentials.json', '.claude.json', '.claude/credentials.json'];
    case 'agy':
    case 'gemini':
      return ['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/oauth_creds.json'];
    case 'grok':
      return ['.grok/credentials.json', '.grok/auth.json'];
    case 'cursor':
      return ['.config/cursor/auth.json', '.cursor/auth.json'];
    case 'pi':
      return ['.pi/agent/auth.json', '.pi/credentials.json'];
    default:
      return [providerCredRelPath(provider)];
  }
}

/**
 * True when file content carries a usable credential for the provider. A
 * non-empty file is not enough: CLIs create auth/config files at startup or
 * leave null-token stubs after an aborted login (e.g. claude's `.claude.json`
 * state file), so JSON objects must contain at least one field the adapters
 * actually consume. Non-JSON content (raw API keys, TOML, bare JWTs) is
 * accepted as-is.
 */
export function hasUsableCredential(provider: string, raw: string): boolean {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return true;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return true;
  const str = (v: any) => typeof v === 'string' && v.trim().length > 0;
  switch (provider.toLowerCase()) {
    case 'claude':
      return (
        !!(data.claudeAiOauth && typeof data.claudeAiOauth === 'object') ||
        data.type === 'claude-code-oauth-token' ||
        str(data.accessToken)
      );
    case 'codex':
      return (
        !!(data.tokens && typeof data.tokens === 'object' && Object.values(data.tokens).some(str)) ||
        str(data.OPENAI_API_KEY) || str(data.access_token) || str(data.id_token) ||
        str(data.refresh_token) || str(data.apiKey) || str(data.api_key)
      );
    case 'grok':
      return (
        str(data.key) || str(data.access_token) || str(data.accessToken) ||
        Object.values(data).some((v: any) => v && typeof v === 'object' && str(v.key))
      );
    case 'cursor':
      return (
        str(data.accessToken) || str(data.access_token) || str(data.token) ||
        str(data.apiKey) || str(data.tokens?.access_token)
      );
    case 'agy':
    case 'gemini': {
      const t = data.token && typeof data.token === 'object' ? data.token : data;
      return (
        str(t.access_token) || str(t.accessToken) || str(t.refresh_token) ||
        str(t.refreshToken) || str(t.key) || str(t.api_key) || str(t.apiKey)
      );
    }
    default:
      return Object.keys(data).length > 0;
  }
}

export async function readVaultCredential(username: string, provider: string): Promise<string | null> {
  const usable = (raw: string | null) => (raw && hasUsableCredential(provider, raw) ? raw : null);

  if (isInVaultContainer()) {
    for (const rel of credRelCandidates(provider)) {
      const hit = usable(await readLocalFile(path.join(vaultHomeRoot(), username, rel)));
      if (hit) return hit;
    }
    return null;
  }

  for (const rel of credRelCandidates(provider)) {
    const fRes = await execInVault(['cat', path.posix.join(vaultHomeRoot(), username, rel)], { user: username });
    const hit = usable(fRes.code === 0 && fRes.stdout.trim().length > 0 ? fRes.stdout.trim() : null);
    if (hit) return hit;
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
