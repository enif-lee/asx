import chalk from 'chalk';
import type { HarnessEnsureEvent } from '../engine/harness-install.js';

export function formatHarnessEnsureEvent(e: HarnessEnsureEvent): string {
  switch (e.type) {
    case 'check':
      return `Checking ${e.bin} in the vault...`;
    case 'present':
      return `Using existing ${e.bin} (${e.path})`;
    case 'install':
      return `Installing ${e.id} via ${e.method}: ${e.detail}`;
    case 'installed':
      return e.path ? `Installed ${e.bin} → ${e.path}` : `Installed ${e.bin}`;
    case 'failed':
      return `Failed to install ${e.bin}: ${e.error}`;
  }
}

/** Print harness-ensure steps to stderr so they never mix with captured stdout. */
export function reportHarnessEnsure(e: HarnessEnsureEvent, write = console.error): void {
  const msg = `[asx vault] ${formatHarnessEnsureEvent(e)}`;
  if (e.type === 'failed') write(chalk.red(msg));
  else if (e.type === 'installed' || e.type === 'present') write(chalk.green(msg));
  else write(chalk.cyan(msg));
  if (e.type === 'install') {
    write(chalk.gray('[asx vault] Download progress (if any) follows; this can take a few minutes.'));
  }
}
