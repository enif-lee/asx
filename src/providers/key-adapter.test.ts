import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  account: null as any,
  active: null as null | { provider: string; name: string },
  vaultRead: null as string | null,
  vaultUser: 'vault-user' as string | null,
  vaultWritten: [] as Array<{ user: string; provider: string; content: string }>,
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((account: any) => {
    state.account = account;
  }),
  setActive: vi.fn((provider: string, name: string) => {
    state.active = { provider, name };
  }),
  getAccountByName: vi.fn((_name: string) => (
    state.vaultUser
      ? { provider: 'grok', name: _name, profileType: 'vault', vaultUser: state.vaultUser }
      : null
  )),
}));

vi.mock('../docker/credentials.js', () => ({
  readVaultCredential: vi.fn(async () => state.vaultRead),
  writeVaultCredential: vi.fn(async (user: string, provider: string, content: string) => {
    state.vaultWritten.push({ user, provider, content });
  }),
}));

import { createKeyAdapter, formatGrokBilling, grokNumVal, parseGrokBilling, zaiErrorResetAt, zaiQuotasFromMonitorPayload } from './key-adapter.js';

function resetState() {
  state.account = null;
  state.active = null;
  state.vaultRead = null;
  state.vaultUser = 'vault-user';
  state.vaultWritten = [];
}

describe('grok adapter (vault-only)', () => {
  afterEach(() => {
    resetState();
  });

  it('supports native Grok login command', () => {
    expect(createKeyAdapter('grok').getLoginCommand?.()).toEqual(['grok', 'login']);
  });

  it('exposes no host snapshot APIs', () => {
    const grok = createKeyAdapter('grok');
    expect(grok.loadCurrent).toBeUndefined();
    expect(grok.getCurrentCredential).toBeUndefined();
    expect(grok.clearCurrent).toBeUndefined();
    const zai = createKeyAdapter('zai');
    expect(zai.loadCurrent).toBeUndefined();
    expect(zai.getCurrentCredential).toBeUndefined();
  });

  it('reads Grok usage from the vault container credential', async () => {
    state.vaultRead = JSON.stringify({ issuer: { key: 'jwt-token' } });
    // Bare non-JWT key: metadata path only, no host env needed.
    const usage = await createKeyAdapter('grok').getUsage?.('acct');
    expect(typeof usage).toBe('string');
  });

  it('logs in ZAI with API key and tests the endpoint', async () => {
    const prev = process.env.ASX_ZAI_API_KEY;
    process.env.ASX_ZAI_API_KEY = 'zai-key';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

    try {
      await createKeyAdapter('zai').login?.('acct', undefined, 'vault-user');

      expect(fetchSpy).toHaveBeenCalledWith('https://api.z.ai/api/coding/paas/v4/models', expect.any(Object));
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect((init.headers as any).Authorization).toBe('Bearer zai-key');
      expect(state.vaultWritten).toEqual([{ user: 'vault-user', provider: 'zai', content: 'zai-key' }]);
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
      await expect(createKeyAdapter('zai').login?.('acct', undefined, 'vault-user')).rejects.toThrow('ZAI endpoint test failed (401 Unauthorized: bad key)');
      expect(state.vaultWritten).toEqual([]);
      expect(state.account).toBeNull();
    } finally {
      fetchSpy.mockRestore();
      if (prev === undefined) delete process.env.ASX_ZAI_API_KEY;
      else process.env.ASX_ZAI_API_KEY = prev;
    }
  });

  it('rejects ZAI login without a vault user', async () => {
    const prev = process.env.ASX_ZAI_API_KEY;
    process.env.ASX_ZAI_API_KEY = 'zai-key';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    try {
      await expect(createKeyAdapter('zai').login?.('acct')).rejects.toThrow(/vault user/);
    } finally {
      fetchSpy.mockRestore();
      if (prev === undefined) delete process.env.ASX_ZAI_API_KEY;
      else process.env.ASX_ZAI_API_KEY = prev;
    }
  });

  it('reads ZAI usage from the monitor quota endpoint', async () => {
    state.vaultRead = 'zai-key';
    // Shape captured from the live endpoint (level:max account, 2026-09):
    // epoch-ms nextResetTime, CREDIT_LIMIT/TOKENS_LIMIT/TIME_LIMIT rows.
    const livePayload = {
      code: 200,
      success: true,
      data: {
        level: 'max',
        limits: [
          { type: 'TIME_LIMIT', unit: 5, number: 1, usage: 4000, currentValue: 10, remaining: 3990, percentage: 1, nextResetTime: 1790072506971 },
          { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 1, nextResetTime: 1789457530460 },
          { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 10000, currentValue: 4562, remaining: 5437, percentage: 45, nextResetTime: 1787607163997 },
        ],
      },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify(livePayload), { status: 200 }),
    );
    // The captured resets are fixed instants; keep "now" before the earliest one.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-08-20T00:00:00Z'));

    try {
      const windows = zaiQuotasFromMonitorPayload(livePayload);
      expect(windows).toEqual([
        { label: '5h', usedPct: 1, remainingPct: 99, resetsAt: new Date(1789457530460).toISOString(), windowSecs: 5 * 3600 },
        { label: '7d', usedPct: 45.62, remainingPct: 54.38, resetsAt: new Date(1787607163997).toISOString(), windowSecs: 7 * 86400 },
        { label: 'web/mo', usedPct: 0.25, remainingPct: 99.75, resetsAt: new Date(1790072506971).toISOString(), windowSecs: 30 * 86400 },
      ]);

      // percentage is percent used — never inverted, never fraction-scaled.
      expect(zaiQuotasFromMonitorPayload({ data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 82, usage: 2000, currentValue: 1653, remaining: 346 }] } })[0].usedPct).toBeCloseTo(82.65);
      expect(zaiQuotasFromMonitorPayload({ data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 82 }] } })[0].usedPct).toBe(82);
      expect(zaiQuotasFromMonitorPayload({ data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 1 }] } })[0].usedPct).toBe(1);
      expect(zaiQuotasFromMonitorPayload({ data: { limits: [] } })).toEqual([]);

      const usage = await createKeyAdapter('zai').getUsage?.('acct');

      expect(fetchSpy).toHaveBeenCalledWith('https://api.z.ai/api/monitor/usage/quota/limit', expect.any(Object));
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect((init.headers as any).Authorization).toBe('zai-key');
      expect(usage).toContain('plan: max');
      expect(usage).toContain('5h:');
      expect(usage).toContain('used 1.0%');
      expect(usage).toContain('7d:');
      expect(usage).toContain('used 45.6%');
      expect(usage).toContain('web/mo:');
      expect(usage).toMatch(/ left$/);

      const quotas = await createKeyAdapter('zai').getQuotas?.('acct');
      expect(quotas).toEqual([
        { label: '5h', used: 1, limit: 100, resetsAt: new Date(1789457530460).toISOString(), windowStart: new Date(1789457530460 - 5 * 3600 * 1000).toISOString() },
        { label: '7d', used: 45.62, limit: 100, resetsAt: new Date(1787607163997).toISOString(), windowStart: new Date(1787607163997 - 7 * 86400 * 1000).toISOString() },
        { label: 'web/mo', used: 0.25, limit: 100, resetsAt: new Date(1790072506971).toISOString(), windowStart: new Date(1790072506971 - 30 * 86400 * 1000).toISOString() },
      ]);
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
    }
  });

  it('extracts the reset timestamp from ZAI quota-exhausted errors', () => {
    expect(zaiErrorResetAt('{"error":{"code":"1316","message":"5-hour usage limit reached, resets at 2026-09-16T05:32:10Z"}}'))
      .toBe('2026-09-16T05:32:10.000Z');
    expect(zaiErrorResetAt('{"error":{"code":"1317","message":"weekly limit reached, next_flush_time 1789457530460"}}'))
      .toBe(new Date(1789457530460).toISOString());
    expect(zaiErrorResetAt('{"error":{"code":"1305","message":"temporarily overloaded"}}')).toBeUndefined();
    expect(zaiErrorResetAt('')).toBeUndefined();
  });

  it('reports no quota data when the vault is empty', async () => {
    state.vaultRead = null;
    await expect(createKeyAdapter('zai').getUsage?.('acct')).resolves.toBe('API key (no live quota data)');
    await expect(createKeyAdapter('zai').getQuotas?.('acct')).resolves.toEqual([]);
  });
});

describe('grok billing', () => {
  afterEach(() => {
    resetState();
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

  it('treats a weekly period without creditUsagePercent as 0% (proto3 omits zero)', () => {
    const snap = parseGrokBilling(
      { config: { monthlyLimit: { val: 0 }, used: { val: 0 }, billingPeriodStart: '2026-09-01T00:00:00+00:00', billingPeriodEnd: '2026-10-01T00:00:00+00:00' } },
      { config: {
        currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-09-25T06:55:53.324756+00:00', end: '2026-10-02T06:55:53.324756+00:00' },
        onDemandCap: { val: 0 }, onDemandUsed: { val: 0 }, isUnifiedBillingUser: true, prepaidBalance: { val: 0 },
      } },
    );
    expect(snap.weeklyPct).toBe(0);
    expect(formatGrokBilling(snap, Date.parse('2026-09-27T09:00:00Z'))).toContain('used 0.0%');
    expect(parseGrokBilling({ config: {} }, { config: {} }).weeklyPct).toBeNull();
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
    expect(out).not.toContain('7d/build:');
    expect(out).toContain('monthly:');
    expect(out).toContain('($29.31/$150.00)');
    expect(out).toMatch(/\d+d \d+h left|\d+h \d+m left/);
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
    state.vaultRead = JSON.stringify({ iss: { key: jwt } });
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
      expect(usage).toMatch(/\d+d \d+h left/);
      expect(usage).toContain('monthly:');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('surfaces login hint when the subscription session is rejected', async () => {
    state.vaultRead = 'eyJleHAiOjF9.eyJleHAiOjF9.sig';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    try {
      await expect(createKeyAdapter('grok').getUsage?.('acct')).resolves.toMatch(/rejected.*asx login grok/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('shows API-key metadata without chat-completion probing', async () => {
    state.vaultRead = 'xai-test-key';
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
    state.vaultRead = JSON.stringify({ iss: { key: jwt } });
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
        { label: 'monthly', used: 10, limit: 100, resetsAt: expect.stringMatching(new RegExp(`^${new Date(Date.now() + 20 * 86400_000).toISOString().slice(0, 10)}T`)), windowStart: '2026-07-01T00:00:00Z' },
      ]);
      // API keys have no window quota → []. ZAI maps remaining% → used via getQuotas.
      state.vaultRead = 'xai-test-key';
      await expect(createKeyAdapter('grok').getQuotas?.('acct')).resolves.toEqual([]);
      expect(createKeyAdapter('zai').getQuotas).toEqual(expect.any(Function));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('refreshes a grok OIDC credential into the vault only', async () => {
    const entry = {
      key: 'old-jwt',
      refresh_token: 'refresh-1',
      oidc_issuer: 'https://auth.x.ai',
      oidc_client_id: 'client-1',
      expires_at: new Date(Date.now() - 1000).toISOString(),
    };
    state.vaultRead = JSON.stringify({ iss1: entry });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      access_token: 'new-jwt',
      refresh_token: 'refresh-2',
      expires_in: 21600,
    }), { status: 200 }));
    try {
      const r = await createKeyAdapter('grok').refresh!('acct');
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/vault synced/);
      expect(state.vaultWritten).toHaveLength(1);
      expect(state.vaultWritten[0].user).toBe('vault-user');
      const stored = JSON.parse(state.vaultWritten[0].content);
      expect(stored.iss1.key).toBe('new-jwt');
      expect(stored.iss1.refresh_token).toBe('refresh-2');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
