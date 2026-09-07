import { startGatewayServer } from './server.js';

const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;

(async () => {
  try {
    const handle = await startGatewayServer({ port, host: '127.0.0.1' });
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
