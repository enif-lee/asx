import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const state = vi.hoisted(() => ({
  saved: {} as Record<string, string>,
  accounts: {} as Record<string, any>,
  active: {} as Record<string, string>,
  agyHome: '',
}));

vi.mock('../storage/secure-store.js', () => ({
  setSecret: vi.fn(async (provider: string, name: string, value: string) => {
    state.saved[`${provider}/${name}`] = value;
  }),
  getSecret: vi.fn(async (provider: string, name: string) => {
    return state.saved[`${provider}/${name}`] || null;
  }),
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((account: any) => {
    state.accounts[`${account.provider}/${account.name}`] = account;
  }),
  setActive: vi.fn((provider: string, name: string) => {
    state.active[provider] = name;
  }),
  getAccount: vi.fn((provider: string, name: string) => {
    return state.accounts[`${provider}/${name}`] || null;
  }),
  getActive: vi.fn((provider: string) => {
    return state.active[provider] || null;
  }),
}));

vi.mock('../utils/platform.js', async (importOriginal) => {
  const mod: any = await importOriginal();
  return {
    ...mod,
    getAgyHome: () => state.agyHome,
    getAgyAuthPath: () => path.join(state.agyHome, 'oauth_creds.json'),
    getAgyAccountsPath: () => path.join(state.agyHome, 'google_accounts.json'),
    getGeminiHome: () => state.agyHome,
    getGeminiAuthPath: () => path.join(state.agyHome, 'oauth_creds.json'),
    getGeminiAccountsPath: () => path.join(state.agyHome, 'google_accounts.json'),
  };
});

import { agyAdapter } from './agy.js';

describe('agyAdapter', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-agy-test-'));
    state.agyHome = path.join(tmpDir, '.gemini');
    fs.mkdirSync(state.agyHome, { recursive: true });
    state.saved = {};
    state.accounts = {};
    state.active = {};
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loadCurrent loads from ~/.gemini/oauth_creds.json and google_accounts.json', async () => {
    const cred = {
      access_token: 'test-token',
      refresh_token: 'test-refresh',
      expiry_date: Date.now() + 3600 * 1000,
    };
    fs.writeFileSync(path.join(state.agyHome, 'oauth_creds.json'), JSON.stringify(cred), { mode: 0o600 });
    fs.writeFileSync(path.join(state.agyHome, 'google_accounts.json'), JSON.stringify({ active: 'test@example.com' }), { mode: 0o600 });

    await agyAdapter.loadCurrent('work');

    const acct = state.accounts['agy/work'];
    expect(acct).toBeDefined();
    expect(acct?.email).toBe('test@example.com');
    expect(acct?.profileType).toBe('system');

    const secret = state.saved['agy/work'];
    expect(secret).toContain('test-token');
  });

  it('switchTo writes stored OAuth creds back to ~/.gemini/oauth_creds.json', async () => {
    const cred = {
      access_token: 'switched-token',
      refresh_token: 'switched-refresh',
      expiry_date: Date.now() + 3600 * 1000,
    };
    state.saved['agy/personal'] = JSON.stringify(cred);
    state.accounts['agy/personal'] = {
      provider: 'agy',
      name: 'personal',
      email: 'personal@example.com',
      profileType: 'isolated',
    };

    await agyAdapter.switchTo('personal');

    const authFile = path.join(state.agyHome, 'oauth_creds.json');
    expect(fs.existsSync(authFile)).toBe(true);
    const written = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    expect(written.access_token).toBe('switched-token');

    expect(state.active.agy).toBe('personal');
  });

  it('reports agy is not expired (delegated to native binary refresh)', async () => {
    expect(await agyAdapter.isExpired!('any')).toBe(false);
  });

  it('formats usage with email and OAuth exp', async () => {
    const cred = {
      token: {
        access_token: 'token',
        expiry: '2026-09-04T12:00:00Z',
      },
    };
    state.saved['agy/test'] = JSON.stringify(cred);
    const usage = await agyAdapter.getUsage('test');
    expect(usage).toContain('Google OAuth');
  });

  it('syncs back live refreshed token from current active account before switching away', async () => {
    // 1. Initial state: 'work' is active with old token in vault
    state.active.agy = 'work';
    state.saved['agy/work'] = JSON.stringify({ access_token: 'work-old-token' });
    state.saved['agy/personal'] = JSON.stringify({ access_token: 'personal-token' });

    // 2. Simulate native agy binary having refreshed the active token on disk
    const authFile = path.join(state.agyHome, 'oauth_creds.json');
    const refreshedCred = { access_token: 'work-live-refreshed-token', refresh_token: 'r2' };
    fs.writeFileSync(authFile, JSON.stringify(refreshedCred), { mode: 0o600 });

    // 3. Switch away to 'personal'
    await agyAdapter.switchTo('personal');

    // 4. Verify: 'work' vault was automatically synced back with the live refreshed token!
    const workVault = JSON.parse(state.saved['agy/work']);
    expect(workVault.access_token).toBe('work-live-refreshed-token');

    // 5. Verify: 'personal' token is now written to active authFile
    const written = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    expect(written.access_token).toBe('personal-token');
    expect(state.active.agy).toBe('personal');
  });

  it('handles concurrent getCurrentEmail and getUsage calls safely', async () => {
    const cred = {
      access_token: 'ya29.test',
      expiry_date: Date.now() + 3600000,
    };
    fs.writeFileSync(path.join(state.agyHome, 'oauth_creds.json'), JSON.stringify(cred), { mode: 0o600 });
    fs.writeFileSync(path.join(state.agyHome, 'google_accounts.json'), JSON.stringify({ active: 'test@example.com' }), { mode: 0o600 });

    const results = await Promise.all([
      agyAdapter.getCurrentEmail(),
      agyAdapter.getUsage(),
      agyAdapter.getCurrentCredential(),
    ]);

    expect(results[0]).toBe('test@example.com');
    expect(results[1]).toContain('test@example.com');
    expect(results[2]).toContain('ya29.test');
  });
});
