import fs from 'node:fs';

/** True when this process is the vault container (gateway PID 1 / auth engine). */
export function isInVaultContainer(): boolean {
  if (process.env.ASX_IN_CONTAINER === '1') return true;
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
}
