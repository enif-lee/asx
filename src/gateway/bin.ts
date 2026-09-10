import { startGatewayServer } from './server.js';
import { ensureOAuthHarnesses } from '../engine/harness-install.js';
import { isInVaultContainer } from '../docker/container.js';

const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
const host = process.env.ASX_GATEWAY_HOST
  || (isInVaultContainer() ? '0.0.0.0' : '127.0.0.1');

(async () => {
  try {
    await ensureOAuthHarnesses();
    const handle = await startGatewayServer({ port, host });
    console.log(`ASX Central Gateway running at ${handle.url}`);

    const shutdown = async () => {
      await handle.stop();
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    console.error('Failed to start ASX Central Gateway:', err);
    process.exit(1);
  }
})();
