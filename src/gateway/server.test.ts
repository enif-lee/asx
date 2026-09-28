import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startGatewayServer, type GatewayHandle } from './server.js';
import { resetGatewayConfigCache } from './gateway-config.js';

describe('Central Gateway Server', () => {
  let gateway: GatewayHandle;

  beforeAll(async () => {
    const index = path.resolve('dist/dashboard/index.html');
    if (!fs.existsSync(index)) {
      execSync('./node_modules/.bin/vite build --config dashboard/vite.config.ts', { stdio: 'inherit' });
    }
    gateway = await startGatewayServer({ port: 9988, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await gateway.stop();
  });

  it('responds to healthcheck with ok status', async () => {
    const res = await fetch(`${gateway.url}/healthz`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe('ok');
    expect(json.service).toBe('asx-gateway');
  });

  it('reads and saves dashboard settings in gateway.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-settings-'));
    process.env.ASX_GATEWAY_CONFIG = path.join(dir, 'gateway.json');
    try {
      const get = await (await fetch(`${gateway.url}/api/settings`)).json();
      expect(get.settings.menubar.accounts).toBeNull();
      const put = await fetch(`${gateway.url}/api/settings`, {
        method: 'PUT',
        body: JSON.stringify({ settings: { menubar: { accounts: ['a'] }, retry: { requestRetry: 1 } } }),
      });
      expect(put.status).toBe(200);
      expect((await put.json()).settings.menubar.accounts).toEqual(['a']);
      const bad = await fetch(`${gateway.url}/api/settings`, { method: 'PUT', body: JSON.stringify({ settings: { apiKeys: ['x'] } }) });
      expect(bad.status).toBe(400);
      expect(JSON.parse(fs.readFileSync(process.env.ASX_GATEWAY_CONFIG, 'utf8')).apiKeys).toBeUndefined();
    } finally {
      delete process.env.ASX_GATEWAY_CONFIG;
      resetGatewayConfigCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves models API with composite virtual models format', async () => {
    const res = await fetch(`${gateway.url}/v1/models`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.object).toBe('list');
    expect(Array.isArray(json.data)).toBe(true);
  }, 20_000);

  it('returns alphabetized $profile $name labels on GET /v1/models twice', async () => {
    const first = await fetch(`${gateway.url}/v1/models`);
    const second = await fetch(`${gateway.url}/v1/models`);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const a = await first.json() as { object: string; data: Array<{ id: string; display_name?: string }> };
    const b = await second.json() as { object: string; data: Array<{ id: string }> };
    expect(a.object).toBe('list');
    expect(b.object).toBe('list');
    const labels = a.data.map((m) => m.id);
    expect(labels).toEqual([...labels].sort((x, y) => x.localeCompare(y, 'en-US', { numeric: true, sensitivity: 'base' })));
    for (const id of labels) {
      expect(id.includes('--')).toBe(false);
      expect(id).toMatch(/^\S+ .+$/);
    }
    expect(b.data.map((m) => m.id)).toEqual(labels);
  }, 20_000);

  it('serves dashboard html page', async () => {
    const res = await fetch(`${gateway.url}/dashboard`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain('asx gateway');
    expect(html).toContain('id="root"');
    expect(html).not.toContain('tab-btn-usage');
    expect(html).not.toContain('id="tab-usage"');
    expect(html).toMatch(/\/dashboard\/assets\//);
  });

  it('serves dashboard assets that include Accounts and usage-bar markup', async () => {
    const page = await fetch(`${gateway.url}/dashboard`);
    const html = await page.text();
    const jsMatch = html.match(/src="(\/dashboard\/assets\/[^"]+\.js)"/);
    expect(jsMatch).toBeTruthy();
    const jsRes = await fetch(`${gateway.url}${jsMatch![1]}`);
    expect(jsRes.status).toBe(200);
    const js = await jsRes.text();
    expect(js).toContain('Accounts');
    expect(js).toContain('Settings');
    expect(js).toContain('usage-bar-track');
    expect(js).toContain('usage-bar-fill');
    expect(js).toContain('/api/usage');
    expect(js).toContain('/api/model-groups');
    expect(js).toContain('/healthz');
    const root = await fetch(`${gateway.url}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('id="root"');
  });

  it('serves dashboard html twice with the same React shell', async () => {
    const a = await fetch(`${gateway.url}/dashboard`);
    const b = await fetch(`${gateway.url}/dashboard`);
    const ha = await a.text();
    const hb = await b.text();
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(ha).toContain('id="root"');
    expect(hb).toContain('id="root"');
    expect(ha).toBe(hb);
  });

  it('serves accounts and stats REST APIs', async () => {
    const accRes = await fetch(`${gateway.url}/api/accounts`);
    expect(accRes.status).toBe(200);
    const accounts = await accRes.json();
    expect(Array.isArray(accounts)).toBe(true);

    const statRes = await fetch(`${gateway.url}/api/stats`);
    expect(statRes.status).toBe(200);
    const stats = await statRes.json();
    expect(Array.isArray(stats)).toBe(true);
  });

  it('serves per-account token rollups for 5h/daily/weekly', async () => {
    const res = await fetch(`${gateway.url}/api/stats/tokens`);
    expect(res.status).toBe(200);
    const j: any = await res.json();
    expect(j.now).toBeGreaterThan(0);
    for (const w of ['5h', 'daily', 'weekly']) {
      expect(typeof j.windows[w]).toBe('object');
      for (const v of Object.values<any>(j.windows[w])) {
        expect(v).toMatchObject({
          requests: expect.any(Number),
          input: expect.any(Number),
          output: expect.any(Number),
          cached: expect.any(Number),
        });
      }
    }
  });

  it('drains in-flight requests before stop resolves', async () => {
    const g2 = await startGatewayServer({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(g2 as any).server.address().port}`;
    try {
      // A request that streams slowly: stop() must not cut it off.
      const slow = fetch(`${url}/healthz`).then((r) => r.status);
      await new Promise((r) => setTimeout(r, 50));
      const stopping = g2.stop();
      const status = await slow;
      expect([200, 503]).toContain(status);
      await stopping;
      // After drain the port is closed.
      await expect(fetch(`${url}/healthz`)).rejects.toThrow();
    } finally {
      await g2.stop().catch(() => {});
    }
  });

  it('serves a cached usage read without a refresh query', async () => {
    const res = await fetch(`${gateway.url}/api/usage?cached=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-usage-refresh-in')).not.toBeNull();
    const body = await res.json();
    const rows = Array.isArray(body) ? body : body.rows;
    expect(Array.isArray(rows)).toBe(true);
  }, 20_000);

  it('serves /api/usage as account rows with windows/na fields', async () => {
    const res = await fetch(`${gateway.url}/api/usage`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const rows = Array.isArray(body) ? body : body.rows;
    expect(Array.isArray(rows)).toBe(true);
    for (const row of rows) {
      expect(row).toHaveProperty('accountName');
      expect(row).toHaveProperty('provider');
      expect(row).toHaveProperty('na');
      expect(row).toHaveProperty('windows');
      expect(row).toHaveProperty('totalTokens');
    }
  }, 20_000);
});
