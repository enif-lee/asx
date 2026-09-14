import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startGatewayServer, type GatewayHandle } from './server.js';

describe('Central Gateway Server', () => {
  let gateway: GatewayHandle;

  beforeAll(async () => {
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
    expect(html).toContain('Accounts');
    expect(html).not.toContain('tab-btn-usage');
    expect(html).toContain('usage-bar-track');
    expect(html).not.toContain('id="tab-usage"');
    expect(html).toMatch(/\.status\s*\{[^}]*color:\s*var\(--ok\)/);
    expect(html).toMatch(/\.status\.off\s*\{[^}]*color:\s*var\(--danger\)/);
  });

  it('serves dashboard html twice with the same usage bar structure', async () => {
    const a = await fetch(`${gateway.url}/dashboard`);
    const b = await fetch(`${gateway.url}/dashboard`);
    const ha = await a.text();
    const hb = await b.text();
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(ha).toContain('usage-bar-fill');
    expect(hb).toContain('usage-bar-fill');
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
    }
  }, 20_000);
});
