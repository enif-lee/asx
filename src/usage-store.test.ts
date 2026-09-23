import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startGatewayServer, type GatewayHandle } from './gateway/server.js';
import { GatewayStatsManager, RequestLog } from './gateway/stats.js';
import { createUsageStore, GatewayStoreError } from './usage-store.js';

const quotas = [{ label: '7d', used: 40, limit: 100, resetsAt: '2026-09-30T00:00:00Z' }] as any;

function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

/** A local store that must never be opened. */
const forbidLocal = async (): Promise<RequestLog> => { throw new Error('local DB opened while gateway is up'); };

describe('usage store', () => {
  let gateway: GatewayHandle;
  let stats: GatewayStatsManager;

  beforeAll(async () => {
    stats = new GatewayStatsManager(':memory:');
    gateway = await startGatewayServer({ port: 9991, host: '127.0.0.1', stats });
  });

  afterAll(async () => {
    await gateway.stop();
  });

  it('reads and writes through the gateway, never the local DB', async () => {
    const store = createUsageStore({ baseUrl: gateway.url, openLocal: forbidLocal });
    expect(await store.getUsageText('a1')).toBeUndefined();

    await store.saveUsage('a1', 'claude', '7d: [███░] 40%', quotas, 1_000_000);
    expect(stats.getUsageText('a1')).toEqual({ ts: 1_000_000, text: '7d: [███░] 40%' });
    expect(await store.getUsageText('a1')).toEqual({ ts: 1_000_000, text: '7d: [███░] 40%' });

    const rows = await store.getUsageHistory({ account: 'a1', sinceMs: 0, untilMs: 2_000_000 });
    expect(rows.map((r) => [r.label, r.pct])).toEqual([['7d', 40]]);
  });

  it('falls back to the local DB only when nothing listens on the port', async () => {
    const free = await listen(() => {});
    await free.close(); // port now refuses connections
    const local = new RequestLog(':memory:');
    const store = createUsageStore({ baseUrl: free.url, openLocal: async () => local });
    const close = local.close.bind(local);
    local.close = () => {}; // keep the in-memory DB across operations
    try {
      await store.saveUsage('a2', 'codex', 'text', quotas, 5_000);
      expect(await store.getUsageText('a2')).toEqual({ ts: 5_000, text: 'text' });
      expect((await store.getUsageHistory({ account: 'a2' })).length).toBe(1);
    } finally {
      close();
    }
  });

  it('treats a non-asx server on the port as no gateway', async () => {
    const other = await listen((req, res) => { res.writeHead(404); res.end(); });
    const local = new RequestLog(':memory:');
    local.close = () => {};
    try {
      const store = createUsageStore({ baseUrl: other.url, openLocal: async () => local });
      await store.saveUsage('a3', 'grok', 'x', [], 7_000);
      expect(local.getUsageText('a3')?.text).toBe('x');
    } finally {
      await other.close();
    }
  });

  it('surfaces gateway failures instead of writing the local DB', async () => {
    const broken = await listen((req, res) => {
      if (req.url === '/healthz') { res.writeHead(200); res.end(JSON.stringify({ status: 'ok', service: 'asx-gateway' })); return; }
      res.writeHead(500); res.end();
    });
    try {
      const store = createUsageStore({ baseUrl: broken.url, openLocal: forbidLocal });
      await expect(store.saveUsage('a4', 'claude', 't', quotas, 1)).rejects.toBeInstanceOf(GatewayStoreError);
      await expect(store.getUsageHistory({})).rejects.toBeInstanceOf(GatewayStoreError);
      expect(await store.getUsageText('a4')).toBeUndefined();
    } finally {
      await broken.close();
    }
  });
});
