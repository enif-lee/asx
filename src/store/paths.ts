import os from 'node:os';
import path from 'node:path';

// This module runs under src/store in development and inside dist/cli.js in a release.
const bundled = path.basename(import.meta.dir) === 'dist';
export const packageRoot = path.resolve(import.meta.dir, bundled ? '..' : '../..');
export const daemonSource = path.join(packageRoot, 'src/daemon-entry.ts');
export const daemonBundle = path.join(packageRoot, 'dist/asx-daemon.js');
export const daemonEntry = bundled ? daemonBundle : daemonSource;

export function getAsxHome(): string {
  const override = process.env.ASX_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.asx');
}

export function getAccountsPath(): string {
  return path.join(getAsxHome(), 'accounts.json');
}

export function getSettingsPath(): string {
  return path.join(getAsxHome(), 'settings.json');
}

export function getIntegrationsPath(): string {
  return path.join(getAsxHome(), 'integrations.json');
}

export function getSqlitePath(): string {
  return path.join(getAsxHome(), 'stats.sqlite');
}

export function getProfilesRoot(): string {
  return path.join(getAsxHome(), 'profiles');
}

export function getProfileDir(provider: string, accountName: string): string {
  return path.join(getProfilesRoot(), provider.toLowerCase(), accountName);
}

export function getLocksDir(): string {
  return path.join(getAsxHome(), 'locks');
}

export function getUnclaimedDir(): string {
  return path.join(getAsxHome(), 'unclaimed');
}

export function getLogsDir(): string {
  return path.join(getAsxHome(), 'logs');
}

export function getDaemonLogPath(): string {
  return path.join(getLogsDir(), 'daemon.log');
}

export function getDaemonPidPath(): string {
  return path.join(getAsxHome(), 'daemon.pid');
}

export function getDefaultClaudeHome(): string {
  return path.join(os.homedir(), '.claude');
}

export function getDefaultCodexHome(): string {
  return path.join(os.homedir(), '.codex');
}

export function getDefaultAgyDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

// The live slot is shared by every ASX_HOME using this OS user's agy installation.
export function getAgySlotLock(): string {
  return path.join(getDefaultAgyDir(), '.asx-slot.lock');
}

export function getDefaultAgyTokenPath(): string {
  return path.join(getDefaultAgyDir(), 'antigravity-oauth-token');
}

export const systemHomes: Record<string, () => string> = {
  codex: getDefaultCodexHome,
  claude: getDefaultClaudeHome,
  agy: getDefaultAgyDir,
  gemini: () => path.join(os.homedir(), '.gemini'),
  grok: () => path.join(os.homedir(), '.grok'),
};
