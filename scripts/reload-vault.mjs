import { ensureVaultRunning } from '../src/docker/container.ts';
await ensureVaultRunning();
console.log('vault ready');
