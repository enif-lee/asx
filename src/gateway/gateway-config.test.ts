import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gatewaySettings, getGatewayConfig, resetGatewayConfigCache, saveGatewaySettings } from './gateway-config.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-gwcfg-'));
  file = path.join(dir, 'gateway.json');
  process.env.ASX_GATEWAY_CONFIG = file;
  resetGatewayConfigCache();
});

afterEach(() => {
  delete process.env.ASX_GATEWAY_CONFIG;
  resetGatewayConfigCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('gateway settings', () => {
  it('defaults to every menubar account and hides file-only keys', () => {
    const s = gatewaySettings();
    expect(s.menubar.accounts).toBeNull();
    expect(s.routing.strategy).toBe('priority');
    expect(s).not.toHaveProperty('apiKeys');
    expect(s.routing).not.toHaveProperty('weights');
  });

  it('merges a patch and keeps file-only keys as written', () => {
    fs.writeFileSync(file, JSON.stringify({
      apiKeys: ['k'],
      routing: { strategy: 'weighted', weights: { a: 2 }, sessionAffinity: { ttlSeconds: 60 } },
      custom: { x: 1 },
    }));
    const s = saveGatewaySettings({
      routing: { strategy: 'round-robin', sessionAffinity: { enabled: true } },
      retry: { requestRetry: 2 },
      menubar: { accounts: ['pg'] },
    });
    expect(s.routing.strategy).toBe('round-robin');
    expect(s.routing.sessionAffinity).toEqual({ enabled: true, ttlSeconds: 60 });
    expect(s.retry.requestRetry).toBe(2);
    expect(s.menubar.accounts).toEqual(['pg']);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw.apiKeys).toEqual(['k']);
    expect(raw.routing.weights).toEqual({ a: 2 });
    expect(raw.custom).toEqual({ x: 1 });
    expect(getGatewayConfig().retry.requestRetry).toBe(2);
  });

  it('removes the menubar list on null', () => {
    saveGatewaySettings({ menubar: { accounts: [] } });
    expect(gatewaySettings().menubar.accounts).toEqual([]);
    saveGatewaySettings({ menubar: { accounts: null } });
    expect(gatewaySettings().menubar.accounts).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).menubar).toEqual({});
  });

  it('saves and removes the account display order', () => {
    expect(gatewaySettings().dashboard.accountOrder).toBeNull();
    saveGatewaySettings({ dashboard: { accountOrder: ['b', 'a'] } });
    expect(gatewaySettings().dashboard.accountOrder).toEqual(['b', 'a']);
    saveGatewaySettings({ dashboard: { accountOrder: null } });
    expect(gatewaySettings().dashboard.accountOrder).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).dashboard).toEqual({});
  });

  it('rejects file-only keys and invalid values without writing', () => {
    expect(() => saveGatewaySettings({ apiKeys: ['x'] })).toThrow();
    expect(() => saveGatewaySettings({ routing: { weights: { a: 1 } } })).toThrow();
    expect(() => saveGatewaySettings({ retry: { requestRetry: -1 } })).toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('leaves an unparsable file untouched', () => {
    fs.writeFileSync(file, '{ broken');
    expect(() => saveGatewaySettings({ retry: { requestRetry: 1 } })).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{ broken');
  });
});
