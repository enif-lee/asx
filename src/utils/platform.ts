import os from 'node:os';
import path from 'node:path';
import fs, { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export type Platform = 'darwin' | 'win32' | 'linux' | 'other';

export function getPlatform(): Platform {
  const p = os.platform();
  if (p === 'darwin') return 'darwin';
  if (p === 'win32') return 'win32';
  if (p === 'linux') return 'linux';
  return 'other';
}

export function isMac(): boolean { return getPlatform() === 'darwin'; }

function expandHome(p: string): string {
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function getConfigBaseDir(): string {
  const plat = getPlatform();
  if (plat === 'win32') {
    return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (plat === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  // Linux / other -> XDG or ~/.config
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

export function getHomeDotDir(name: string): string {
  // ~/.name  (common for claude, codex, grok, etc.)
  return path.join(os.homedir(), `.${name}`);
}

// === Claude Code ===
export function getClaudeConfigDir(): string {
  // CLAUDE_CONFIG_DIR overrides the base (affects credentials on non-mac)
  if (process.env.CLAUDE_CONFIG_DIR) {
    return expandHome(process.env.CLAUDE_CONFIG_DIR);
  }
  return getHomeDotDir('claude');
}

export function getClaudeCredentialsPath(): string {
  const base = getClaudeConfigDir();
  // On mac the real creds are in Keychain; this path is used on Linux/Win (and as fallback)
  return path.join(base, '.credentials.json');
}

// === Codex ===
export function getCodexHome(): string {
  if (process.env.CODEX_HOME) return expandHome(process.env.CODEX_HOME);
  return getHomeDotDir('codex');
}

export function getCodexAuthPath(): string {
  return path.join(getCodexHome(), 'auth.json');
}

// === Grok ===
export function getGrokHome(): string {
  if (process.env.GROK_HOME) return expandHome(process.env.GROK_HOME);
  return getHomeDotDir('grok');
}

export function getGrokAuthPath(): string {
  return path.join(getGrokHome(), 'auth.json');
}

// === Pi coding agent (https://pi.dev) ===
// Config lives under PI_CODING_AGENT_DIR (default ~/.pi/agent): auth.json, models.json, sessions/, …
export function getPiAgentDir(): string {
  if (process.env.PI_CODING_AGENT_DIR) return expandHome(process.env.PI_CODING_AGENT_DIR);
  return path.join(getHomeDotDir('pi'), 'agent');
}

export function getPiAuthPath(): string {
  return path.join(getPiAgentDir(), 'auth.json');
}

/** Cursor desktop `state.vscdb` (holds cursorAuth/accessToken). Override with ASX_CURSOR_VSCDB. */
export function getCursorStateVscdbPath(): string {
  const override = (process.env.ASX_CURSOR_VSCDB || '').trim();
  if (override) return expandHome(override);
  return path.join(getConfigBaseDir(), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

/**
 * cursor-agent CLI auth.json after `cursor-agent login`.
 * Darwin: ~/.cursor/auth.json  Linux: ~/.config/cursor/auth.json
 */
export function getCursorCliAuthPath(): string {
  const override = (process.env.ASX_CURSOR_AUTH_FILE || '').trim();
  if (override) return expandHome(override);
  const plat = getPlatform();
  if (plat === 'darwin') return path.join(os.homedir(), '.cursor', 'auth.json');
  if (plat === 'win32') {
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appdata, 'Cursor', 'auth.json');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'cursor', 'auth.json');
}

// === Devin CLI (https://devin.ai) ===
// Auth lives in XDG data dir: $XDG_DATA_HOME/devin/credentials.toml
// (default ~/.local/share/devin/credentials.toml), holding windsurf_api_key
// plus server URLs. Settings live under XDG_CONFIG_HOME/devin/.
export function getDevinDataDir(): string {
  const xdg = (process.env.XDG_DATA_HOME || '').trim();
  if (xdg) return path.join(expandHome(xdg), 'devin');
  return path.join(os.homedir(), '.local', 'share', 'devin');
}

export function getDevinCredentialsPath(): string {
  return path.join(getDevinDataDir(), 'credentials.toml');
}

export function getDevinConfigDir(): string {
  // Devin honors XDG on all platforms (macOS included: ~/.config/devin).
  const xdg = (process.env.XDG_CONFIG_HOME || '').trim();
  if (xdg) return path.join(expandHome(xdg), 'devin');
  return path.join(os.homedir(), '.config', 'devin');
}

// === Antigravity (agy) ===
export function getAgyHome(): string {
  return getHomeDotDir('gemini');
}

export function getAgyAuthPath(): string {
  return path.join(getAgyHome(), 'oauth_creds.json');
}

export function getAgyAccountsPath(): string {
  return path.join(getAgyHome(), 'google_accounts.json');
}

// Backward-compat aliases
export const getGeminiHome = getAgyHome;
export const getGeminiAuthPath = getAgyAuthPath;
export const getGeminiAccountsPath = getAgyAccountsPath;


// Generic helper to ensure parent dir
export function ensureDirFor(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function getAsxConfigDir(): string {
  // Our own config dir for metadata (not secrets)
  const base = getConfigBaseDir();
  return path.join(base, 'asx');
}

export function getAsxAccountsPath(): string {
  return path.join(getAsxConfigDir(), 'accounts.json');
}

// Persistent per-profile home directories live here. Isolated agent profiles use
// this as the native CLI home (CODEX_HOME/CLAUDE_CONFIG_DIR/GROK_HOME). Claude on
// macOS stores the OAuth secret in the matching hashed Keychain service.
export function getAsxProfilesDir(): string {
  return path.join(getAsxConfigDir(), 'profiles');
}

// Read the installed grok CLI version from ~/.grok/version.json, with a fallback
// to `grok --version` and then a recent pinned version if both are unavailable.
// Used so the proxy/backend headers (x-grok-client-version, User-Agent) match
// the real binary.
export function getGrokVersion(): string {
  try {
    const vp = path.join(getGrokHome(), 'version.json');
    if (existsSync(vp)) {
      const d = JSON.parse(fs.readFileSync(vp, 'utf8'));
      const v = d.version || d.stable_version;
      if (typeof v === 'string' && v.trim() && /^\d+\./.test(v.trim())) return v.trim();
    }
  } catch {}
  try {
    // `grok --version` prints e.g. "grok 0.2.99 (b1b49ccb71)" — take the first semver-ish token.
    const out = execFileSync('grok', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString();
    for (const tok of out.split(/\s+/)) {
      const t = tok.trim().replace(/[,;]+$/, '');
      if (/^\d+\.\d+/.test(t) && /^[\dA-Za-z.+-]+$/.test(t)) return t;
    }
  } catch {}
  return '0.2.99'; // recent fallback; bump if the proxy ever rejects it
}

// Installed cursor-agent CLI version for the usage-summary User-Agent
// (e.g. "cursor-agent/2026.07.07"). Falls back to a pinned recent version.
export function getCursorAgentVersion(): string {
  try {
    const out = execFileSync('cursor-agent', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString();
    for (const tok of out.split(/\s+/)) {
      const t = tok.trim().replace(/[,;()]+$/, '').replace(/^v/, '');
      if (/^\d{4}\.\d{2}\.\d{2}/.test(t) || /^\d+\.\d+\.\d+/.test(t)) return t;
    }
    const m = out.match(/(\d{4}\.\d{2}\.\d{2}[.\-\w]*)/);
    if (m) return m[1];
  } catch {}
  return '2026.07.07';
}
