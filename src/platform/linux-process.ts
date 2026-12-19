import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../store/fsutil.js';
import { daemonBundle, daemonSource, getAsxHome, getDaemonLogPath, getDaemonPidPath } from '../store/paths.js';
import { checkDaemon, daemonUrl, readDaemonPid } from './daemon-health.js';

// A live PID alone can belong to another program after a crash or reboot.
// Check the entry point and home even when a changed port makes HTTP unavailable.
export function isDaemonProcess(pid: number): boolean {
  try {
    const proc = `/proc/${pid}`;
    const args = fs.readFileSync(proc + '/cmdline', 'utf8').split('\0');
    if (!/^bun(x|\.exe)?$/.test(path.basename(args[0]))) return false;
    const entry = args[1] === 'run' ? args[2] : args[1];
    if (!entry) return false;
    const absolute = (file: string) => path.isAbsolute(file) ? file : path.resolve(fs.readlinkSync(proc + '/cwd'), file);
    if (![daemonBundle, daemonSource].includes(absolute(entry))) return false;
    const env = fs.readFileSync(proc + '/environ', 'utf8').split('\0');
    const home = env.find(v => v.startsWith('ASX_HOME='))?.slice(9).trim();
    const user = env.find(v => v.startsWith('HOME='))?.slice(5);
    const dir = home || (user && path.join(user, '.asx'));
    return !!dir && path.resolve(absolute(dir)) === getAsxHome();
  } catch {
    return false;
  }
}

export async function startDaemonProcess(bun: string, entry: string): Promise<void> {
  const existing = readDaemonPid();
  const url = daemonUrl();
  if (existing) {
    if (!isDaemonProcess(existing)) throw new Error(`Unverified PID ${existing}. Check ${getDaemonPidPath()} before starting ASX.`);
    if (await checkDaemon(url, existing, AbortSignal.timeout(1500)).catch(() => false)) return;
    throw new Error(`ASX daemon ${existing} is not responding at ${url}. Run asx restart.`);
  }

  const log = getDaemonLogPath();
  ensureDir(path.dirname(log));
  const fd = fs.openSync(log, 'a', 0o600);
  let child;
  try {
    child = spawn(bun, ['run', entry], {
      env: { ...process.env, ASX_HOME: getAsxHome() },
      detached: true, stdio: ['ignore', fd, fd],
    });
  } finally {
    fs.closeSync(fd);
  }
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
    const pid = readDaemonPid();
    if (pid && pid === child.pid && await checkDaemon(url, pid, AbortSignal.timeout(500)).catch(() => false)) {
      child.unref();
      return;
    }
    await Bun.sleep(50);
  }
  if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
  throw new Error(`ASX daemon failed to start at ${url}. See ${log}`);
}

export async function stopDaemonProcess(): Promise<void> {
  const file = getDaemonPidPath();
  const pid = readDaemonPid();
  if (pid) {
    if (!isDaemonProcess(pid)) throw new Error(`Refusing to stop unverified PID ${pid} from ${file}`);
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 5000;
    while (isDaemonProcess(pid)) {
      if (Date.now() >= deadline) throw new Error(`Timed out stopping ASX daemon ${pid}`);
      await Bun.sleep(50);
    }
  }
  if (readDaemonPid() === pid) fs.rmSync(file, { force: true });
}
