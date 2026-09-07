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
  });

  it('serves dashboard html page', async () => {
    const res = await fetch(`${gateway.url}/dashboard`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain('asx gateway');
    expect(html).toContain('Accounts &amp; Vault');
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
});
