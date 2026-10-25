import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sortByAccountOrder } from './account-order.js';
import { gatewaySettings, resetGatewayConfigCache, saveGatewaySettings } from './gateway-config.js';

vi.mock('../storage/account-store.js', () => ({
  getAccountByName: (name: string) => (name === 'b' ? { provider: 'codex', name } : undefined),
  renameAccount: vi.fn(),
}));

const rows = (...names: string[]) => names.map((accountName) => ({ accountName }));

describe('sortByAccountOrder', () => {
  it('is alphabetical without an order', () => {
    expect(sortByAccountOrder(rows('c', 'a', 'b')).map((r) => r.accountName)).toEqual(['a', 'b', 'c']);
  });

  it('puts listed names first in list order, the rest alphabetically after', () => {
    const out = sortByAccountOrder(rows('a', 'b', 'c', 'd'), ['c', 'gone', 'a']);
    expect(out.map((r) => r.accountName)).toEqual(['c', 'a', 'b', 'd']);
  });
});

describe('rename keeps the display order', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-order-'));
    process.env.ASX_GATEWAY_CONFIG = path.join(dir, 'gateway.json');
    resetGatewayConfigCache();
  });

  afterEach(() => {
    delete process.env.ASX_GATEWAY_CONFIG;
    resetGatewayConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('replaces the old name in dashboard.accountOrder', async () => {
    const { renameAccountByName } = await import('./account-admin.js');
    saveGatewaySettings({ dashboard: { accountOrder: ['a', 'b', 'c'] } });
    renameAccountByName('b', 'bb');
    expect(gatewaySettings().dashboard.accountOrder).toEqual(['a', 'bb', 'c']);
  });
});
