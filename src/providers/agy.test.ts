import { describe, it, expect, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
  accounts: {} as Record<string, any>,
  active: {} as Record<string, string>,
  vaultUser: null as string | null,
  vaultRead: null as string | null,
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((account: any) => {
    state.accounts[`${account.provider}/${account.name}`] = account;
  }),
  setActive: vi.fn((provider: string, name: string) => {
    state.active[provider] = name;
  }),
  getAccountByName: vi.fn((_name: string) => (
    state.vaultUser
      ? { provider: 'agy', name: _name, profileType: 'vault', vaultUser: state.vaultUser }
      : null
  )),
}));

const vaultWrites = vi.hoisted(() => [] as Array<{ user: string; provider: string; content: string }>);

vi.mock('../docker/credentials.js', () => ({
  readVaultCredential: vi.fn(async () => state.vaultRead),
  writeVaultCredential: vi.fn(async (user: string, provider: string, content: string) => {
    vaultWrites.push({ user, provider, content });
  }),
}));

import { agyAdapter } from './agy.js';

describe('agyAdapter (vault-only)', () => {
  afterEach(() => {
    state.accounts = {};
    state.active = {};
    state.vaultUser = null;
    state.vaultRead = null;
    vaultWrites.length = 0;
  });

  it('reports agy is not expired', async () => {
    expect(await agyAdapter.isExpired!('any')).toBe(false);
  });

  it('reads usage from the vault container credential', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = JSON.stringify({
      token: { access_token: 'token', expiry: '2026-09-04T12:00:00Z' },
    });

    const usage = await agyAdapter.getUsage('work');
    expect(usage).toContain('Google OAuth');
  });

  it('masks API keys from the vault', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = 'AIzaSyDdEeFfGgHh';

    const usage = await agyAdapter.getUsage('work');
    expect(usage).toContain('API Key (AIza...GgHh)');
  });

  it('reports no credential when the vault has none', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = null;
    expect(await agyAdapter.getUsage('work')).toBe('No credential');
    state.vaultUser = null;
    expect(await agyAdapter.getUsage('work')).toBe('No credential');
    expect(await agyAdapter.getUsage()).toBe('No credential');
  });

  it('exposes no host snapshot APIs', () => {
    expect(agyAdapter.loadCurrent).toBeUndefined();
    expect(agyAdapter.getCurrentCredential).toBeUndefined();
    expect(agyAdapter.getCurrentEmail).toBeUndefined();
    expect(agyAdapter.clearCurrent).toBeUndefined();
  });
});
