import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteText, ensureDir } from '../store/fsutil.js';
import { getAsxHome, getDaemonLogPath } from '../store/paths.js';

const MACOS_LABEL = 'dev.asx.daemon';
const LINUX_UNIT = 'asx-daemon.service';

export function getMacosPlistPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${MACOS_LABEL}.plist`);
}

export function getLinuxUnitPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'systemd', 'user', LINUX_UNIT);
}

export function resolveBunBinary(): string {
  if (process.execPath && fs.existsSync(process.execPath)) return process.execPath;
  return '/Users/' + os.userInfo().username + '/.bun/bin/bun';
}

export function resolveDaemonEntryPath(): string {
  // Prefer built dist/asx-daemon.js next to cli.js; fall back to src/daemon-entry.ts in dev
  const here = path.dirname(new URL(import.meta.url).pathname);
  const candidates = [
    path.resolve(here, 'asx-daemon.js'),
    path.resolve(here, '../dist/asx-daemon.js'),
    path.resolve(here, '../../dist/asx-daemon.js'),
    path.resolve(here, '../daemon-entry.ts'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]!;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderMacosPlist(bunBin: string, daemonEntry: string): string {
  const logPath = getDaemonLogPath();
  const asxHome = getAsxHome();
  const home = os.homedir();
  const pathEnv = [
    path.dirname(bunBin),
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].join(':');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MACOS_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(bunBin)}</string>
    <string>run</string>
    <string>${xmlEscape(daemonEntry)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
    <key>ASX_HOME</key>
    <string>${xmlEscape(asxHome)}</string>
  </dict>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

export function renderLinuxSystemdUnit(bunBin: string, daemonEntry: string): string {
  const asxHome = getAsxHome();
  return `[Unit]
Description=ASX v2 Background Service
After=network-online.target

[Service]
Type=simple
ExecStart=${bunBin} run ${daemonEntry}
Environment=ASX_HOME=${asxHome}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function installOsService(): { platform: string; configPath: string } {
  const bunBin = resolveBunBinary();
  const daemonEntry = resolveDaemonEntryPath();
  ensureDir(path.dirname(getDaemonLogPath()), 0o700);

  if (process.platform === 'darwin') {
    const plistPath = getMacosPlistPath();
    ensureDir(path.dirname(plistPath), 0o755);
    atomicWriteText(plistPath, renderMacosPlist(bunBin, daemonEntry), 0o644);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    } catch {
      // not loaded yet
    }
    execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'pipe' });
    return { platform: 'darwin', configPath: plistPath };
  }

  if (process.platform === 'linux') {
    const unitPath = getLinuxUnitPath();
    ensureDir(path.dirname(unitPath), 0o755);
    atomicWriteText(unitPath, renderLinuxSystemdUnit(bunBin, daemonEntry), 0o644);
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
    execFileSync('systemctl', ['--user', 'enable', '--now', LINUX_UNIT], { stdio: 'pipe' });
    return { platform: 'linux', configPath: unitPath };
  }

  throw new Error(`OS service registration is not supported on platform "${process.platform}"`);
}

export function uninstallOsService(): void {
  if (process.platform === 'darwin') {
    const plistPath = getMacosPlistPath();
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    } catch {
      // already unloaded
    }
    try {
      fs.unlinkSync(plistPath);
    } catch {
      // already removed
    }
    return;
  }

  if (process.platform === 'linux') {
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', LINUX_UNIT], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(getLinuxUnitPath());
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    } catch {
      // ignore
    }
  }
}

export function startOsService(): void {
  if (process.platform === 'darwin') {
    const plistPath = getMacosPlistPath();
    if (!fs.existsSync(plistPath)) {
      installOsService();
      return;
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    try {
      execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${MACOS_LABEL}`], { stdio: 'pipe' });
    } catch {
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'pipe' });
    }
    return;
  }
  if (process.platform === 'linux') {
    execFileSync('systemctl', ['--user', 'start', LINUX_UNIT], { stdio: 'pipe' });
  }
}

export function stopOsService(): void {
  if (process.platform === 'darwin') {
    const plistPath = getMacosPlistPath();
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === 'linux') {
    execFileSync('systemctl', ['--user', 'stop', LINUX_UNIT], { stdio: 'ignore' });
  }
}

export function getOsServiceStatus(): { installed: boolean; running: boolean; configPath: string } {
  if (process.platform === 'darwin') {
    const configPath = getMacosPlistPath();
    const installed = fs.existsSync(configPath);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    let running = false;
    try {
      const out = execFileSync('launchctl', ['print', `gui/${uid}/${MACOS_LABEL}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      running = out.includes('state = running');
    } catch {
      running = false;
    }
    return { installed, running, configPath };
  }

  const configPath = getLinuxUnitPath();
  const installed = fs.existsSync(configPath);
  let running = false;
  try {
    const out = execFileSync('systemctl', ['--user', 'is-active', LINUX_UNIT], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    running = out.trim() === 'active';
  } catch {
    running = false;
  }
  return { installed, running, configPath };
}
