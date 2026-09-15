import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  vaultRead: null as string | null,
  vaultUser: 'personal.cursor' as string | null,
  vaultWritten: [] as Array<{ user: string; provider: string; content: string }>,
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn(),
  setActive: vi.fn(),
  getAccountByName: vi.fn((_name: string) => (
    state.vaultUser
      ? { provider: 'cursor', name: _name, profileType: 'vault', vaultUser: state.vaultUser }
      : null
  )),
}));

vi.mock('../docker/credentials.js', () => ({
  readVaultCredential: vi.fn(async () => state.vaultRead),
  writeVaultCredential: vi.fn(async (user: string, provider: string, content: string) => {
    state.vaultWritten.push({ user, provider, content });
  }),
}));

import {
  cursorAdapter,
  cursorSessionFromToken,
  cursorTokenFromCred,
  formatCursorUsageSummary,
  parseCursorUsageSummary,
} from './cursor.js';

function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

function resetState() {
  state.vaultRead = null;
  state.vaultUser = 'personal.cursor';
  state.vaultWritten = [];
}

describe('cursor credentials (vault-only)', () => {
  afterEach(() => {
    resetState();
  });

  it('extracts accessToken from JSON or raw blobs', () => {
    expect(cursorTokenFromCred(JSON.stringify({ accessToken: 'tok' }))).toBe('tok');
    expect(cursorTokenFromCred(JSON.stringify({ note: 'cursor-account-marker', name: 'x' }))).toBe('');
    expect(cursorTokenFromCred('raw-jwt')).toBe('raw-jwt');
  });

  it('uses cursor-agent login as the CLI login command', () => {
    expect(cursorAdapter.getLoginCommand?.()).toEqual(['cursor-agent', 'login']);
  });

  it('exposes no host snapshot APIs', () => {
    expect(cursorAdapter.loadCurrent).toBeUndefined();
    expect(cursorAdapter.loadLongLivedToken).toBeUndefined();
    expect(cursorAdapter.getCurrentCredential).toBeUndefined();
    expect(cursorAdapter.getCurrentEmail).toBeUndefined();
    expect(cursorAdapter.clearCurrent).toBeUndefined();
  });
});

describe('cursor usage', () => {
  afterEach(() => {
    resetState();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('builds WorkosCursorSessionToken cookie from JWT sub', () => {
    const jwt = fakeJwt({ sub: 'auth0|user_01ABC', exp: 9_999_999_999 });
    const s = cursorSessionFromToken(jwt);
    expect(s?.cookie).toBe(`WorkosCursorSessionToken=user_01ABC%3A%3A${jwt}`);
    expect(s?.exp).toBe(9_999_999_999);
  });

  it('returns null for non-JWT tokens', () => {
    expect(cursorSessionFromToken('opaque-token')).toBeNull();
    expect(cursorSessionFromToken('')).toBeNull();
  });

  it('parses usage-summary percentages and billing cycle', () => {
    const snap = parseCursorUsageSummary({
      billingCycleStart: '2026-06-23T17:36:23.480Z',
      billingCycleEnd: '2026-07-23T17:36:23.480Z',
      membershipType: 'pro',
      isUnlimited: false,
      individualUsage: {
        plan: { autoPercentUsed: 20, apiPercentUsed: 44, totalPercentUsed: 94 },
        onDemand: { enabled: true, used: 1840 },
      },
    });
    expect(snap).toMatchObject({
      planType: 'pro',
      totalPct: 94,
      autoPct: 20,
      apiPct: 44,
      onDemandDollars: 18.4,
      billingCycleEnd: '2026-07-23T17:36:23.480Z',
      billingCycleStart: '2026-06-23T17:36:23.480Z',
    });
  });

  it('falls back to display messages when plan is missing (team accounts)', () => {
    const snap = parseCursorUsageSummary({
      membershipType: 'enterprise',
      individualUsage: {
        autoModelSelectedDisplayMessage: "You've used 12% of your included Auto requests.",
        namedModelSelectedDisplayMessage: "You've used 34% of your included premium requests.",
      },
    });
    expect(snap.autoPct).toBe(12);
    expect(snap.apiPct).toBe(34);
    expect(snap.totalPct).toBeNull();
  });

  it('formats snapshot with bars and reset line for quota parsing', () => {
    const out = formatCursorUsageSummary({
      planType: 'pro',
      isUnlimited: false,
      totalPct: 94,
      autoPct: 100,
      apiPct: 44,
      onDemandDollars: null,
      billingCycleEnd: '2026-07-23T17:36:23.480Z',
    });
    expect(out).toContain('plan=pro');
    expect(out).toContain('used 94.0%');
    expect(out).not.toMatch(/resets \d{4}/);
    expect(out).not.toContain('billingPeriodEnd');
  });

  it('shades elapsed cycle time on the bar', () => {
    const out = formatCursorUsageSummary({
      planType: 'pro',
      isUnlimited: false,
      totalPct: 20,
      autoPct: null,
      apiPct: null,
      onDemandDollars: null,
      billingCycleStart: '2026-06-23T00:00:00.000Z',
      billingCycleEnd: '2026-07-23T00:00:00.000Z',
    }, Date.parse('2026-07-08T00:00:00.000Z')); // cycle midpoint
    const line = out.replace(/\u001b\[[0-9;]*m/g, '').split('\n').find((l) => l.startsWith('total:'))!;
    expect(line).toContain('[████▒▒▒▒▒▒░░░░░░░░░░]');
  });

  it('fetches live usage-summary with session cookie', async () => {
    const jwt = fakeJwt({ sub: 'github|u1', exp: 9_999_999_999 });
    state.vaultRead = JSON.stringify({ accessToken: jwt });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      billingCycleEnd: '2026-07-23T00:00:00Z',
      membershipType: 'pro',
      individualUsage: { plan: { totalPercentUsed: 50, autoPercentUsed: 10, apiPercentUsed: 5 } },
    }), { status: 200 }));

    try {
      const usage = await cursorAdapter.getUsage!('personal.cursor');
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://cursor.com/api/usage-summary',
        expect.objectContaining({ headers: expect.objectContaining({ Cookie: expect.stringContaining('WorkosCursorSessionToken=u1%3A%3A') }) }),
      );
      expect(usage).toContain('plan=pro');
      expect(usage).toContain('used 50.0%');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reports no stored credential when the vault is empty', async () => {
    state.vaultRead = null;
    await expect(cursorAdapter.getUsage!('personal.cursor')).resolves.toBe('No stored credential for this account.');
  });

  it('surfaces login hint on 401 and on expired JWT', async () => {
    const jwt = fakeJwt({ sub: 'github|u1', exp: 9_999_999_999 });
    state.vaultRead = JSON.stringify({ accessToken: jwt });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    try {
      await expect(cursorAdapter.getUsage!('a')).resolves.toMatch(/cursor-agent login/);
    } finally {
      fetchSpy.mockRestore();
    }

    const expired = fakeJwt({ sub: 'github|u1', exp: 1 });
    state.vaultRead = JSON.stringify({ accessToken: expired });
    await expect(cursorAdapter.getUsage!('a')).resolves.toMatch(/expired.*cursor-agent login/);
  });

  it('exposes structured quotas with the real window start', async () => {
    const jwt = fakeJwt({ sub: 'github|u1', exp: 9_999_999_999 });
    state.vaultRead = JSON.stringify({ accessToken: jwt });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      billingCycleStart: '2026-06-23T00:00:00Z',
      billingCycleEnd: '2026-07-23T00:00:00Z',
      membershipType: 'pro',
      individualUsage: { plan: { totalPercentUsed: 50, autoPercentUsed: 10, apiPercentUsed: 5 } },
    }), { status: 200 }));
    try {
      await expect(cursorAdapter.getQuotas!('personal.cursor')).resolves.toEqual([
        { label: 'total', used: 50, limit: 100, resetsAt: '2026-07-23T00:00:00Z', windowStart: '2026-06-23T00:00:00Z' },
        { label: 'auto', used: 10, limit: 100, resetsAt: '2026-07-23T00:00:00Z', windowStart: '2026-06-23T00:00:00Z' },
        { label: 'api', used: 5, limit: 100, resetsAt: '2026-07-23T00:00:00Z', windowStart: '2026-06-23T00:00:00Z' },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns empty quotas when the session is rejected', async () => {
    const jwt = fakeJwt({ sub: 'github|u1', exp: 9_999_999_999 });
    state.vaultRead = JSON.stringify({ accessToken: jwt });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 403 }));
    try {
      await expect(cursorAdapter.getQuotas!('a')).resolves.toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
    state.vaultRead = null;
    await expect(cursorAdapter.getQuotas!('a')).resolves.toEqual([]);
  });
});

describe('cursor refresh', () => {
  afterEach(() => {
    resetState();
    vi.restoreAllMocks();
  });

  it('detects expiry from the stored JWT exp', async () => {
    state.vaultRead = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 9_999_999_999 }) });
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(false);
    state.vaultRead = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 1 }) });
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(true);
    state.vaultRead = JSON.stringify({ accessToken: 'opaque-token' });
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(false);
    state.vaultRead = null;
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(false);
  });

  it('refreshes via API key exchange and writes back to the vault', async () => {
    state.vaultRead = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 1 }), email: 'me@x.co', apiKey: 'ck-test' });
    const fresh = fakeJwt({ sub: 'a|u1', exp: 9_999_999_999 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ accessToken: fresh, refreshToken: 'r-new' }), { status: 200 }),
    );
    try {
      const r = await cursorAdapter.refresh!('a');
      expect(r.ok).toBe(true);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api2.cursor.sh/auth/exchange_user_api_key');
      expect((init.headers as any).Authorization).toBe('Bearer ck-test');
      expect(state.vaultWritten).toHaveLength(1);
      expect(state.vaultWritten[0].user).toBe('personal.cursor');
      expect(JSON.parse(state.vaultWritten[0].content)).toMatchObject({ accessToken: fresh, refreshToken: 'r-new', email: 'me@x.co', apiKey: 'ck-test' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('asks for re-login when nothing can refresh', async () => {
    state.vaultRead = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 1 }) });
    const r = await cursorAdapter.refresh!('a');
    expect(r.ok).toBe(false);
    expect(r.needsRelogin).toBe(true);
    expect(r.message).toMatch(/cursor-agent login/);
    expect(state.vaultWritten).toHaveLength(0);
  });
});
