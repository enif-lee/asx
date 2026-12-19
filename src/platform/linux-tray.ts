import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getAsxHome, packageRoot } from '../store/paths.js';
import { loadSettings } from '../store/settings.js';

const script = path.join(packageRoot, 'desktop/asx-tray.py');

export function trayPid(): number | undefined {
  try {
    const pid = Number(fs.readFileSync(path.join(getAsxHome(), 'tray.pid'), 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 1) return;
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (args[1] === '-I' && args[2] === script && args[3] === getAsxHome()) return pid;
  } catch {
    // No indicator in this home.
  }
}

export async function startTray(): Promise<void> {
  if ((!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) || trayPid()) return;
  const python = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
  const child = spawn(python, ['-I', script, getAsxHome(), String(loadSettings().daemonPort)], {
    detached: true, stdio: 'ignore',
  });
  let failed = false;
  child.on('error', () => { failed = true; });
  child.unref();
  const deadline = Date.now() + 2500;
  while (!failed && child.exitCode === null && !child.signalCode && Date.now() < deadline) {
    if (trayPid()) {
      console.log('Linux tray started.');
      return;
    }
    await Bun.sleep(50);
  }
  if (!failed && child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
  console.warn('Linux tray unavailable. Check the display, Python 3, PyGObject, GTK 3 and Ayatana AppIndicator.');
}

export async function stopTray(): Promise<void> {
  const pid = trayPid();
  if (!pid) return;
  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 2500;
  while (trayPid() === pid) {
    if (Date.now() >= deadline) throw new Error('Timed out stopping the ASX tray');
    await Bun.sleep(50);
  }
}
