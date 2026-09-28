import {
  DEFAULT_VAULT_CONTAINER,
  ensureVaultRunning,
  isDockerAvailable,
  stopVault,
  vaultOwnsPublishedPort,
} from '../docker/container.js';
import { killHostGatewayListeners } from '../docker/port-lock.js';
import { isGatewayRunning } from './server.js';
import { gatewayTarget } from '../client/target.js';
import { exposureError } from './gateway-config.js';

export {
  isContainerPortFrontend,
  parseLsofPc,
  shouldKillHostGatewayListener,
  killHostGatewayListeners,
} from '../docker/port-lock.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function containerGatewayReady(port: number): Promise<boolean> {
  return (await isGatewayRunning(port)) && (await vaultOwnsPublishedPort(port, DEFAULT_VAULT_CONTAINER));
}

/**
 * Start the gateway by ensuring the vault container is running.
 * Success requires the vault container to own the published port — a leftover
 * host `node dist/asx-gateway.mjs` answering /healthz is not enough.
 */
export async function startGatewayDaemon(port = 8080): Promise<boolean> {
  const exposure = exposureError();
  if (exposure) throw new Error(exposure);
  await killHostGatewayListeners(port);

  const dockerOk = await isDockerAvailable();
  if (!dockerOk) return false;

  process.env.ASX_GATEWAY_PORT = String(port);
  await ensureVaultRunning();

  for (let i = 0; i < 80; i++) {
    await sleep(250);
    if (await containerGatewayReady(port)) return true;
  }
  return false;
}

export async function stopGatewayDaemon(port = 8080): Promise<boolean> {
  await killHostGatewayListeners(port);
  await stopVault();
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    if (!(await isGatewayRunning(port))) return true;
  }
  return !(await isGatewayRunning(port));
}

export async function ensureGatewayRunning(port = Number(process.env.ASX_GATEWAY_PORT) || 8080): Promise<string> {
  // Remote target: never start Docker here; the gateway must already answer.
  const target = gatewayTarget();
  if (target.remote) {
    const ok = await fetch(`${target.url}/healthz`, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.ok).catch(() => false);
    if (!ok) throw new Error(`Remote ASX gateway ${target.url} is not answering /healthz`);
    return target.url;
  }
  const url = `http://127.0.0.1:${port}`;
  if (await containerGatewayReady(port)) return url;
  const ok = await startGatewayDaemon(port);
  if (!ok) {
    throw new Error(`Failed to start ASX gateway container on port ${port}. Is Docker running?`);
  }
  return url;
}
