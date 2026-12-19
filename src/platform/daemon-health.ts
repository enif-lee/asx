import fs from 'node:fs';
import { getDaemonPidPath } from '../store/paths.js';
import { loadSettings } from '../store/settings.js';
import { isPidAlive } from './process.js';

export function daemonUrl(): string {
  return `http://127.0.0.1:${loadSettings().daemonPort}`;
}

export function readDaemonPid(): number | undefined {
  try {
    const text = fs.readFileSync(getDaemonPidPath(), 'utf8').trim();
    const pid = Number(text);
    if (/^[1-9]\d*$/.test(text) && pid <= 0x7fffffff && isPidAlive(pid)) return pid;
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function checkDaemon(url: string, pid: number, signal: AbortSignal): Promise<boolean> {
  const response = await fetch(url + '/healthz', { signal, redirect: 'error' });
  if (!response.ok) return false;
  const health = await response.json() as { service?: string; pid?: number; status?: string };
  return health.service === 'asx-gateway' && health.status === 'ok' && health.pid === pid;
}
