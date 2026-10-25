import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Run the app process directly: `open --env` exposes tokens in argv and exits early. */
export function resolveDesktopLaunch(
  frontend: string,
  args: string[],
  userDataDir: string,
  opts: { platform?: NodeJS.Platform; appDirs?: string[] } = {},
): { command: string; args: string[] } {
  if (frontend !== 'codex' || (opts.platform ?? process.platform) !== 'darwin') {
    throw new Error('Desktop launch currently supports only Codex on macOS.');
  }
  if (args.some((arg) => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='))) {
    throw new Error('ASX manages --user-data-dir for each desktop session.');
  }
  const dirs = opts.appDirs ?? ['/Applications', path.join(os.homedir(), 'Applications')];
  for (const dir of dirs) {
    const contents = path.join(dir, 'Codex.app', 'Contents');
    if (!fs.existsSync(path.join(contents, 'Info.plist'))) continue;
    const result = spawnSync('/usr/bin/plutil', [
      '-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(contents, 'Info.plist'),
    ], { encoding: 'utf8', timeout: 5000 });
    const name = result.stdout?.trim();
    if (result.status !== 0 || !name || name === '.' || name === '..' || path.basename(name) !== name) continue;
    const command = path.join(contents, 'MacOS', name);
    try {
      if (!fs.statSync(command).isFile()) continue;
      fs.accessSync(command, fs.constants.X_OK);
    } catch { continue; }
    return { command, args: [`--user-data-dir=${userDataDir}`, ...args] };
  }
  throw new Error('Codex.app was not found in /Applications or ~/Applications.');
}
