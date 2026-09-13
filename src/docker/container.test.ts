import { describe, it, expect } from 'vitest';
import {
  buildVaultRunArgs,
  planVaultContainerAction,
  publishedPortFromBindings,
  bindsIncludeConfigMount,
  imageStaleVsHostDist,
  vaultUserExecEnv,
  vaultHasBinary,
  CONTAINER_CONFIG_MOUNT,
  DEFAULT_VAULT_VOLUME,
} from './container.js';
import { getAsxConfigDir } from '../utils/platform.js';

describe('vault container run plan', () => {
  it('bind-mounts the host ASX config dir at the Linux path the gateway reads', () => {
    const hostDir = getAsxConfigDir();
    const args = buildVaultRunArgs({ port: 8080, hostConfigDir: hostDir });
    expect(args).toContain('-v');
    expect(args).toContain(`${hostDir}:${CONTAINER_CONFIG_MOUNT}`);
    expect(args).toContain(`${DEFAULT_VAULT_VOLUME}:/home`);
    expect(args).toContain('127.0.0.1:8080:8080');
    expect(args).toContain('XDG_CONFIG_HOME=/root/.config');
    expect(CONTAINER_CONFIG_MOUNT).toBe('/root/.config/asx');
  });

  it('overrides inherited /root XDG paths when execing as a vault user', () => {
    const env = vaultUserExecEnv('personal', { AGENT_CLI_CREDENTIAL_STORE: 'file' });
    expect(env.HOME).toBe('/home/personal');
    expect(env.USER).toBe('personal');
    expect(env.XDG_CONFIG_HOME).toBe('/home/personal/.config');
    expect(env.XDG_CACHE_HOME).toBe('/home/personal/.cache');
    expect(env.AGENT_CLI_CREDENTIAL_STORE).toBe('file');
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

  it('rebuilds the image when host dist is newer than the labeled image', () => {
    expect(imageStaleVsHostDist({
      labeled: true,
      imageCreatedMs: 1_000,
      hostArtifactMtimesMs: [900, 1_100],
    })).toBe(true);
    expect(imageStaleVsHostDist({
      labeled: true,
      imageCreatedMs: 2_000,
      hostArtifactMtimesMs: [900, 1_100],
    })).toBe(false);
    expect(imageStaleVsHostDist({
      labeled: false,
      imageCreatedMs: 2_000,
      hostArtifactMtimesMs: [100],
    })).toBe(true);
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
