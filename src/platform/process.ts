import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../store/fsutil.js';

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

function pidsDirFor(profileDir: string): string {
  return path.join(profileDir, '.asx-pids');
}

export function registerProfilePid(profileDir: string, pid: number, terminalCwd?: string, bypass?: boolean): () => void {
  const dir = pidsDirFor(profileDir);
  ensureDir(dir, 0o700);
  const file = path.join(dir, `${pid}.pid`);
  // A detached Codex MCP server cannot measure its launching terminal.
  const track = terminalCwd && process.stdout.isTTY;
  const writeMarker = () => {
    const info = track ? JSON.stringify({ cwd: terminalCwd, columns: process.stdout.columns, bypass }) : '';
    try {
      fs.writeFileSync(file, `${pid}\n${info}`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // non-fatal
    }
  };
  writeMarker();
  if (track) process.stdout.on('resize', writeMarker);
  return () => {
    if (track) process.stdout.off('resize', writeMarker);
    try {
      fs.unlinkSync(file);
    } catch {
      // already removed
    }
  };
}

/**
 * Scan live PIDs owning a profile directory:
 * 1) ASX launcher PID markers (`<profileDir>/.asx-pids/*.pid`)
 * 2) Claude Code native session PID files (`<profileDir>/sessions/*.json`)
 */
export function getLiveProfilePids(profileDir: string): number[] {
  const live = new Set<number>();

  // 1. ASX launcher PID markers
  const markerDir = pidsDirFor(profileDir);
  try {
    for (const entry of fs.readdirSync(markerDir)) {
      if (!entry.endsWith('.pid')) continue;
      const pid = Number.parseInt(entry.slice(0, -4), 10);
      if (isPidAlive(pid)) {
        live.add(pid);
      } else {
        try {
          fs.unlinkSync(path.join(markerDir, entry));
        } catch {
          // ignore stale cleanup failure
        }
      }
    }
  } catch {
    // dir does not exist
  }

  // 2. Claude Code native sessions/<pid>.json
  const claudeSessionsDir = path.join(profileDir, 'sessions');
  try {
    for (const entry of fs.readdirSync(claudeSessionsDir)) {
      if (!entry.endsWith('.json')) continue;
      const pid = Number.parseInt(entry.slice(0, -5), 10);
      if (isPidAlive(pid)) live.add(pid);
    }
  } catch {
    // dir does not exist
  }

  return [...live];
}

/**
 * Find running `agy` CLI processes (used by agy single-slot switch safety).
 */
export function getRunningAgyPids(): number[] {
  try {
    const out = execFileSync('pgrep', ['-x', 'agy'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    });
    return out
      .split(/\s+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}
