import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApiKey, deleteApiKey, listKeyViews, resetGatewayConfigCache, updateApiKey } from './gateway-config.js';
import { RequestLog } from './request-log.js';
import { normalizeEndpoint, requestContext } from './request-context.js';
import { derivedKeyId } from './inbound-auth.js';
import { startGatewayServer } from './server.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-admin-'));
  file = path.join(dir, 'gateway.json');
  process.env.ASX_GATEWAY_CONFIG = file;
  resetGatewayConfigCache();
});

afterEach(() => {
  process.env.ASX_GATEWAY_CONFIG = `${process.env.TMPDIR || '/tmp'}/asx-test-no-gateway.json`;
  resetGatewayConfigCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (cfg: unknown) => { fs.writeFileSync(file, JSON.stringify(cfg)); resetGatewayConfigCache(); };

describe('API key management', () => {
  it('lists legacy and named keys without the key itself', () => {
    write({ apiKeys: ['legacy-secret-1', { key: 'mgr-secret-22', scope: 'manager', name: 'ci' }], routing: { strategy: 'priority' } });
    const views = listKeyViews();
    expect(views).toMatchObject([
      { id: derivedKeyId('legacy-secret-1'), name: 'legacy key', scope: 'admin', prefix: '…', legacy: true },
      { id: derivedKeyId('mgr-secret-22'), name: 'ci', scope: 'manager', legacy: false },
    ]);
    expect(JSON.stringify(views)).not.toContain('secret-1');
  });

  it('creates, renames, rescopes and revokes, keeping other settings', () => {
    write({ apiKeys: ['legacy-secret-1'], menubar: { accounts: ['a'] } });
    const created = createApiKey('laptop', 'manager');
    expect(created.key).toMatch(/^asx_/);
    expect(created.prefix).toBe(`asx_…${created.key.slice(-4)}`);
    updateApiKey(derivedKeyId('legacy-secret-1'), { name: 'owner' });
    updateApiKey(created.id, { scope: 'admin' });
    let raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.menubar).toEqual({ accounts: ['a'] });
    expect(raw.apiKeys[0]).toMatchObject({ key: 'legacy-secret-1', name: 'owner', scope: 'admin' });
    expect(raw.apiKeys[1]).toMatchObject({ id: created.id, name: 'laptop', scope: 'admin' });
    deleteApiKey(created.id);
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.apiKeys).toHaveLength(1);
  });

  it('refuses to lock admins out or leave an exposed gateway keyless', () => {
    write({ apiKeys: [{ key: 'adm-secret', scope: 'admin', id: 'k_a' }, { key: 'mgr-secret', scope: 'manager', id: 'k_i' }] });
    expect(() => updateApiKey('k_a', { scope: 'manager' })).toThrow(/admin key must remain/);
    expect(() => deleteApiKey('k_a')).toThrow(/admin key must remain/);
    deleteApiKey('k_i');
    write({ apiKeys: [{ key: 'adm-secret', scope: 'admin', id: 'k_a' }], server: { publishHost: '0.0.0.0' } });
    expect(() => deleteApiKey('k_a')).toThrow(/exposed/);
    expect(() => deleteApiKey('nope')).toThrow(/not found/);
  });
});

describe('request attribution', () => {
  it('records the key and endpoint from the request context', () => {
    const log = new RequestLog(':memory:');
    requestContext.run({ keyId: 'k_1', endpoint: 'POST /v1/messages' }, () => {
      log.recordRequest({ account: 'a', provider: 'claude', model: 'm', status: 'ok', input: 10, output: 2 });
    });
    log.recordRequest({ account: 'a', provider: 'claude', model: 'm', status: 'upstream_error', keyId: 'k_2', endpoint: 'POST /v1/chat/completions' });
    const byKey = log.getByKey().sort((a, b) => a.key.localeCompare(b.key));
    expect(byKey).toMatchObject([{ key: 'k_1', requests: 1, errors: 0 }, { key: 'k_2', requests: 1, errors: 1 }]);
    expect(log.getByEndpoint().map((r) => r.key).sort()).toEqual(['POST /v1/chat/completions', 'POST /v1/messages']);
    expect(log.getRecent(5, { keyId: 'k_1' })).toMatchObject([{ keyId: 'k_1', endpoint: 'POST /v1/messages' }]);
    expect(log.getDailyByKey(0)).toHaveLength(2);
  });

  it('collapses model and resource ids in endpoints', () => {
    expect(normalizeEndpoint('post', '/v1beta/models/gemini-3:generateContent')).toBe('POST /v1beta/models/*:generateContent');
    expect(normalizeEndpoint('GET', '/v1/videos/vid_123')).toBe('GET /v1/videos/*');
    expect(normalizeEndpoint('POST', '/v1/messages')).toBe('POST /v1/messages');
  });
});

describe('/api/admin', () => {
  it('needs an admin key and serves overview and key management', async () => {
    write({ apiKeys: [{ key: 'adm-secret', scope: 'admin', id: 'k_a', name: 'owner' }, { key: 'mgr-secret', scope: 'manager', id: 'k_i' }] });
    const gw = await startGatewayServer({ port: 0, host: '127.0.0.1' } as any);
    try {
      const get = (p: string, key: string) => fetch(`${gw.url}${p}`, { headers: { authorization: `Bearer ${key}` } });
      expect((await get('/api/admin/overview', 'mgr-secret')).status).toBe(200);
      const mgrCreate = await fetch(`${gw.url}/api/admin/keys`, { method: 'POST', headers: { authorization: 'Bearer mgr-secret' }, body: JSON.stringify({ name: 'x' }) });
      expect(mgrCreate.status).toBe(403);
      const ov = await (await get('/api/admin/overview?days=7', 'adm-secret')).json();
      expect(ov.days).toBe(7);
      expect(ov.keys.map((k: any) => k.id)).toEqual(['k_a', 'k_i']);
      expect(ov.byKey.map((r: any) => r.key).sort()).toEqual(['k_a', 'k_i']);
      const created = await fetch(`${gw.url}/api/admin/keys`, { method: 'POST', headers: { authorization: 'Bearer adm-secret' }, body: JSON.stringify({ name: 'ci', scope: 'manager' }) });
      expect(created.status).toBe(201);
      const { key } = await created.json();
      expect((await get('/v1/models', key.key)).status).toBe(200);
      const del = await fetch(`${gw.url}/api/admin/keys/${key.id}`, { method: 'DELETE', headers: { authorization: 'Bearer adm-secret' } });
      expect(del.status).toBe(200);
      expect((await get('/v1/models', key.key)).status).toBe(401);
      const lockout = await fetch(`${gw.url}/api/admin/keys/k_a`, { method: 'DELETE', headers: { authorization: 'Bearer adm-secret' } });
      expect(lockout.status).toBe(400);
      expect((await fetch(`${gw.url}/dashboard/admin`)).status).toBe(200);
    } finally {
      await gw.stop();
    }
  }, 20_000);

  it('keyless: refuses another origin even with a forged X-Forwarded-Host, and non-loopback Hosts', async () => {
    write({});
    const gw = await startGatewayServer({ port: 0, host: '127.0.0.1' } as any);
    try {
      const forged = await fetch(`${gw.url}/api/admin/keys`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' },
        body: JSON.stringify({ name: 'x', scope: 'admin' }),
      });
      expect(forged.status).toBe(403);
      expect(forged.headers.get('access-control-allow-origin')).toBeNull();
      const pre = await fetch(`${gw.url}/api/admin/overview`, { method: 'OPTIONS' });
      expect(pre.headers.get('access-control-allow-origin')).toBeNull();
      expect((await fetch(`${gw.url}/api/admin/overview`)).status).toBe(200);
      const rebound = await new Promise<number>((resolve) => {
        const u = new URL(gw.url);
        const r = http.request({ host: u.hostname, port: u.port, path: '/api/admin/overview', headers: { host: 'attacker.example' } }, (res) => { res.resume(); resolve(res.statusCode || 0); });
        r.end();
      });
      expect(rebound).toBe(403);
      expect(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).apiKeys : undefined).toBeUndefined();
    } finally {
      await gw.stop();
    }
  });
});
