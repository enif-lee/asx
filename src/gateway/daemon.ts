import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isGatewayRunning } from './server.js';
import { dlog } from '../utils/log.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getPidFile(): string {
  return path.join(os.homedir(), '.asx', 'gateway.pid');
}

export async function startGatewayDaemon(port = 8080): Promise<boolean> {
  const already = await isGatewayRunning(port);
  if (already) return true;

  const scriptPath = path.join(__dirname, 'bin.js');
  const logFile = path.join(os.homedir(), '.asx', 'gateway.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });

  const out = fs.openSync(logFile, 'a');
  const err = fs.openSync(logFile, 'a');

  const child = spawn(process.execPath, [scriptPath], {
    detached: true,
    stdio: ['ignore', out, err],
    env: { ...process.env, ASX_GATEWAY_PORT: String(port) },
  });

  child.unref();

  if (child.pid) {
    fs.writeFileSync(getPidFile(), String(child.pid), 'utf8');
  }

  // Poll until ready
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await isGatewayRunning(port)) {
      return true;
    }
  }

  return false;
}

export async function stopGatewayDaemon(port = 8080): Promise<boolean> {
  const pidFile = getPidFile();
  if (fs.existsSync(pidFile)) {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (pid && !isNaN(pid)) {
        process.kill(pid, 'SIGTERM');
      }
    } catch {}
    try { fs.unlinkSync(pidFile); } catch {}
  }

  // Wait until stopped
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!(await isGatewayRunning(port))) {
      return true;
    }
  }

  return false;
}
