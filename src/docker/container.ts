import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import type { VaultStatus, VaultInfo, DockerExecResult } from './types.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_VAULT_CONTAINER = 'asx-vault';
export const DEFAULT_VAULT_IMAGE = 'asx-vault:latest';
export const DEFAULT_VAULT_VOLUME = 'asx-vault-home';

export function getHostVaultDir(): string {
  return path.join(os.homedir(), '.asx', 'docker-vault');
}

export async function isDockerAvailable(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 4000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export async function getVaultStatus(containerName = DEFAULT_VAULT_CONTAINER): Promise<VaultStatus> {
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', '--format', '{{.State.Status}}', containerName], { timeout: 4000 });
    const s = stdout.trim();
    if (s === 'running') return 'running';
    if (s === 'exited' || s === 'paused' || s === 'created') return 'stopped';
    return 'not_found';
  } catch {
    return 'not_found';
  }
}

export async function ensureVaultImage(imageName = DEFAULT_VAULT_IMAGE): Promise<void> {
  try {
    await execFileAsync('docker', ['image', 'inspect', imageName], { timeout: 4000 });
  } catch {
    // Image not found, build it
    const dockerfilePath = path.resolve(__dirname, '../../docker/Dockerfile');
    const projectRoot = path.resolve(__dirname, '../../');
    await execFileAsync('docker', ['build', '-t', imageName, '-f', dockerfilePath, projectRoot], { timeout: 120_000 });
  }
}

export async function ensureVaultRunning(
  containerName = DEFAULT_VAULT_CONTAINER,
  imageName = DEFAULT_VAULT_IMAGE,
  volumeName = DEFAULT_VAULT_VOLUME
): Promise<void> {
  const status = await getVaultStatus(containerName);
  if (status === 'running') return;

  if (status === 'stopped') {
    await execFileAsync('docker', ['start', containerName], { timeout: 10_000 });
    return;
  }

  // Not found: create and run
  await ensureVaultImage(imageName);

  // Ensure volume exists
  try {
    await execFileAsync('docker', ['volume', 'create', volumeName], { timeout: 5000 });
  } catch {}

  // Run daemon container with volume mounted to /home and gateway port exposed
  const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
  await execFileAsync('docker', [
    'run', '-d',
    '--name', containerName,
    '--restart', 'unless-stopped',
    '-p', `127.0.0.1:${port}:${port}`,
    '-v', `${volumeName}:/home`,
    imageName,
  ], { timeout: 15_000 });
}

export async function stopVault(containerName = DEFAULT_VAULT_CONTAINER): Promise<void> {
  const status = await getVaultStatus(containerName);
  if (status === 'running') {
    await execFileAsync('docker', ['stop', '-t', '2', containerName], { timeout: 10_000 });
  }
}

export interface ExecVaultOptions {
  user?: string;
  cwd?: string;
  env?: Record<string, string>;
  interactive?: boolean;
}

export async function execInVault(
  command: string[],
  opts: ExecVaultOptions = {},
  containerName = DEFAULT_VAULT_CONTAINER
): Promise<DockerExecResult> {
  const args = ['exec'];
  if (opts.interactive) args.push('-it');
  if (opts.user) args.push('-u', opts.user);
  if (opts.cwd) args.push('-w', opts.cwd);
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      args.push('-e', `${k}=${v}`);
    }
  }
  args.push(containerName, ...command);

  if (opts.interactive) {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', args, { stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ code: code ?? 0, stdout: '', stderr: '' });
      });
    });
  }

  try {
    const { stdout, stderr } = await execFileAsync('docker', args, { timeout: 60_000 });
    return { code: 0, stdout, stderr };
  } catch (err: any) {
    return {
      code: err.code ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
    };
  }
}
