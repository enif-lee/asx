import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  saved: null as null | { provider: string; name: string; value: string },
  account: null as any,
  active: null as null | { provider: string; name: string },
}));

vi.mock('../storage/secure-store.js', () => ({
  setSecret: vi.fn(async (provider: string, name: string, value: string) => {
    state.saved = { provider, name, value };
  }),
  getSecret: vi.fn(async (provider: string, name: string) => {
    if (state.saved?.provider === provider && state.saved?.name === name) return state.saved.value;
    return null;
  }),
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((account: any) => {
    state.account = account;
  }),
  setActive: vi.fn((provider: string, name: string) => {
    state.active = { provider, name };
  }),
}));

import { createKeyAdapter, formatGrokBilling, grokNumVal, mapZaiRemainingToUsed, parseGrokBilling, zaiQuotaFromMonitorPayload } from './key-adapter.js';

describe('grok home', () => {
  afterEach(() => {
    state.saved = null;
    state.account = null;
    state.active = null;
  });

  it('loads Grok auth from GROK_HOME', async () => {
    const prev = process.env.GROK_HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-grok-home-'));
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ issuer: { key: 'jwt-token', email: 'g@example.com' } }));
    process.env.GROK_HOME = home;

    try {
      await createKeyAdapter('grok').loadCurrent('acct');

      expect(state.saved).toEqual({
        provider: 'grok',
        name: 'acct',
        value: JSON.stringify({ issuer: { key: 'jwt-token', email: 'g@example.com' } }),
      });
      expect(state.account?.email).toBe('g@example.com');
      await expect(createKeyAdapter('grok').getCurrentCredential?.()).resolves.toBe(JSON.stringify({ issuer: { key: 'jwt-token', email: 'g@example.com' } }));
    } finally {
      if (prev === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('supports native Grok login command', () => {
    expect(createKeyAdapter('grok').getLoginCommand?.()).toEqual(['grok', 'login']);
  });

  it('clears Grok auth from GROK_HOME', async () => {
    const prev = process.env.GROK_HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-grok-home-'));
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ issuer: { key: 'jwt-token' } }));
    process.env.GROK_HOME = home;

    try {
      await createKeyAdapter('grok').clearCurrent?.();

      expect(fs.existsSync(path.join(home, 'auth.json'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('loads ZAI auth from ZAI_API_KEY', async () => {
    const prev = process.env.ZAI_API_KEY;
    process.env.ZAI_API_KEY = 'zai-key';

    try {
      await createKeyAdapter('zai').loadCurrent('acct');

      expect(state.saved).toEqual({ provider: 'zai', name: 'acct', value: 'zai-key' });
      expect(state.account?.name).toBe('acct');
    } finally {
      if (prev === undefined) delete process.env.ZAI_API_KEY;
      else process.env.ZAI_API_KEY = prev;
    }
  });

  it('logs in ZAI with API key and tests the endpoint', async () => {
    const prev = process.env.ASX_ZAI_API_KEY;
    process.env.ASX_ZAI_API_KEY = 'zai-key';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

    try {
      await createKeyAdapter('zai').login?.('acct');

      expect(fetchSpy).toHaveBeenCalledWith('https://api.z.ai/api/coding/paas/v4/models', expect.any(Object));
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect((init.headers as any).Authorization).toBe('Bearer zai-key');
      expect(state.saved).toEqual({ provider: 'zai', name: 'acct', value: 'zai-key' });
      expect(state.active).toEqual({ provider: 'zai', name: 'acct' });
    } finally {
      fetchSpy.mockRestore();
      if (prev === undefined) delete process.env.ASX_ZAI_API_KEY;
      else process.env.ASX_ZAI_API_KEY = prev;
    }
  });

  it('rejects ZAI login when endpoint test fails', async () => {
    const prev = process.env.ASX_ZAI_API_KEY;
    process.env.ASX_ZAI_API_KEY = 'bad-key';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('bad key', { status: 401, statusText: 'Unauthorized' }));

    try {
      await expect(createKeyAdapter('zai').login?.('acct')).rejects.toThrow('ZAI endpoint test failed (401 Unauthorized: bad key)');
      expect(state.saved).toBeNull();
      expect(state.account).toBeNull();
    } finally {
      fetchSpy.mockRestore();
      if (prev === undefined) delete process.env.ASX_ZAI_API_KEY;
      else process.env.ASX_ZAI_API_KEY = prev;
    }
  });

  it('reads ZAI usage from the monitor quota endpoint', async () => {
    state.saved = { provider: 'zai', name: 'acct', value: 'zai-key' };
    const remainingPayload = {
      data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 25, nextResetTime: '2026-09-14T17:00:00Z' }] },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify(remainingPayload), { status: 200 }),
    );

    try {
      const mapped = zaiQuotaFromMonitorPayload(remainingPayload);
      expect(mapped).toEqual({ remainingPct: 25, usedPct: 75, resetsAt: '2026-09-14T17:00:00Z' });
      expect(mapZaiRemainingToUsed({ percentage: 25 })?.usedPct).toBe(75);
      expect(mapZaiRemainingToUsed({ percentage: 0 })?.usedPct).toBe(100);
      expect(mapZaiRemainingToUsed({ percentage: 100 })?.usedPct).toBe(0);

      const usage = await createKeyAdapter('zai').getUsage?.('acct');

      expect(fetchSpy).toHaveBeenCalledWith('https://api.z.ai/api/monitor/usage/quota/limit', expect.any(Object));
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect((init.headers as any).Authorization).toBe('zai-key');
      expect(usage).toContain('5h:');
      expect(usage).toContain('used 75.0%');
      expect(usage).not.toContain('used 25.0%');
      expect(usage).toMatch(/ left$/);

      const quotas = await createKeyAdapter('zai').getQuotas?.('acct');
      expect(quotas).toEqual([{
        label: '5h',
        used: 75,
        limit: 100,
        resetsAt: '2026-09-14T17:00:00Z',
      }]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('grok billing', () => {
  afterEach(() => {
    state.saved = null;
    state.account = null;
    state.active = null;
    vi.restoreAllMocks();
  });

  it('parses numbers from val wrappers and strings', () => {
    expect(grokNumVal({ val: 15000 })).toBe(15000);
    expect(grokNumVal({ val: '1000' })).toBe(1000);
    expect(grokNumVal('74.0')).toBe(74);
    expect(grokNumVal(null)).toBeNull();
  });

  it('parses weekly credits + monthly allowance bodies', () => {
    const snap = parseGrokBilling(
      { config: { monthlyLimit: { val: 15000 }, used: { val: 2931 }, billingPeriodStart: '2026-07-01T00:00:00+00:00', billingPeriodEnd: '2026-08-01T00:00:00+00:00' } },
      { config: {
        currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-07-07T10:46:52+00:00', end: '2026-07-14T10:46:52+00:00' },
        creditUsagePercent: 74,
        productUsage: [{ product: 'GrokBuild', usagePercent: 74 }, { product: 'GrokChat' }],
        isUnifiedBillingUser: true,
      } },
    );
    expect(snap.weeklyPct).toBe(74);
    expect(snap.weeklyEnd).toBe('2026-07-14T10:46:52+00:00');
    expect(snap.weeklyStart).toBe('2026-07-07T10:46:52+00:00');
    expect(snap.monthlyStart).toBe('2026-07-01T00:00:00+00:00');
    expect(snap.products).toEqual([{ name: 'GrokBuild', pct: 74 }]);
    expect(snap.monthlyLimitCents).toBe(15000);
    expect(snap.monthlyUsedCents).toBe(2931);
  });

  it('formats weekly first with bars and reset line', () => {
    const out = formatGrokBilling({
      weeklyPct: 74, weeklyEnd: '2026-07-14T10:46:52+00:00',
      products: [{ name: 'GrokBuild', pct: 74 }],
      monthlyUsedCents: 2931, monthlyLimitCents: 15000,
      monthlyEnd: '2026-08-01T00:00:00+00:00',
      prepaidCents: 0, onDemandUsedCents: 0, onDemandCapCents: 0,
      isUnified: true,
    }, Date.parse('2026-07-10T00:00:00Z'));
    const lines = out.split('\n');
    expect(lines[0]).toContain('7d:');
    expect(lines[0]).toContain('used 74.0%');
    expect(out).toContain('7d/build:');
    expect(out).toContain('monthly:');
    expect(out).toContain('($29.31/$150.00)');
    expect(out).toMatch(/\d+d \d+h \d+m left|\d+h \d+m left/);
    expect(out).not.toContain('billingPeriodEnd');
  });

  it('shades elapsed weekly time on the bar', () => {
    const out = formatGrokBilling({
      weeklyPct: 25,
      weeklyStart: '2026-07-07T00:00:00Z',
      weeklyEnd: '2026-07-14T00:00:00Z',
      products: [],
      monthlyUsedCents: null, monthlyLimitCents: null,
      monthlyEnd: undefined,
      prepaidCents: 0, onDemandUsedCents: 0, onDemandCapCents: 0,
      isUnified: true,
    }, Date.parse('2026-07-10T12:00:00Z')); // week midpoint
    const line = out.replace(/\u001b\[[0-9;]*m/g, '').split('\n').find((l) => l.startsWith('7d:'))!;
    expect(line).toContain('[█████▒▒▒▒▒░░░░░░░░░░]');
  });

  it('fetches subscription quota from both billing endpoints for JWT', async () => {
    const jwt = 'eyJhbGciOiJub25lIn0.eyJ0aWVyIjoic3VwZXJHcm9rIn0.sig';
    state.saved = { provider: 'grok', name: 'acct', value: JSON.stringify({ iss: { key: jwt } }) };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.includes('format=credits')) {
        return new Response(JSON.stringify({ config: {
          currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: new Date(Date.now() + 3*86400_000).toISOString() },
          creditUsagePercent: 25, productUsage: [], isUnifiedBillingUser: true,
        } }), { status: 200 });
      }
      if (u.endsWith('/v1/billing')) {
        return new Response(JSON.stringify({ config: {
          monthlyLimit: { val: 15000 }, used: { val: 1500 },
          billingPeriodEnd: new Date(Date.now() + 20*86400_000).toISOString(),
        } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    try {
      const usage = await createKeyAdapter('grok').getUsage?.('acct');
      const urls = fetchSpy.mock.calls.map(c => String(c[0]));
      expect(urls).toContain('https://cli-chat-proxy.grok.com/v1/billing');
      expect(urls).toContain('https://cli-chat-proxy.grok.com/v1/billing?format=credits');
      const headers = fetchSpy.mock.calls[0][1] as RequestInit;
      expect((headers.headers as any)['X-XAI-Token-Auth']).toBe('xai-grok-cli');
      expect((headers.headers as any)['x-grok-client-surface']).toBe('grok-build');
      expect(usage).toContain('7d:');
      expect(usage).toContain('used 25.0%');
      expect(usage).not.toContain('tier=');
      expect(usage).not.toContain('team=');
      expect(usage).toMatch(/\d+m left/);
      expect(usage).toContain('monthly:');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('surfaces login hint when the subscription session is rejected', async () => {
    state.saved = { provider: 'grok', name: 'acct', value: 'eyJleHAiOjF9.eyJleHAiOjF9.sig' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    try {
      await expect(createKeyAdapter('grok').getUsage?.('acct')).resolves.toMatch(/rejected.*grok login/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('shows API-key metadata without chat-completion probing', async () => {
    state.saved = { provider: 'grok', name: 'acct', value: 'xai-test-key' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.endsWith('/v1/api-key')) {
        return new Response(JSON.stringify({ name: 'my-key', team_id: 't1' }), { status: 200 });
      }
      if (u.endsWith('/v1/models')) {
        return new Response('{}', { status: 200, headers: { 'x-ratelimit-remaining-requests': '99' } });
      }
      return new Response('{}', { status: 404 });
    });
    try {
      const usage = await createKeyAdapter('grok').getUsage?.('acct');
      const urls = fetchSpy.mock.calls.map(c => String(c[0]));
      expect(urls.some(u => u.includes('chat/completions'))).toBe(false);
      expect(usage).toContain('key=my-key');
      expect(usage).toContain('team=t1');
      expect(usage).toContain('req=99');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('exposes structured quotas with the real weekly window', async () => {
    const jwt = 'eyJhbGciOiJub25lIn0.eyJ0aWVyIjoic3VwZXJHcm9rIn0.sig';
    state.saved = { provider: 'grok', name: 'acct', value: JSON.stringify({ iss: { key: jwt } }) };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.includes('format=credits')) {
        return new Response(JSON.stringify({ config: {
          currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-07-07T00:00:00Z', end: '2026-07-14T00:00:00Z' },
          creditUsagePercent: 25, productUsage: [], isUnifiedBillingUser: true,
        } }), { status: 200 });
      }
      return new Response(JSON.stringify({ config: {
        monthlyLimit: { val: 15000 }, used: { val: 1500 },
        billingPeriodStart: '2026-07-01T00:00:00Z',
        billingPeriodEnd: new Date(Date.now() + 20*86400_000).toISOString(),
      } }), { status: 200 });
    });
    try {
      const quotas = await createKeyAdapter('grok').getQuotas?.('acct');
      expect(quotas).toEqual([
        { label: '7d', used: 25, limit: 100, resetsAt: '2026-07-14T00:00:00Z', windowStart: '2026-07-07T00:00:00Z' },
        { label: 'monthly', used: 10, limit: 100, resetsAt: expect.stringMatching(/^2026-10-04T/), windowStart: '2026-07-01T00:00:00Z' },
      ]);
      // API keys have no window quota → []. ZAI maps remaining% → used via getQuotas.
      state.saved = { provider: 'grok', name: 'acct', value: 'xai-test-key' };
      await expect(createKeyAdapter('grok').getQuotas?.('acct')).resolves.toEqual([]);
      expect(createKeyAdapter('zai').getQuotas).toEqual(expect.any(Function));
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
