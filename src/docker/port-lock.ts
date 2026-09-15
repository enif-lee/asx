import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function getPidFile(): string {
  return path.join(os.homedir(), '.asx', 'gateway.pid');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function isContainerPortFrontend(command: string): boolean {
  const c = command.toLowerCase();
  return c.includes('com.docker') || c.includes('docker-proxy') || c.includes('vpnkit');
}

/** Host Node/asx listeners must be replaced; Docker Desktop's published-port proxy must not. */
export function shouldKillHostGatewayListener(command: string): boolean {
  if (isContainerPortFrontend(command)) return false;
  const c = command.toLowerCase();
  return c.includes('node') || c.includes('asx') || c.includes('gateway');
}

export function parseLsofPc(stdout: string): Array<{ pid: number; command: string }> {
  const out: Array<{ pid: number; command: string }> = [];
  let pid = 0;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
    } else if (line.startsWith('c') && pid) {
      out.push({ pid, command: line.slice(1) });
      pid = 0;
    }
  }
  return out;
}

async function listListenPids(port: number): Promise<Array<{ pid: number; command: string }>> {
  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pc'], {
      timeout: 4000,
    });
    return parseLsofPc(stdout);
  } catch {
    return [];
  }
}

function killStaleHostGatewayPidFile(): void {
  const pidFile = getPidFile();
  if (!fs.existsSync(pidFile)) return;
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (pid && !Number.isNaN(pid) && pid !== process.pid) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
  } catch {}
  try { fs.unlinkSync(pidFile); } catch {}
}

export async function killHostGatewayListeners(port: number): Promise<number[]> {
  killStaleHostGatewayPidFile();
  const killed: number[] = [];
  const listeners = await listListenPids(port);
  for (const { pid, command } of listeners) {
    if (pid === process.pid) continue;
    if (!shouldKillHostGatewayListener(command)) continue;
    try {
      process.kill(pid, 'SIGTERM');
      killed.push(pid);
    } catch {}
  }
  if (killed.length) await sleep(300);
  return killed;
}
