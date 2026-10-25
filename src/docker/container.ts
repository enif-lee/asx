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
import { isInVaultContainer } from '../utils/in-container.js';
import { exposureError, getGatewayConfig } from '../gateway/gateway-config.js';

export { isInVaultContainer };

const execFileAsync = promisify(execFile);

export const DEFAULT_VAULT_CONTAINER = 'asx-vault';
export const DEFAULT_VAULT_IMAGE = 'asx-vault:latest';
export const DEFAULT_VAULT_VOLUME = 'asx-vault-home';
/** Persistent prefix for lazy-installed OAuth CLIs (survives image rebuilds). */
export const DEFAULT_VAULT_HARNESS_VOLUME = 'asx-vault-harnesses';
export const VAULT_HARNESS_PREFIX = '/opt/asx-harnesses';
export const GATEWAY_BUNDLE_FILE = 'asx-gateway.mjs';

export const GATEWAY_IMAGE_LABEL = 'asx.gateway';
export const GATEWAY_IMAGE_LABEL_VALUE = '1';
/** Content hash of the Dockerfile. Image rebuilds only when the image recipe changes. */
export const IMAGE_INPUTS_LABEL = 'asx.image-inputs';

/** Linux path where the in-container gateway expects ASX config (accounts.json, profiles). */
export const CONTAINER_CONFIG_MOUNT = '/root/.config/asx';
/** Host `dist/` overlay so JS edits do not rebuild the image. */
export const CONTAINER_DIST_MOUNT = '/app/dist';
export const CONTAINER_HARNESS_MOUNT = VAULT_HARNESS_PREFIX;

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
  const root = vaultProjectRoot();
  return {
    dockerfilePath: path.join(root, 'docker/Dockerfile'),
    projectRoot: root,
  };
}

export function vaultProjectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, GATEWAY_BUNDLE_FILE))) return path.dirname(dir);
    if (
      fs.existsSync(path.join(dir, 'package.json'))
      && fs.existsSync(path.join(dir, 'dist', GATEWAY_BUNDLE_FILE))
    ) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

export function vaultImageInputPaths(projectRoot = vaultProjectRoot()): string[] {
  return [path.join(projectRoot, 'docker/Dockerfile')];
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

/** Old tsc images launched `dist/gateway/bin.js`; current bind-mount only has the vite bundle. */
export function imageStartsGatewayBundle(cmd: string[] | undefined | null): boolean {
  if (!cmd?.length) return false;
  return cmd.some((c) => String(c).includes(GATEWAY_BUNDLE_FILE));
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
  try {
    return fs.statSync(path.join(distDir, GATEWAY_BUNDLE_FILE)).mtimeMs;
  } catch {
    return 0;
  }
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

async function imageCmd(imageName: string): Promise<string[] | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['image', 'inspect', '--format', '{{json .Config.Cmd}}', imageName],
      { timeout: 4000 },
    );
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed.map(String) : undefined;
  } catch {
    return undefined;
  }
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
    path.join(projectRoot, 'dist', GATEWAY_BUNDLE_FILE),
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
  const bundleOk = imageStartsGatewayBundle(await imageCmd(imageName));
  if ((action === 'skip' || action === 'migrate') && bundleOk) {
    if (action === 'migrate') writeImageStamp(currentHash);
    return;
  }

  console.log(bundleOk
    ? 'Rebuilding vault image (Dockerfile changed)...'
    : 'Rebuilding vault image (gateway entry is not asx-gateway.mjs)...');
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
  /** HostIp of the port binding ('' when Docker reports none). */
  publishedHost?: string;
  requestedHost?: string;
  hasConfigMount: boolean;
  hasDistMount?: boolean;
  hasHarnessMount?: boolean;
  requestedPort: number;
  imageMatches?: boolean;
  codeStale?: boolean;
}): VaultPlan {
  if (!state.exists || !state.labeled) return 'recreate';
  if (state.imageMatches === false) return 'recreate';
  if (state.publishedPort !== state.requestedPort) return 'recreate';
  if (state.requestedHost !== undefined && (state.publishedHost || '0.0.0.0') !== state.requestedHost) return 'recreate';
  if (!state.hasConfigMount) return 'recreate';
  if (state.hasDistMount === false) return 'recreate';
  if (state.hasHarnessMount === false) return 'recreate';
  if (state.status === 'running') return state.codeStale ? 'restart' : 'reuse';
  if (state.status === 'stopped') return 'start';
  return 'recreate';
}

export function publishedHostFromBindings(
  bindings: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | undefined | null,
): string | undefined {
  if (!bindings) return undefined;
  for (const arr of Object.values(bindings)) {
    if (arr?.[0]?.HostPort) return arr[0].HostIp ?? '';
  }
  return undefined;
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

export function bindsIncludeHarnessMount(binds: string[] | null | undefined): boolean {
  if (!binds) return false;
  return binds.some((b) => b.includes(`:${CONTAINER_HARNESS_MOUNT}`));
}

export interface VaultRunOptions {
  port?: number;
  containerName?: string;
  imageName?: string;
  volumeName?: string;
  hostConfigDir?: string;
  hostDistDir?: string;
  harnessVolume?: string;
  /** gateway.json server.publishHost (default 127.0.0.1). */
  publishHost?: string;
}

/** docker run argv for the vault gateway container (no `docker` binary prefix). */
export function buildVaultRunArgs(opts: VaultRunOptions = {}): string[] {
  const port = opts.port ?? (Number(process.env.ASX_GATEWAY_PORT) || 8080);
  const containerName = opts.containerName ?? DEFAULT_VAULT_CONTAINER;
  const imageName = opts.imageName ?? DEFAULT_VAULT_IMAGE;
  const volumeName = opts.volumeName ?? DEFAULT_VAULT_VOLUME;
  const hostConfigDir = opts.hostConfigDir ?? getAsxConfigDir();
  const hostDistDir = opts.hostDistDir ?? path.join(vaultProjectRoot(), 'dist');
  const harnessVolume = opts.harnessVolume ?? DEFAULT_VAULT_HARNESS_VOLUME;
  fs.mkdirSync(hostConfigDir, { recursive: true });
  return [
    'run', '-d',
    '--name', containerName,
    '--restart', 'unless-stopped',
    '-e', 'ASX_IN_CONTAINER=1',
    '-e', 'ASX_GATEWAY_HOST=0.0.0.0',
    '-e', `ASX_GATEWAY_PORT=${String(port)}`,
    '-e', `ASX_HARNESS_PREFIX=${VAULT_HARNESS_PREFIX}`,
    '-e', 'XDG_CONFIG_HOME=/root/.config',
    '-p', `${opts.publishHost ?? '127.0.0.1'}:${port}:${port}`,
    '-v', `${volumeName}:/home`,
    '-v', `${harnessVolume}:${CONTAINER_HARNESS_MOUNT}`,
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
  // Fail closed before touching Docker: an exposed publish host needs apiKeys.
  const gcfg = getGatewayConfig();
  const exposure = exposureError(gcfg);
  if (exposure) throw new Error(exposure);
  await ensureVaultImage(imageName);

  const requestedPort = Number(process.env.ASX_GATEWAY_PORT) || 8080;
  // docker -p takes an IP; `localhost` would also never match the reported HostIp.
  const publishHost = gcfg.server.publishHost.trim().toLowerCase() === 'localhost' ? '127.0.0.1' : gcfg.server.publishHost;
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
    publishedHost: publishedHostFromBindings(info?.HostConfig?.PortBindings),
    requestedHost: publishHost,
    hasConfigMount: bindsIncludeConfigMount(info?.HostConfig?.Binds, hostConfigDir),
    hasDistMount: bindsIncludeDistMount(info?.HostConfig?.Binds, hostDistDir),
    hasHarnessMount: bindsIncludeHarnessMount(info?.HostConfig?.Binds),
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
    // Defer the reload while requests are in flight: a restart kills every
    // live SSE stream ("Connection lost mid-response" in harness CLIs).
    // The stale stamp stays, so the next asx command retries the reload.
    const port = requestedPort;
    const busy = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) })
      .then((r) => r.json())
      .then((j: any) => (j?.activity?.activeRequests ?? 0) > 0)
      .catch(() => false);
    if (busy && !process.env.ASX_FORCE_GATEWAY_RELOAD) {
      console.log('Gateway code changed but requests are in flight — keeping the old code; the reload applies once idle.');
      return;
    }
    console.log('Reloading gateway (JS changed, vault image reused)...');
    await execFileAsync('docker', ['restart', '-t', '30', containerName], { timeout: 60_000 });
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
  try {
    await execFileAsync('docker', ['volume', 'create', DEFAULT_VAULT_HARNESS_VOLUME], { timeout: 5000 });
  } catch {}

  await execFileAsync('docker', buildVaultRunArgs({
    port: requestedPort,
    containerName,
    imageName,
    volumeName,
    hostConfigDir,
    hostDistDir,
    publishHost,
  }), { timeout: 15_000 });
  writeLoadedCodeMs(latestCodeMs);
  // A fresh image wipes /etc/passwd while /home/* persists in the volume —
  // recreate every known vault user so usage/refresh/login keep working.
  try {
    const { reprovisionVaultUsers } = await import('./users.js');
    const fixed = await reprovisionVaultUsers();
    if (fixed.length) console.log(`Recreated ${fixed.length} vault user(s): ${fixed.join(', ')}`);
  } catch (e: any) {
    console.log(`Warning: could not reprovision vault users (${e?.message || e})`);
  }
}

export async function stopVault(containerName = DEFAULT_VAULT_CONTAINER): Promise<void> {
  const status = await getVaultStatus(containerName);
  if (status === 'running') {
    await execFileAsync('docker', ['stop', '-t', '2', containerName], { timeout: 10_000 });
  }
}

export const VAULT_DEFAULT_PATH = `${VAULT_HARNESS_PREFIX}/bin:${VAULT_HARNESS_PREFIX}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

export interface ExecVaultOptions {
  user?: string;
  cwd?: string;
  env?: Record<string, string>;
  interactive?: boolean;
  /** Allocate a TTY so npm/curl can draw their own progress (no stdin). */
  tty?: boolean;
  /** Kill the exec after this many ms. Default 60s; installs should pass 300s. */
  timeout?: number;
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
    PATH: VAULT_DEFAULT_PATH,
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
  // The gateway itself runs inside the vault: run the command directly (as the
  // vault user via runuser) instead of shelling out to a docker it doesn't have.
  if (isInVaultContainer()) return execInContainer(command, opts);
  const args = ['exec'];
  if (opts.interactive) args.push('-it');
  else if (opts.tty) args.push('-t');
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

  const inherit = !!(opts.interactive || opts.tty);
  const timeoutMs = opts.timeout ?? 60_000;
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    if (!inherit) {
      child.stdout?.on('data', (buf: Buffer) => { stdout += buf.toString(); });
      child.stderr?.on('data', (buf: Buffer) => { stderr += buf.toString(); });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ code: 124, stdout, stderr: stderr || `docker exec timed out after ${timeoutMs}ms` });
        return;
      }
      // Signal-terminated (Ctrl-C SIGINT, external kill, ...): code is null and
      // must never collapse to 0 — a killed login is not a successful login.
      if (code == null) {
        resolve({ code: 128, stdout, stderr: stderr || `docker exec terminated by ${signal}` });
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

/** Argv + env for running `command` in this container as `opts.user` (docker exec -u equivalent). */
export function containerExecSpec(command: string[], opts: ExecVaultOptions = {}): { argv: string[]; env: NodeJS.ProcessEnv } {
  const asUser = opts.user && opts.user !== 'root';
  const env: NodeJS.ProcessEnv = { ...process.env, ...(asUser ? vaultUserExecEnv(opts.user!, opts.env) : opts.env) };
  return { argv: asUser ? ['runuser', '-u', opts.user!, '--', ...command] : command, env };
}

function execInContainer(command: string[], opts: ExecVaultOptions): Promise<DockerExecResult> {
  const { argv, env } = containerExecSpec(command, opts);
  const timeoutMs = opts.timeout ?? 60_000;
  return new Promise((resolve, reject) => {
    // Own process group so a timeout also stops runuser's children (npm, curl | bash).
    const child = spawn(argv[0], argv.slice(1), { env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (buf: Buffer) => { stdout += buf.toString(); });
    child.stderr?.on('data', (buf: Buffer) => { stderr += buf.toString(); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch {}
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) resolve({ code: 124, stdout, stderr: stderr || `timed out after ${timeoutMs}ms` });
      else resolve({ code: code ?? 128, stdout, stderr: code == null ? stderr || `terminated by ${signal}` : stderr });
    });
  });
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
