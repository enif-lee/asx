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

// === Grok ===
// Host home is only used to read the installed CLI version for API headers
// (never credentials — those live in the vault container).
export function getGrokHome(): string {
  if (process.env.GROK_HOME) return expandHome(process.env.GROK_HOME);
  return path.join(os.homedir(), '.grok');
}

// Generic helper to ensure parent dir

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
