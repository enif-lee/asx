import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ saved: null as string | null, accounts: [] as Array<{ name: string; email?: string }> }));

vi.mock('../storage/secure-store.js', () => ({
  getSecret: vi.fn(async () => state.saved),
  setSecret: vi.fn(async (_p: string, _n: string, value: string) => { state.saved = value; }),
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((a: { name: string; email?: string }) => { state.accounts.push(a); }),
  setActive: vi.fn(),
}));

import {
  cursorAdapter,
  cursorSessionFromToken,
  cursorTokenFromCred,
  formatCursorUsageSummary,
  parseCursorAuthRows,
  parseCursorCliAuthFile,
  parseCursorUsageSummary,
  readCursorNativeAuth,
} from './cursor.js';

function writeVscdb(dir: string, rows: Record<string, string>): string {
  const dbPath = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
  const ins = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(rows)) ins.run(k, v);
  db.close();
  return dbPath;
}

describe('cursor credentials', () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    state.saved = null;
    state.accounts = [];
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
    delete process.env.ASX_CURSOR_VSCDB;
    delete process.env.ASX_CURSOR_AUTH_FILE;
  });

  it('extracts accessToken from JSON or raw blobs', () => {
    expect(cursorTokenFromCred(JSON.stringify({ accessToken: 'tok' }))).toBe('tok');
    expect(cursorTokenFromCred(JSON.stringify({ note: 'cursor-account-marker', name: 'x' }))).toBe('');
    expect(cursorTokenFromCred('raw-jwt')).toBe('raw-jwt');
  });

  it('parses desktop ItemTable rows', () => {
    expect(parseCursorAuthRows({ 'cursorAuth/accessToken': 'jwt', 'cursorAuth/cachedEmail': 'a@b.c' })).toEqual({
      accessToken: 'jwt',
      refreshToken: undefined,
      email: 'a@b.c',
    });
    expect(parseCursorAuthRows({})).toBeNull();
  });

  it('reads a real state.vscdb fixture', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cursor-'));
    tmpDirs.push(dir);
    const dbPath = writeVscdb(dir, {
      'cursorAuth/accessToken': 'eyJtest-access',
      'cursorAuth/refreshToken': 'eyJtest-refresh',
      'cursorAuth/cachedEmail': 'user@example.com',
    });
    expect(readCursorNativeAuth(dbPath)).toEqual({
      accessToken: 'eyJtest-access',
      refreshToken: 'eyJtest-refresh',
      email: 'user@example.com',
    });
  });

  it('loadCurrent stores cursor-agent CLI auth.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cursor-'));
    tmpDirs.push(dir);
    const authPath = path.join(dir, 'auth.json');
    fs.writeFileSync(authPath, JSON.stringify({ accessToken: 'eyJcli', refreshToken: 'r', email: 'me@cursor.local' }));
    process.env.ASX_CURSOR_AUTH_FILE = authPath;
    await cursorAdapter.loadCurrent('personal.cursor');
    expect(JSON.parse(state.saved!)).toMatchObject({ accessToken: 'eyJcli', email: 'me@cursor.local' });
    expect(cursorTokenFromCred(state.saved)).toBe('eyJcli');
    expect(state.accounts[0]).toMatchObject({ name: 'personal.cursor', email: 'me@cursor.local' });
  });

  it('loadCurrent fails loudly when cursor-agent is not logged in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cursor-'));
    tmpDirs.push(dir);
    process.env.ASX_CURSOR_AUTH_FILE = path.join(dir, 'missing.json');
    await expect(cursorAdapter.loadCurrent('personal.cursor')).rejects.toThrow(/asx login cursor/);
  });

  it('uses cursor-agent login as the CLI login command', () => {
    expect(cursorAdapter.getLoginCommand?.()).toEqual(['cursor-agent', 'login']);
    expect(parseCursorCliAuthFile(JSON.stringify({ accessToken: 't' }))).toEqual({
      accessToken: 't',
      refreshToken: undefined,
      email: undefined,
    });
  });
});

function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

describe('cursor usage', () => {
  afterEach(() => {
    state.saved = null;
    state.accounts = [];
    vi.restoreAllMocks();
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
    expect(out).toContain('resets 2026-07-2');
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
    state.saved = JSON.stringify({ accessToken: jwt });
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

  it('surfaces login hint on 401 and on expired JWT', async () => {
    const jwt = fakeJwt({ sub: 'github|u1', exp: 9_999_999_999 });
    state.saved = JSON.stringify({ accessToken: jwt });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    try {
      await expect(cursorAdapter.getUsage!('a')).resolves.toMatch(/cursor-agent login/);
    } finally {
      fetchSpy.mockRestore();
    }

    const expired = fakeJwt({ sub: 'github|u1', exp: 1 });
    state.saved = JSON.stringify({ accessToken: expired });
    await expect(cursorAdapter.getUsage!('a')).resolves.toMatch(/expired.*cursor-agent login/);
  });

  it('exposes structured quotas with the real window start', async () => {
    const jwt = fakeJwt({ sub: 'github|u1', exp: 9_999_999_999 });
    state.saved = JSON.stringify({ accessToken: jwt });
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
    state.saved = JSON.stringify({ accessToken: jwt });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 403 }));
    try {
      await expect(cursorAdapter.getQuotas!('a')).resolves.toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
    state.saved = null;
    await expect(cursorAdapter.getQuotas!('a')).resolves.toEqual([]);
  });
});

describe('cursor refresh', () => {
  const tmpDirs: string[] = [];
  const prevAuthFile = process.env.ASX_CURSOR_AUTH_FILE;
  const prevApiKey = process.env.CURSOR_API_KEY;
  const prevEndpoint = process.env.CURSOR_API_ENDPOINT;
  beforeEach(() => {
    delete process.env.ASX_CURSOR_AUTH_FILE;
    delete process.env.CURSOR_API_KEY;
    delete process.env.CURSOR_API_ENDPOINT;
  });
  afterEach(() => {
    state.saved = null;
    state.accounts = [];
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
    if (prevAuthFile === undefined) delete process.env.ASX_CURSOR_AUTH_FILE;
    else process.env.ASX_CURSOR_AUTH_FILE = prevAuthFile;
    if (prevApiKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = prevApiKey;
    if (prevEndpoint === undefined) delete process.env.CURSOR_API_ENDPOINT;
    else process.env.CURSOR_API_ENDPOINT = prevEndpoint;
    vi.restoreAllMocks();
  });

  function deadCliAuth(): void {
    // Point the live-CLI path at a guaranteed-missing file for hermetic tests.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cursor-'));
    tmpDirs.push(dir);
    process.env.ASX_CURSOR_AUTH_FILE = path.join(dir, 'missing.json');
  }

  it('detects expiry from the stored JWT exp', async () => {
    state.saved = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 9_999_999_999 }) });
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(false);
    state.saved = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 1 }) });
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(true);
    state.saved = JSON.stringify({ accessToken: 'opaque-token' });
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(false);
    state.saved = null;
    await expect(cursorAdapter.isExpired!('a')).resolves.toBe(false);
  });

  it('refreshes via API key exchange when a key is stored', async () => {
    deadCliAuth();
    state.saved = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 1 }), email: 'me@x.co', apiKey: 'ck-test' });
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
      expect(JSON.parse(state.saved!)).toMatchObject({ accessToken: fresh, refreshToken: 'r-new', email: 'me@x.co', apiKey: 'ck-test' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('adopts the live CLI session for the same fresher user', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cursor-'));
    tmpDirs.push(dir);
    const liveJwt = fakeJwt({ sub: 'github|u1', exp: 9_999_999_999 });
    const authPath = path.join(dir, 'auth.json');
    fs.writeFileSync(authPath, JSON.stringify({ accessToken: liveJwt, email: 'live@x.co' }));
    process.env.ASX_CURSOR_AUTH_FILE = authPath;
    state.saved = JSON.stringify({ accessToken: fakeJwt({ sub: 'github|u1', exp: 1 }) });

    const r = await cursorAdapter.refresh!('a');
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/adopted live/);
    expect(JSON.parse(state.saved!)).toMatchObject({ accessToken: liveJwt, email: 'live@x.co' });
  });

  it('refuses live adoption across users or older tokens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cursor-'));
    tmpDirs.push(dir);
    const authPath = path.join(dir, 'auth.json');
    process.env.ASX_CURSOR_AUTH_FILE = authPath;

    // Different user.
    fs.writeFileSync(authPath, JSON.stringify({ accessToken: fakeJwt({ sub: 'github|other', exp: 9_999_999_999 }) }));
    state.saved = JSON.stringify({ accessToken: fakeJwt({ sub: 'github|u1', exp: 1 }) });
    let r = await cursorAdapter.refresh!('a');
    expect(r.ok).toBe(false);
    expect(r.needsRelogin).toBe(true);

    // Same user but live is older.
    fs.writeFileSync(authPath, JSON.stringify({ accessToken: fakeJwt({ sub: 'github|u1', exp: 100 }) }));
    state.saved = JSON.stringify({ accessToken: fakeJwt({ sub: 'github|u1', exp: 200 }) });
    r = await cursorAdapter.refresh!('a');
    expect(r.ok).toBe(false);
    expect(r.needsRelogin).toBe(true);
  });

  it('asks for re-login when nothing can refresh', async () => {
    deadCliAuth();
    state.saved = JSON.stringify({ accessToken: fakeJwt({ sub: 'a|u1', exp: 1 }) });
    const r = await cursorAdapter.refresh!('a');
    expect(r.ok).toBe(false);
    expect(r.needsRelogin).toBe(true);
    expect(r.message).toMatch(/cursor-agent login/);
  });
});
