import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getAsxConfigDir, isMac } from '../utils/platform.js';
import { dlog } from '../utils/log.js';

export function menubarPidPath(): string {
  return path.join(getAsxConfigDir(), 'menubar.pid');
}

function readPid(): number | null {
  try {
    const raw = fs.readFileSync(menubarPidPath(), 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when a live menubar process owns the PID file. Cleans up stale files. */
export function isMenubarRunning(): boolean {
  const pid = readPid();
  if (pid === null) return false;
  if (isPidAlive(pid)) return true;
  try { fs.unlinkSync(menubarPidPath()); } catch {}
  return false;
}

export type MenubarLaunchResult =
  | { status: 'launched'; pid: number }
  | { status: 'already-running'; pid: number }
  | { status: 'unsupported' }
  | { status: 'missing-binary'; bin: string };

/** Launch the native macOS menubar app (detached) and record its PID. */
export async function launchMenubar(port: number, distDir: string): Promise<MenubarLaunchResult> {
  if (!isMac()) return { status: 'unsupported' };

  const existing = readPid();
  if (existing !== null && isPidAlive(existing)) {
    return { status: 'already-running', pid: existing };
  }

  const bin = path.resolve(distDir, '../desktop/asx-menubar');
  if (!fs.existsSync(bin)) {
    return { status: 'missing-binary', bin };
  }

  const child = spawn(bin, [], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ASX_GATEWAY_PORT: String(port) },
  });
  child.unref();
  const pid = child.pid;
  if (!pid) return { status: 'missing-binary', bin };
  try {
    fs.mkdirSync(getAsxConfigDir(), { recursive: true });
    fs.writeFileSync(menubarPidPath(), String(pid));
  } catch (e: any) {
    dlog(`[menubar] failed writing pid file: ${e?.message}`);
  }
  return { status: 'launched', pid };
}

export type MenubarStopResult = { status: 'stopped' } | { status: 'not-running' };

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Stop the menubar app recorded in the PID file (TERM, then KILL fallback). */
export async function stopMenubar(): Promise<MenubarStopResult> {
  const pid = readPid();
  if (pid === null || !isPidAlive(pid)) {
    try { fs.unlinkSync(menubarPidPath()); } catch {}
    return { status: 'not-running' };
  }
  try { process.kill(pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    if (!isPidAlive(pid)) break;
  }
  if (isPidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  try { fs.unlinkSync(menubarPidPath()); } catch {}
  return { status: 'stopped' };
}
