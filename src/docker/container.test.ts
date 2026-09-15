import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildVaultRunArgs,
  planVaultContainerAction,
  publishedPortFromBindings,
  bindsIncludeConfigMount,
  bindsIncludeDistMount,
  bindsIncludeHarnessMount,
  hashImageInputs,
  imageInputsStale,
  shouldRebuildVaultImage,
  imageStartsGatewayBundle,
  shouldReloadGatewayCode,
  latestDistJsMtimeMs,
  vaultUserExecEnv,
  vaultHasBinary,
  CONTAINER_CONFIG_MOUNT,
  CONTAINER_DIST_MOUNT,
  DEFAULT_VAULT_VOLUME,
  VAULT_DEFAULT_PATH,
} from './container.js';
import { getAsxConfigDir } from '../utils/platform.js';

describe('vault container run plan', () => {
  it('keeps docker build context to the single gateway bundle', () => {
    const ignore = fs.readFileSync(path.resolve(__dirname, '../../.dockerignore'), 'utf8');
    expect(ignore).toMatch(/^\*\s*$/m);
    expect(ignore).toContain('!dist/asx-gateway.mjs');
    expect(ignore).not.toContain('!package.json');
    expect(ignore).not.toContain('!node_modules');
    const df = fs.readFileSync(path.resolve(__dirname, '../../docker/Dockerfile'), 'utf8');
    expect(df).toContain('asx-gateway.mjs');
    expect(df).not.toMatch(/ensure-harnesses|npm ci/);
    expect(df).toContain('ASX_HARNESS_PREFIX=/opt/asx-harnesses');
  });

  it('bind-mounts the host ASX config dir at the Linux path the gateway reads', () => {
    const hostDir = getAsxConfigDir();
    const args = buildVaultRunArgs({ port: 8080, hostConfigDir: hostDir });
    expect(args).toContain('-v');
    expect(args).toContain(`${hostDir}:${CONTAINER_CONFIG_MOUNT}`);
    expect(args.some((a) => a.includes(`${CONTAINER_DIST_MOUNT}:ro`))).toBe(true);
    expect(args.some((a) => a.includes('asx-vault-harnesses:/opt/asx-harnesses'))).toBe(true);
    expect(bindsIncludeHarnessMount(args.filter((a) => a.includes(':/opt/asx-harnesses')))).toBe(true);
    expect(args).toContain(`${DEFAULT_VAULT_VOLUME}:/home`);
    expect(args).toContain('127.0.0.1:8080:8080');
    expect(args).toContain('XDG_CONFIG_HOME=/root/.config');
    expect(CONTAINER_CONFIG_MOUNT).toBe('/root/.config/asx');
    expect(VAULT_DEFAULT_PATH.split(':')).toContain('/usr/local/bin');
    expect(VAULT_DEFAULT_PATH.split(':')).toContain('/opt/asx-harnesses/bin');
  });

  it('overrides inherited /root XDG paths when execing as a vault user', () => {
    const env = vaultUserExecEnv('personal', { AGENT_CLI_CREDENTIAL_STORE: 'file' });
    expect(env.HOME).toBe('/home/personal');
    expect(env.USER).toBe('personal');
    expect(env.XDG_CONFIG_HOME).toBe('/home/personal/.config');
    expect(env.XDG_CACHE_HOME).toBe('/home/personal/.cache');
    expect(env.AGENT_CLI_CREDENTIAL_STORE).toBe('file');
    expect(env.PATH).toContain('/opt/asx-harnesses/bin');
    expect(env.XDG_CONFIG_HOME).not.toBe('/root/.config');
  });

  it('recreates when the published port does not match the requested port', () => {
    expect(planVaultContainerAction({
      exists: true,
      status: 'running',
      labeled: true,
      publishedPort: 18080,
      hasConfigMount: true,
      requestedPort: 8080,
    })).toBe('recreate');
  });

  it('recreates a running labeled container that is missing the config mount', () => {
    expect(planVaultContainerAction({
      exists: true,
      status: 'running',
      labeled: true,
      publishedPort: 8080,
      hasConfigMount: false,
      requestedPort: 8080,
    })).toBe('recreate');
  });

  it('rebuilds the image only when Dockerfile/deps/harness hash changes', () => {
    expect(imageInputsStale({ labeled: true, imageHash: 'abc', currentHash: 'abc' })).toBe(false);
    expect(imageInputsStale({ labeled: true, imageHash: 'abc', currentHash: 'def' })).toBe(true);
    expect(imageInputsStale({ labeled: true, currentHash: 'abc' })).toBe(true);
    expect(imageInputsStale({ labeled: false, imageHash: 'abc', currentHash: 'abc' })).toBe(true);
  });

  it('keeps a pre-hash vault image and rebuilds only after inputs change', () => {
    expect(shouldRebuildVaultImage({ labeled: true, currentHash: 'aaa' })).toBe('migrate');
    expect(shouldRebuildVaultImage({ labeled: true, currentHash: 'aaa', stampHash: 'aaa' })).toBe('skip');
    expect(shouldRebuildVaultImage({ labeled: true, currentHash: 'bbb', stampHash: 'aaa' })).toBe('rebuild');
    expect(shouldRebuildVaultImage({ labeled: false, currentHash: 'aaa', stampHash: 'aaa' })).toBe('rebuild');
  });

  it('rejects pre-vite image commands that still launch dist/gateway/bin.js', () => {
    expect(imageStartsGatewayBundle(['node', '/app/dist/asx-gateway.mjs'])).toBe(true);
    expect(imageStartsGatewayBundle(['node', 'dist/asx-gateway.mjs'])).toBe(true);
    expect(imageStartsGatewayBundle(['node', 'dist/gateway/bin.js'])).toBe(false);
    expect(imageStartsGatewayBundle(undefined)).toBe(false);
  });

  it('hashes image input files stably and changes when content changes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-img-hash-'));
    const file = path.join(dir, 'Dockerfile');
    fs.writeFileSync(file, 'FROM node:20\n');
    const a = hashImageInputs([file]);
    expect(hashImageInputs([file])).toBe(a);
    fs.appendFileSync(file, '# change\n');
    expect(hashImageInputs([file])).not.toBe(a);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('restarts a running container when mounted JS is newer than the last loaded copy', () => {
    expect(shouldReloadGatewayCode({ running: true, latestCodeMs: 2_000, loadedCodeMs: 1_000 })).toBe(true);
    expect(shouldReloadGatewayCode({ running: true, latestCodeMs: 1_000, loadedCodeMs: 1_000 })).toBe(false);
    expect(shouldReloadGatewayCode({ running: false, latestCodeMs: 2_000, loadedCodeMs: 1_000 })).toBe(false);
    expect(shouldReloadGatewayCode({ running: true, latestCodeMs: 2_000 })).toBe(true);
    expect(planVaultContainerAction({
      exists: true,
      status: 'running',
      labeled: true,
      publishedPort: 8080,
      hasConfigMount: true,
      hasDistMount: true,
      requestedPort: 8080,
      codeStale: true,
    })).toBe('restart');
  });

  it('recreates a running container that is missing the harness volume', () => {
    expect(planVaultContainerAction({
      exists: true,
      status: 'running',
      labeled: true,
      publishedPort: 8080,
      hasConfigMount: true,
      hasDistMount: true,
      hasHarnessMount: false,
      requestedPort: 8080,
    })).toBe('recreate');
  });

  it('recreates a running container that is missing the dist bind-mount', () => {
    expect(planVaultContainerAction({
      exists: true,
      status: 'running',
      labeled: true,
      publishedPort: 8080,
      hasConfigMount: true,
      hasDistMount: false,
      requestedPort: 8080,
    })).toBe('recreate');
  });

  it('recreates when the running container is not the current image', () => {
    expect(planVaultContainerAction({
      exists: true,
      status: 'running',
      labeled: true,
      publishedPort: 8080,
      hasConfigMount: true,
      requestedPort: 8080,
      imageMatches: false,
    })).toBe('recreate');
  });

  it('reuses a running labeled container on the requested port with config mount', () => {
    expect(planVaultContainerAction({
      exists: true,
      status: 'running',
      labeled: true,
      publishedPort: 8080,
      hasConfigMount: true,
      requestedPort: 8080,
    })).toBe('reuse');
  });

  it('parses HostConfig.PortBindings and config bind mounts', () => {
    expect(publishedPortFromBindings({
      '18080/tcp': [{ HostPort: '18080' }],
    })).toBe(18080);
    const hostDir = getAsxConfigDir();
    expect(bindsIncludeConfigMount(
      [`${hostDir}:${CONTAINER_CONFIG_MOUNT}`],
      hostDir,
    )).toBe(true);
    expect(bindsIncludeConfigMount(
      [`/host_mnt${hostDir}:${CONTAINER_CONFIG_MOUNT}`],
      hostDir,
    )).toBe(true);
    expect(bindsIncludeConfigMount(['asx-vault-home:/home'], hostDir)).toBe(false);
    const distDir = '/opt/asx/dist';
    expect(bindsIncludeDistMount([`${distDir}:${CONTAINER_DIST_MOUNT}:ro`], distDir)).toBe(true);
    expect(bindsIncludeDistMount([`/host_mnt${distDir}:${CONTAINER_DIST_MOUNT}:ro`], distDir)).toBe(true);
    expect(bindsIncludeDistMount(['asx-vault-home:/home'], distDir)).toBe(false);
  });

  it('latestDistJsMtimeMs uses the gateway bundle mtime only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-dist-mtime-'));
    fs.mkdirSync(path.join(dir, 'gateway'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'gateway', 'bin.js'), 'old');
    const bundle = path.join(dir, 'asx-gateway.mjs');
    fs.writeFileSync(bundle, 'bundle');
    const t1 = Date.now();
    fs.utimesSync(bundle, t1 / 1000, t1 / 1000);
    expect(latestDistJsMtimeMs(dir)).toBeGreaterThanOrEqual(t1 - 2000);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('vaultHasBinary resolves bins via the container shell', async () => {
    const ok = async () => ({ code: 0, stdout: '/usr/local/bin/grok\n', stderr: '' });
    const missing = async () => ({ code: 1, stdout: '', stderr: '' });
    const throwing = async () => { throw new Error('docker down'); };
    await expect(vaultHasBinary('grok', ok)).resolves.toBe(true);
    await expect(vaultHasBinary('grok', missing)).resolves.toBe(false);
    await expect(vaultHasBinary('grok', throwing)).resolves.toBe(false);
    await expect(vaultHasBinary('grok; evil', ok)).resolves.toBe(false);
  });
});
