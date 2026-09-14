import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { VaultStatus, VaultInfo, DockerExecResult } from './types.js';
import { getAsxConfigDir } from '../utils/platform.js';
import { killHostGatewayListeners } from './port-lock.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const execFileAsync = promisify(execFile);

export const DEFAULT_VAULT_CONTAINER = 'asx-vault';
export const DEFAULT_VAULT_IMAGE = 'asx-vault:latest';
export const DEFAULT_VAULT_VOLUME = 'asx-vault-home';

export const GATEWAY_IMAGE_LABEL = 'asx.gateway';
export const GATEWAY_IMAGE_LABEL_VALUE = '1';
/** Content hash of Dockerfile + lockfile + harness installer. Image rebuilds only when this changes. */
export const IMAGE_INPUTS_LABEL = 'asx.image-inputs';

/** Linux path where the in-container gateway expects ASX config (accounts.json, profiles). */
export const CONTAINER_CONFIG_MOUNT = '/root/.config/asx';
/** Host `dist/` overlay so JS edits do not rebuild the harness layer. */
export const CONTAINER_DIST_MOUNT = '/app/dist';

export function getHostVaultDir(): string {
  return path.join(os.homedir(), '.asx', 'docker-vault');
}

/** True when this process is the vault container (gateway PID 1 / auth engine). */
export function isInVaultContainer(): boolean {
  if (process.env.ASX_IN_CONTAINER === '1') return true;
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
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

async function imageHasGatewayLabel(imageName: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['image', 'inspect', '--format', `{{index .Config.Labels "${GATEWAY_IMAGE_LABEL}"}}`, imageName],
      { timeout: 4000 },
    );
    return stdout.trim() === GATEWAY_IMAGE_LABEL_VALUE;
  } catch {
    return false;
  }
}

function dockerBuildContext(): { dockerfilePath: string; projectRoot: string } {
  return {
    dockerfilePath: path.resolve(__dirname, '../../docker/Dockerfile'),
    projectRoot: path.resolve(__dirname, '../../'),
  };
}

export function vaultProjectRoot(): string {
  return dockerBuildContext().projectRoot;
}

export function vaultImageInputPaths(projectRoot = vaultProjectRoot()): string[] {
  return [
    path.join(projectRoot, 'docker/Dockerfile'),
    path.join(projectRoot, 'package.json'),
    path.join(projectRoot, 'package-lock.json'),
    path.join(projectRoot, 'dist/engine/harness-install.js'),
    path.join(projectRoot, 'dist/engine/ensure-harnesses.js'),
  ];
}

export function hashImageInputs(paths: string[]): string {
  const h = createHash('sha256');
  for (const p of [...paths].sort()) {
    h.update(p);
    h.update('\0');
    try { h.update(fs.readFileSync(p)); } catch { h.update('missing'); }
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

export function imageInputsStale(opts: { labeled: boolean; imageHash?: string; currentHash: string }): boolean {
  if (!opts.labeled) return true;
  if (!opts.imageHash) return true;
  return opts.imageHash !== opts.currentHash;
}

export function vaultImageStampPath(): string {
  return path.join(getAsxConfigDir(), 'vault-image-inputs');
}

/** skip = image is current; migrate = first run on a pre-hash image, keep it; rebuild = docker build. */
export function shouldRebuildVaultImage(opts: {
  labeled: boolean;
  currentHash: string;
  stampHash?: string;
}): 'rebuild' | 'skip' | 'migrate' {
  if (!opts.labeled) return 'rebuild';
  if (opts.stampHash === opts.currentHash) return 'skip';
  if (!opts.stampHash) return 'migrate';
  return 'rebuild';
}

function readImageStamp(): string | undefined {
  try {
    const v = fs.readFileSync(vaultImageStampPath(), 'utf8').trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

function writeImageStamp(hash: string): void {
  const file = vaultImageStampPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${hash}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function latestDistJsMtimeMs(distDir: string): number {
  let max = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith('.js')) {
        try {
          const t = fs.statSync(p).mtimeMs;
          if (t > max) max = t;
        } catch {}
      }
    }
  };
  walk(distDir);
  return max;
}

export function vaultCodeStampPath(): string {
  return path.join(getAsxConfigDir(), 'vault-code-mtime');
}

/** Host-to-host compare. Do not use container StartedAt — Docker Desktop's VM clock skews vs dist mtimes. */
export function shouldReloadGatewayCode(opts: {
  running: boolean;
  latestCodeMs: number;
  loadedCodeMs?: number;
}): boolean {
  if (!opts.running) return false;
  if (opts.loadedCodeMs == null || Number.isNaN(opts.loadedCodeMs)) return true;
  return opts.latestCodeMs > opts.loadedCodeMs + 1;
}

function readLoadedCodeMs(): number | undefined {
  try {
    const n = Number(fs.readFileSync(vaultCodeStampPath(), 'utf8').trim());
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

function writeLoadedCodeMs(ms: number): void {
  const file = vaultCodeStampPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${ms}\n`, { encoding: 'utf8', mode: 0o600 });
}

async function imageLabel(imageName: string, key: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['image', 'inspect', '--format', `{{index .Config.Labels "${key}"}}`, imageName],
      { timeout: 4000 },
    );
    const v = stdout.trim();
    return v && v !== '<no value>' ? v : undefined;
  } catch {
    return undefined;
  }
}

function runDockerBuild(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      stdio: 'inherit',
      env: { ...process.env, DOCKER_BUILDKIT: '1' },
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('docker build timed out'));
    }, 600_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`docker build exited ${code ?? 'null'}`));
    });
  });
}

async function dockerImageId(imageName: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['image', 'inspect', '--format', '{{.Id}}', imageName],
      { timeout: 4000 },
    );
    const id = stdout.trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

export async function ensureVaultImage(imageName = DEFAULT_VAULT_IMAGE): Promise<void> {
  const { dockerfilePath, projectRoot } = dockerBuildContext();
  const artifacts = [
    path.join(projectRoot, 'dist/gateway/bin.js'),
    path.join(projectRoot, 'dist/engine/ensure-harnesses.js'),
    path.join(projectRoot, 'dist/engine/harness-install.js'),
    dockerfilePath,
  ];
  const missing = artifacts.find((p) => !fs.existsSync(p));
  if (missing) {
    throw new Error(`asx dist is missing (${missing}). Run npm run build before starting the vault gateway.`);
  }

  const labeled = await imageHasGatewayLabel(imageName);
  const currentHash = hashImageInputs(vaultImageInputPaths(projectRoot));
  const imageHash = await imageLabel(imageName, IMAGE_INPUTS_LABEL);
  const stampHash = imageHash || readImageStamp();
  const action = shouldRebuildVaultImage({ labeled, currentHash, stampHash });
  if (action === 'skip' || action === 'migrate') {
    if (action === 'migrate') writeImageStamp(currentHash);
    return;
  }

  console.log('Rebuilding vault image (Dockerfile, npm deps, or harness recipes changed)...');
  await runDockerBuild([
    'build',
    '-t', imageName,
    '--label', `${GATEWAY_IMAGE_LABEL}=${GATEWAY_IMAGE_LABEL_VALUE}`,
    '--label', `${IMAGE_INPUTS_LABEL}=${currentHash}`,
    '-f', dockerfilePath,
    projectRoot,
  ]);
  writeImageStamp(currentHash);
}

async function removeContainer(containerName: string): Promise<void> {
  try {
    await execFileAsync('docker', ['rm', '-f', containerName], { timeout: 15_000 });
  } catch {}
}

export type VaultPlan = 'reuse' | 'start' | 'recreate' | 'restart';

export function planVaultContainerAction(state: {
  exists: boolean;
  status?: VaultStatus;
  labeled: boolean;
  publishedPort?: number;
  hasConfigMount: boolean;
  hasDistMount?: boolean;
  requestedPort: number;
  imageMatches?: boolean;
  codeStale?: boolean;
}): VaultPlan {
  if (!state.exists || !state.labeled) return 'recreate';
  if (state.imageMatches === false) return 'recreate';
  if (state.publishedPort !== state.requestedPort) return 'recreate';
  if (!state.hasConfigMount) return 'recreate';
  if (state.hasDistMount === false) return 'recreate';
  if (state.status === 'running') return state.codeStale ? 'restart' : 'reuse';
  if (state.status === 'stopped') return 'start';
  return 'recreate';
}

export function publishedPortFromBindings(
  bindings: Record<string, Array<{ HostPort?: string }> | null> | undefined | null,
): number | undefined {
  if (!bindings) return undefined;
  for (const arr of Object.values(bindings)) {
    const host = arr?.[0]?.HostPort;
    if (host) {
      const n = Number(host);
      if (!Number.isNaN(n)) return n;
    }
  }
  return undefined;
}

export function bindsIncludeConfigMount(binds: string[] | null | undefined, hostConfigDir?: string): boolean {
  if (!binds) return false;
  if (hostConfigDir) {
    const prefix = `${hostConfigDir}:${CONTAINER_CONFIG_MOUNT}`;
    if (binds.some((b) => b === prefix || b.startsWith(`${prefix}:`))) return true;
  }
  // Docker Desktop rewrites macOS binds as /host_mnt/<path>:<container>.
  return binds.some((b) => b.includes(`:${CONTAINER_CONFIG_MOUNT}`));
}

export function bindsIncludeDistMount(binds: string[] | null | undefined, hostDistDir?: string): boolean {
  if (!binds) return false;
  if (hostDistDir) {
    const prefix = `${hostDistDir}:${CONTAINER_DIST_MOUNT}`;
    if (binds.some((b) => b === prefix || b.startsWith(`${prefix}:`))) return true;
  }
  return binds.some((b) => b.includes(`:${CONTAINER_DIST_MOUNT}`));
}

export interface VaultRunOptions {
  port?: number;
  containerName?: string;
  imageName?: string;
  volumeName?: string;
  hostConfigDir?: string;
  hostDistDir?: string;
}

/** docker run argv for the vault gateway container (no `docker` binary prefix). */
export function buildVaultRunArgs(opts: VaultRunOptions = {}): string[] {
  const port = opts.port ?? (Number(process.env.ASX_GATEWAY_PORT) || 8080);
  const containerName = opts.containerName ?? DEFAULT_VAULT_CONTAINER;
  const imageName = opts.imageName ?? DEFAULT_VAULT_IMAGE;
  const volumeName = opts.volumeName ?? DEFAULT_VAULT_VOLUME;
  const hostConfigDir = opts.hostConfigDir ?? getAsxConfigDir();
  const hostDistDir = opts.hostDistDir ?? path.join(vaultProjectRoot(), 'dist');
  fs.mkdirSync(hostConfigDir, { recursive: true });
  return [
    'run', '-d',
    '--name', containerName,
    '--restart', 'unless-stopped',
    '-e', 'ASX_IN_CONTAINER=1',
    '-e', 'ASX_GATEWAY_HOST=0.0.0.0',
    '-e', `ASX_GATEWAY_PORT=${String(port)}`,
    '-e', 'XDG_CONFIG_HOME=/root/.config',
    '-p', `127.0.0.1:${port}:${port}`,
    '-v', `${volumeName}:/home`,
    '-v', `${hostConfigDir}:${CONTAINER_CONFIG_MOUNT}`,
    '-v', `${hostDistDir}:${CONTAINER_DIST_MOUNT}:ro`,
    imageName,
  ];
}

async function inspectContainer(containerName: string): Promise<any | null> {
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', containerName], { timeout: 4000 });
    const arr = JSON.parse(stdout);
    return Array.isArray(arr) ? arr[0] : null;
  } catch {
    return null;
  }
}

function statusFromInspect(info: any): VaultStatus | undefined {
  const s = String(info?.State?.Status || '');
  if (s === 'running') return 'running';
  if (s === 'exited' || s === 'paused' || s === 'created') return 'stopped';
  if (!s) return undefined;
  return 'not_found';
}

export async function vaultOwnsPublishedPort(
  port: number,
  containerName = DEFAULT_VAULT_CONTAINER,
): Promise<boolean> {
  const info = await inspectContainer(containerName);
  if (!info) return false;
  if (statusFromInspect(info) !== 'running') return false;
  const labeled = info?.Config?.Labels?.[GATEWAY_IMAGE_LABEL] === GATEWAY_IMAGE_LABEL_VALUE;
  if (!labeled) return false;
  return publishedPortFromBindings(info?.HostConfig?.PortBindings) === port;
}

export async function ensureVaultRunning(
  containerName = DEFAULT_VAULT_CONTAINER,
  imageName = DEFAULT_VAULT_IMAGE,
  volumeName = DEFAULT_VAULT_VOLUME
): Promise<void> {
  await ensureVaultImage(imageName);

  const requestedPort = Number(process.env.ASX_GATEWAY_PORT) || 8080;
  const hostConfigDir = getAsxConfigDir();
  const hostDistDir = path.join(vaultProjectRoot(), 'dist');
  const info = await inspectContainer(containerName);
  const latestImage = await dockerImageId(imageName);
  const containerImage = typeof info?.Image === 'string' ? info.Image : undefined;
  const status = info ? statusFromInspect(info) : undefined;
  const latestCodeMs = latestDistJsMtimeMs(hostDistDir);
  const plan = planVaultContainerAction({
    exists: !!info,
    status,
    labeled: info?.Config?.Labels?.[GATEWAY_IMAGE_LABEL] === GATEWAY_IMAGE_LABEL_VALUE,
    publishedPort: publishedPortFromBindings(info?.HostConfig?.PortBindings),
    hasConfigMount: bindsIncludeConfigMount(info?.HostConfig?.Binds, hostConfigDir),
    hasDistMount: bindsIncludeDistMount(info?.HostConfig?.Binds, hostDistDir),
    requestedPort,
    imageMatches: !latestImage || !containerImage || latestImage === containerImage,
    codeStale: shouldReloadGatewayCode({
      running: status === 'running',
      latestCodeMs,
      loadedCodeMs: readLoadedCodeMs(),
    }),
  });

  if (plan === 'reuse') return;

  if (plan === 'restart') {
    console.log('Reloading gateway (JS changed, vault image reused)...');
    await execFileAsync('docker', ['restart', '-t', '2', containerName], { timeout: 15_000 });
    writeLoadedCodeMs(latestCodeMs);
    return;
  }

  await killHostGatewayListeners(requestedPort);

  if (plan === 'start') {
    await execFileAsync('docker', ['start', containerName], { timeout: 10_000 });
    writeLoadedCodeMs(latestCodeMs);
    return;
  }

  await removeContainer(containerName);

  try {
    await execFileAsync('docker', ['volume', 'create', volumeName], { timeout: 5000 });
  } catch {}

  await execFileAsync('docker', buildVaultRunArgs({
    port: requestedPort,
    containerName,
    imageName,
    volumeName,
    hostConfigDir,
    hostDistDir,
  }), { timeout: 15_000 });
  writeLoadedCodeMs(latestCodeMs);
}

export async function stopVault(containerName = DEFAULT_VAULT_CONTAINER): Promise<void> {
  const status = await getVaultStatus(containerName);
  if (status === 'running') {
    await execFileAsync('docker', ['stop', '-t', '2', containerName], { timeout: 10_000 });
  }
}

export const VAULT_DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export interface ExecVaultOptions {
  user?: string;
  cwd?: string;
  env?: Record<string, string>;
  interactive?: boolean;
}

/**
 * docker run sets XDG_CONFIG_HOME=/root/.config for the gateway.
 * `docker exec -u <user>` inherits that, so CLIs write into /root and EACCES.
 */
export function vaultUserExecEnv(username: string, extra: Record<string, string> = {}): Record<string, string> {
  const home = `/home/${username}`;
  return {
    HOME: home,
    USER: username,
    LOGNAME: username,
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_CACHE_HOME: `${home}/.cache`,
    XDG_DATA_HOME: `${home}/.local/share`,
    ...extra,
  };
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
  const env = opts.user && opts.user !== 'root'
    ? vaultUserExecEnv(opts.user, opts.env)
    : opts.env;
  if (env) {
    for (const [k, v] of Object.entries(env)) {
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
    const code = typeof err.code === 'number' ? err.code
      : typeof err.status === 'number' ? err.status
      : 1;
    return {
      code,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
    };
  }
}

export type VaultExecFn = (
  command: string[],
  opts?: ExecVaultOptions,
  containerName?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** True when `bin` resolves on PATH inside the running vault container. */
export async function vaultHasBinary(
  bin: string,
  exec: VaultExecFn = execInVault,
  containerName = DEFAULT_VAULT_CONTAINER,
): Promise<boolean> {
  if (!/^[a-zA-Z0-9._-]+$/.test(bin)) return false;
  try {
    const res = await exec(['sh', '-c', `command -v ${bin}`], {}, containerName);
    return res.code === 0 && res.stdout.trim().length > 0;
  } catch {
    return false;
  }
}
