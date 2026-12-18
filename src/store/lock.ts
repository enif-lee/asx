import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './fsutil.js';

export class LockTimeoutError extends Error {
  constructor(lockPath: string) {
    super(`Timed out acquiring lock: ${lockPath}`);
    this.name = 'LockTimeoutError';
  }
}

export interface DirLockOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  stalenessMs?: number;
  touchIntervalMs?: number;
}

const DEFAULT_TIMEOUT_MS = 9_000;
const DEFAULT_STALENESS_MS = 15_000;
const CLAUDE_CRED_STALENESS_MS = 60_000;
const TOUCH_INTERVAL_MS = 3_000;
const TAKEOVER_STALENESS_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryRemoveIfStale(lockDir: string, stalenessMs: number): boolean {
  const takeover = `${lockDir}.takeover`;
  try {
    fs.mkdirSync(takeover);
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      try {
        const st = fs.lstatSync(takeover);
        if (Date.now() - st.mtimeMs > TAKEOVER_STALENESS_MS) {
          fs.rmdirSync(takeover);
        }
      } catch {
        // another process handled it
      }
    }
    return false;
  }

  try {
    const st = fs.statSync(lockDir);
    if (Date.now() - st.mtimeMs <= stalenessMs) return false;
    fs.rmdirSync(lockDir);
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmdirSync(takeover);
    } catch {
      // ignore
    }
  }
}

/**
 * Directory-based mutual exclusion lock compatible with npm `proper-lockfile`.
 * Uses atomic `mkdir` + periodic `utimes` keepalive + stale takeover serialization.
 */
export async function withDirLock<T>(
  lockDir: string,
  fn: () => Promise<T> | T,
  options: DirLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stalenessMs = options.stalenessMs ?? DEFAULT_STALENESS_MS;
  const touchIntervalMs = options.touchIntervalMs ?? TOUCH_INTERVAL_MS;

  ensureDir(path.dirname(lockDir), 0o700);
  const start = Date.now();

  while (true) {
    options.signal?.throwIfAborted();
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
    }

    const elapsed = Date.now() - start;
    if (elapsed >= timeoutMs) {
      throw new LockTimeoutError(lockDir);
    }

    try {
      const st = fs.statSync(lockDir);
      if (Date.now() - st.mtimeMs > stalenessMs) {
        if (!tryRemoveIfStale(lockDir, stalenessMs)) {
          await sleep(Math.min(50, Math.max(1, timeoutMs - (Date.now() - start))));
        }
        continue;
      }
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        await sleep(Math.min(50, Math.max(1, timeoutMs - (Date.now() - start))));
        continue;
      }
    }

    const jitter = 100 + Math.floor(Math.random() * 150);
    const remaining = timeoutMs - (Date.now() - start);
    if (remaining > 0) await sleep(Math.min(jitter, remaining));
  }

  const timer = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(lockDir, now, now);
    } catch {
      // lock vanished or transient error
    }
  }, touchIntervalMs);
  timer.unref?.();

  try {
    return await fn();
  } finally {
    clearInterval(timer);
    try {
      fs.rmdirSync(lockDir);
    } catch {
      // ignore if already removed
    }
  }
}

/**
 * Synchronous dir lock for short local file operations (e.g. accounts.json RMW).
 */
export function withDirLockSync<T>(
  lockDir: string,
  fn: () => T,
  timeoutMs = 5_000,
  stalenessMs = 10_000,
): T {
  ensureDir(path.dirname(lockDir), 0o700);
  const start = Date.now();

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
    }

    if (Date.now() - start >= timeoutMs) {
      throw new LockTimeoutError(lockDir);
    }

    try {
      const st = fs.statSync(lockDir);
      if (Date.now() - st.mtimeMs > stalenessMs) {
        tryRemoveIfStale(lockDir, stalenessMs);
        continue;
      }
    } catch {
      // retry
    }

    Bun.sleepSync(25 + Math.floor(Math.random() * 25));
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(lockDir);
    } catch {
      // ignore
    }
  }
}

/**
 * Cooperate with Claude Code's 2-stage credential refresh lock order:
 * 1) `<profileDir>/.oauth_refresh.lock` (60s staleness)
 * 2) `<profileDir>.lock` (60s staleness)
 */
export async function withClaudeCredentialLocks<T>(
  profileDir: string,
  fn: () => Promise<T> | T,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const primary = path.join(profileDir, '.oauth_refresh.lock');
  const legacy = path.join(path.dirname(profileDir), `${path.basename(profileDir)}.lock`);
  return withDirLock(
    primary,
    () => withDirLock(legacy, fn, { timeoutMs, stalenessMs: CLAUDE_CRED_STALENESS_MS }),
    { timeoutMs, stalenessMs: CLAUDE_CRED_STALENESS_MS },
  );
}
