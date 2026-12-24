import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerProfilePid } from '../platform/process.js';
import { upsertAccount } from '../store/accounts.js';
import { getProfileDir } from '../store/paths.js';
import { agyProvider, isAgyLiveMatchingTarget, parseAgyQuotaSummary, parseAgyToken, readAgySnapshot, switchAgyAccount, writeAgySnapshot } from './agy.js';
import { claudeProvider, parseClaudeResetCoupons, parseClaudeUsageWindows } from './claude.js';
import { codexProvider, parseCodexResetCoupons, parseCodexUsageWindows, readCodexAuth } from './codex.js';
import { formatResetExpiry } from '../usage-pace.js';
import { renderUsageTableLines } from '../ui/usage-live.js';
import { addEnvKeyAccount, parseZaiQuotaWindows, zaiProvider } from './env-provider.js';
import { getProviderAdapter, listProviderIds } from './index.js';
import { grokProvider, parseGrokUsageWindows } from './other-native.js';
import { extractOAuthErrorCode, isTerminalRefreshError } from './types.js';

let tmpHome: string;
const origAsxHome = process.env.ASX_HOME;
const originalHome = process.env.HOME;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-v2-prov-'));
  process.env.ASX_HOME = tmpHome;
  process.env.HOME = tmpHome;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (origAsxHome === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = origAsxHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('Phase 2 providers', () => {
  it('registers all 7 required providers', () => {
    const ids = listProviderIds();
    for (const expected of ['claude', 'codex', 'agy', 'grok', 'devin', 'pi', 'zai']) {
      expect(ids).toContain(expected);
      expect(getProviderAdapter(expected)).toBeDefined();
    }
  });

  it('parses grok usage --json into a monthly window', () => {
    const w = parseGrokUsageWindows({
      status: 'ok',
      plan: 'Ultra',
      period: 'monthly',
      usedPercent: 3.4,
      resetsAt: '2026-12-13T07:07:25Z',
    });
    expect(w).toEqual([
      { windowLabel: 'monthly', usedPct: 3.4, resetsAt: '2026-12-13T07:07:25Z', windowStart: '2026-11-13T07:07:25.000Z' },
    ]);
    expect(parseGrokUsageWindows({ status: 'error' })).toEqual([]);
    const endOfMonth = parseGrokUsageWindows({ status: 'ok', period: 'monthly', usedPercent: 1, resetsAt: '2026-03-31T00:00:00Z' });
    expect(endOfMonth[0]!.windowStart).toBe('2026-02-28T00:00:00.000Z');
  });

  it('parses Claude, Codex, and Z.AI usage payloads', () => {
    const claudeW = parseClaudeUsageWindows({
      five_hour: { utilization: 42.5, resets_at: '2026-12-11T19:00:00Z' },
      seven_day: { utilization: 18, utilization_precise: 18.4, resets_at: '2026-12-17T00:00:00Z' },
      limits: [
        { kind: 'weekly_scoped', percent: 38, percent_precise: 37.9, resets_at: '2026-12-17T00:00:00Z', scope: { model: { display_name: 'Fable' } } },
      ],
    });
    expect(claudeW).toHaveLength(3);
    expect(claudeW[0]!.windowLabel).toBe('5h');
    expect(claudeW[0]!.usedPct).toBe(42.5);
    expect(claudeW[1]!.usedPct).toBe(18.4);
    expect(claudeW[2]!.windowLabel).toBe('Fable');
    expect(claudeW[2]!.usedPct).toBe(37.9);

    const codexW = parseCodexUsageWindows({
      rate_limit: {
        primary_window: { used_percent: 60, limit_window_seconds: 18000, reset_at: 1800000000 },
        secondary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: 1800500000 },
      },
    });
    expect(codexW).toHaveLength(2);
    expect(codexW[0]!.windowLabel).toBe('5h');
    expect(codexW[1]!.windowLabel).toBe('7d');
    // Credits: shown only when there is a balance
    expect(parseCodexUsageWindows({ credits: { balance: '0' } })).toHaveLength(0);
    expect(parseCodexUsageWindows({ credits: { has_credits: false } })).toHaveLength(0);
    expect(parseCodexUsageWindows({ credits: { balance: '12.5' } })[0]!.windowLabel).toBe('credits $12.50');

    const zaiW = parseZaiQuotaWindows({
      data: {
        limits: [
          { type: 'TOKENS_LIMIT', unit: 3, currentValue: 1640, usage: 2000, nextResetTime: 1800000000000 },
          { type: 'TIME_LIMIT', percentage: 12, nextResetTime: 1802000000000 },
        ],
      },
    });
    expect(zaiW).toHaveLength(2);
    expect(zaiW[0]!.windowLabel).toBe('5h');
    expect(zaiW[0]!.usedPct).toBeCloseTo(82, 1);
    expect(zaiW[1]!.windowLabel).toBe('web/mo');

    const agySummary = parseAgyQuotaSummary({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: '2026-12-21T00:00:00Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.7, resetTime: '2026-12-14T12:00:00Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0.9 },
          ],
        },
      ],
      bankedResets: [
        { resetId: 'r1', displayLabel: 'Weekly reset', remainingCount: 2, expireTime: '2026-12-30T00:00:00Z' },
      ],
    });
    expect(agySummary.windows.map((w) => w.windowLabel)).toEqual([
      'gemini (5h)',
      'gemini (7d)',
      'claude (5h)',
      'claude (7d)',
    ]);
    expect(agySummary.windows[1]!.usedPct).toBe(15);
    expect(agySummary.windows[1]!.windowStart).toBe('2026-12-14T00:00:00.000Z');
    expect(agySummary.resets).toEqual([
      { label: 'Weekly reset', remaining: 2, expiresAt: '2026-12-30T00:00:00Z' },
    ]);

    expect(
      parseCodexResetCoupons({
        available_count: 1,
        credits: [
          { status: 'available', title: 'Full reset', expires_at: '2026-12-26T06:05:10Z', redeemed_at: null },
          { status: 'redeemed', title: 'Full reset', expires_at: '2026-12-01T00:00:00Z', redeemed_at: '2026-11-20T00:00:00Z' },
        ],
      }),
    ).toEqual([{ label: 'Full reset', remaining: 1, expiresAt: '2026-12-26T06:05:10Z' }]);
    expect(parseCodexResetCoupons({ available_count: 0, credits: [] })).toEqual([]);
    expect(parseCodexResetCoupons(null, { rate_limit_reset_credits: { available_count: 2 } })).toEqual([
      { label: 'Full reset', remaining: 2, expiresAt: null },
    ]);

    expect(
      parseClaudeResetCoupons({
        cedar_ember: {
          eligible: true,
          ineligible_reason: null,
          grants: [
            { id: 'g1', clears: ['seven_day_overage_included'], resets_left: 1, ends_at: '2027-03-09T07:59:00+00:00' },
            { id: 'g2', clears: ['seven_day_overage_included'], resets_left: 1, ends_at: '2027-03-09T07:59:00Z' },
            { id: 'g3', clears: ['five_hour'], resets_left: 0, ends_at: '2027-01-01T00:00:00Z' },
            { id: 'g4', clears: ['seven_day'], resets_left: 1, paused: true, ends_at: 'not-a-date' },
          ],
        },
      }),
    ).toEqual([
      { label: 'Fable reset', remaining: 2, expiresAt: '2027-03-09T07:59:00.000Z' },
      { label: 'Weekly reset (paused)', remaining: 1, expiresAt: null },
    ]);
    expect(parseClaudeResetCoupons({ cedar_ember: { eligible: false, ineligible_reason: 'surface', grants: [] } })).toBeNull();
    expect(parseClaudeResetCoupons({ cedar_ember: { eligible: false, ineligible_reason: 'plan', grants: [] } })).toBeNull();
    expect(parseClaudeResetCoupons({ cedar_ember: {} })).toBeNull();
    expect(parseClaudeResetCoupons({ cedar_ember: { eligible: true, ineligible_reason: null, grants: [] } })).toEqual([]);
  });

  it('skips Claude OAuth refresh when profile has a running CLI PID', async () => {
    const profileDir = getProfileDir('claude', 'active-work');
    fs.mkdirSync(profileDir, { recursive: true });
    const acct = upsertAccount({
      name: 'active-work',
      provider: 'claude',
      kind: 'native_profile',
      profileDir,
    });
    const cleanup = registerProfilePid(profileDir, process.pid);
    try {
      const res = await claudeProvider.refreshIfIdle(acct);
      expect(res.ok).toBe(false);
      expect(res.skippedBusy).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('stores env_key Z.AI account in accounts.json with defaults', async () => {
    const acct = addEnvKeyAccount({
      provider: 'zai',
      name: 'zai-main',
      apiKey: 'sk-zai-test-key',
      targetHarness: 'claude',
      model: 'glm-4.7',
    });
    expect(acct.kind).toBe('env_key');
    expect(acct.envConfig?.baseUrl).toBe('https://api.z.ai/api/anthropic');
    expect(acct.envConfig?.env?.ANTHROPIC_MODEL).toBe('glm-4.7');
    expect(zaiProvider.hasCredential(acct)).toBe(true);

    // Non-Z.AI generic env_key provider must NOT send API key to api.z.ai
    const other = addEnvKeyAccount({
      provider: 'openrouter',
      name: 'or-main',
      apiKey: 'sk-or-secret',
      targetHarness: 'claude',
    });
    expect(other.envConfig?.quotaUrl).toBeUndefined();
    const res = await zaiProvider.fetchUsage(other);
    expect(res.ok).toBe(true);
    expect(res.windows).toEqual([]);
  });

  it('reads and writes agy single-slot snapshots with 0600 permissions and parses nested token shape', () => {
    const dir = getProfileDir('agy', 'google-work');
    const nested = JSON.stringify({
      token: { access_token: 'tok-nested', refresh_token: 'rt-nested', expiry: '2026-12-12T00:00:00Z' },
      auth_method: 'oauth',
      id_token_email: 'user@example.com',
    });
    writeAgySnapshot(dir, nested);
    const read = readAgySnapshot(dir);
    expect(read).toContain('"refresh_token":"rt-nested"');
    const parsed = parseAgyToken(read);
    expect(parsed?.accessToken).toBe('tok-nested');
    expect(parsed?.refreshToken).toBe('rt-nested');
    expect(parsed?.email).toBe('user@example.com');
  });

  it('reuses active agy slot without killing running processes for the same account, but switches on different/mismatched accounts', async () => {
    const dirA = getProfileDir('agy', 'agy-a');
    const dirB = getProfileDir('agy', 'agy-b');
    const acctA = upsertAccount(
      { name: 'agy-a', provider: 'agy', kind: 'single_slot', profileDir: dirA, identity: { email: 'a@example.com' } },
      { setActive: true },
    );
    upsertAccount({
      name: 'agy-b',
      provider: 'agy',
      kind: 'single_slot',
      profileDir: dirB,
      identity: { email: 'b@example.com' },
    });

    const snapA = JSON.stringify({
      token: { access_token: 'snap-a', refresh_token: 'rt-a' },
      id_token_email: 'a@example.com',
    });
    const snapB = JSON.stringify({
      token: { access_token: 'snap-b', refresh_token: 'rt-b' },
      id_token_email: 'b@example.com',
    });
    writeAgySnapshot(dirA, snapA);
    writeAgySnapshot(dirB, snapB);

    // Fresher live access token for the same account (email match, refresh_token fallback, accessToken fallback, edge cases)
    let liveToken: string | null = JSON.stringify({
      token: { access_token: 'fresh-live-a', refresh_token: 'rt-a' },
      id_token_email: 'A@Example.com',
    });
    let liveKeychain: string | null = liveToken;
    expect(isAgyLiveMatchingTarget(acctA, liveToken, snapA)).toBe(true);
    // Live omits email while target/snap has email -> falls back to refreshToken match
    expect(
      isAgyLiveMatchingTarget(
        acctA,
        JSON.stringify({ token: { access_token: 'fresh-live-a', refresh_token: 'rt-a' } }),
        snapA,
      ),
    ).toBe(true);
    // Live omits email and refreshToken differs -> mismatch
    expect(
      isAgyLiveMatchingTarget(
        acctA,
        JSON.stringify({ token: { access_token: 'fresh-live-a', refresh_token: 'rt-other' } }),
        snapA,
      ),
    ).toBe(false);
    // Whitespace-only target email falls back to snap email
    expect(isAgyLiveMatchingTarget({ identity: { email: '   ' } }, liveToken, snapA)).toBe(true);
    // Access-token-only fallback (no email, no refreshToken)
    expect(
      isAgyLiveMatchingTarget(
        { identity: undefined },
        JSON.stringify({ token: { access_token: 'same-tok' } }),
        JSON.stringify({ token: { access_token: 'same-tok' } }),
      ),
    ).toBe(true);
    // snapRaw === null with matching target email vs missing email
    expect(isAgyLiveMatchingTarget(acctA, liveToken, null)).toBe(true);
    expect(isAgyLiveMatchingTarget({ identity: undefined }, liveToken, null)).toBe(false);
    expect(isAgyLiveMatchingTarget(acctA, 'not-json', snapA)).toBe(false);
    expect(isAgyLiveMatchingTarget(acctA, snapB, snapA)).toBe(false);
    expect(isAgyLiveMatchingTarget(acctA, null, snapA)).toBe(false);

    let runningPids = [42424];
    const killed: number[][] = [];
    let writes = 0;
    const hooks = {
      getRunningPids: () => runningPids,
      killPids: async (pids: number[]) => {
        killed.push(pids);
        runningPids = [];
      },
      slot: {
        read: () => ({ file: liveToken, keychain: liveKeychain }),
        write: (slot: { file: string | null; keychain: string | null }) => {
          writes++;
          liveToken = slot.file;
          liveKeychain = slot.keychain;
        },
      },
    };

    // 1) Same active account with matching live token & keychain: no kill, no overwrite, returns switched: false
    expect(await switchAgyAccount('agy-a', hooks)).toEqual({ switched: false });
    expect(killed).toEqual([]);
    expect(writes).toBe(0);
    expect(parseAgyToken(liveToken)?.accessToken).toBe('fresh-live-a');

    // 1b) Diverged macOS Keychain (file matches agy-a, keychain holds agy-b) must NOT false-skip
    liveKeychain = snapB;
    await expect(switchAgyAccount('agy-a', { ...hooks, force: true })).rejects.toThrow(/Keychain disagree/);
    expect(killed).toEqual([]);
    expect(writes).toBe(0);

    // 2) Same active account when idle (no running PIDs) and live token mismatched restores without force/kill
    killed.length = 0;
    runningPids = [];
    liveToken = snapB;
    liveKeychain = snapB;
    expect(await switchAgyAccount('agy-a', hooks)).toEqual({ switched: true });
    expect(killed).toEqual([]);
    expect(writes).toBe(1);
    expect(parseAgyToken(liveToken)?.accessToken).toBe('snap-a');

    // 3) Missing target snapshot refuses BEFORE killing running PIDs
    upsertAccount({ name: 'agy-nosnap', provider: 'agy', kind: 'single_slot' });
    runningPids = [42424];
    await expect(switchAgyAccount('agy-nosnap', { ...hooks, force: true })).rejects.toThrow(/Missing or mismatched agy snapshot/);
    expect(killed).toEqual([]);

    // 4) Non-TTY refusal when switching to different account while running (no kill, no write)
    if (!process.stdin.isTTY) {
      await expect(switchAgyAccount('agy-b', hooks)).rejects.toThrow(/while agy is running/);
      expect(killed).toEqual([]);
      expect(writes).toBe(1);
    }

    // 5) Switching to different account agy-b while running: kills running PID, backs up matching agy-a live token, writes snapB
    liveToken = JSON.stringify({
      token: { access_token: 'latest-a-before-switch', refresh_token: 'rt-a' },
      id_token_email: 'a@example.com',
    });
    liveKeychain = liveToken;
    expect(await switchAgyAccount('agy-b', { ...hooks, force: true })).toEqual({ switched: true });
    expect(killed).toEqual([[42424]]);
    expect(writes).toBe(2);
    expect(parseAgyToken(readAgySnapshot(dirA))?.accessToken).toBe('latest-a-before-switch');
    expect(parseAgyToken(liveToken)?.accessToken).toBe('snap-b');

    // 6) Mismatched external live token during switch does NOT clobber prevAcct (agy-b)'s saved snapshot
    runningPids = [];
    liveToken = JSON.stringify({
      token: { access_token: 'third-party-tok', refresh_token: 'rt-c' },
      id_token_email: 'c@example.com',
    });
    liveKeychain = liveToken;
    expect(await switchAgyAccount('agy-a', hooks)).toEqual({ switched: true });
    expect(parseAgyToken(readAgySnapshot(dirB))?.accessToken).toBe('snap-b');
  });
});

describe('usage table', () => {
  it('shows credits as an amount without a bar', () => {
    const lines = renderUsageTableLines([
      {
        accountName: 'a',
        provider: 'codex',
        active: false,
        busy: false,
        windows: [
          { windowLabel: '7d', usedPct: 40, resetsAt: null, windowStart: null },
          { windowLabel: 'credits $12.50', usedPct: 0, resetsAt: null, windowStart: null },
          { windowLabel: 'Extra $3.20', usedPct: 64, resetsAt: null, windowStart: null },
        ],
        error: null,
      },
    ]).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    const row = (label: string) => lines.find((l) => l.includes(label))!;
    expect(row('7d')).toMatch(/[█░▒]/);
    expect(row('credits')).toContain('$12.50');
    expect(row('credits')).not.toMatch(/[█░▒%]/);
    expect(row('extra')).toContain('$3.20');
    expect(row('extra')).not.toMatch(/[█░▒%]/);
  });

  it('shows reset coupons with remaining count and expiry countdown', () => {
    const nowMs = Date.UTC(2026, 11, 14, 0, 0, 0);
    const lines = renderUsageTableLines([
      {
        accountName: 'cx',
        provider: 'codex',
        active: true,
        busy: false,
        windows: [{ windowLabel: '7d', usedPct: 35, resetsAt: null, windowStart: null }],
        resets: [{ label: 'Full reset', remaining: 1, expiresAt: '2026-12-26T00:00:00Z' }],
        error: null,
      },
      {
        accountName: 'cx-empty',
        provider: 'codex',
        active: false,
        busy: false,
        windows: [],
        resets: [],
        error: null,
      },
    ], nowMs).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    const resetRow = lines.find((l) => l.includes('1 left'))!;
    expect(resetRow).toContain('Full reset');
    expect(resetRow).toContain('exp 12d 0h');
    expect(resetRow).not.toContain('2026-12-26');
    expect(lines.find((l) => l.includes('0 left'))).toBeDefined();
    expect(formatResetExpiry('2026-12-14T03:45:00Z', nowMs)).toBe('exp 3h 45m');
    expect(formatResetExpiry('2026-12-14T00:15:00Z', nowMs)).toBe('exp 15m');
    expect(formatResetExpiry('2026-12-13T23:59:00Z', nowMs)).toBe('expired');
    expect(formatResetExpiry(null, nowMs)).toBe('no expiry');
    expect(formatResetExpiry('bad-date', nowMs)).toBe('');
  });
});

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.sig`;
}

describe('OAuth token refresh (idle accounts)', () => {
  it('classifies terminal OAuth refresh errors without falsely flagging WAF or transient errors', () => {
    expect(extractOAuthErrorCode('{"error":"invalid_grant"}')).toBe('invalid_grant');
    expect(extractOAuthErrorCode('{"error":{"code":"refresh_token_reused"}}')).toBe('refresh_token_reused');
    expect(isTerminalRefreshError(400, '{"error":"invalid_grant"}')).toBe(true);
    expect(isTerminalRefreshError(401, '{"error":{"code":"refresh_token_reused"}}')).toBe(true);
    expect(isTerminalRefreshError(400, '{"error":"invalid_scope"}')).toBe(false);
    expect(isTerminalRefreshError(403, '<html>Cloudflare challenge</html>')).toBe(false);
    expect(isTerminalRefreshError(503, '{"error":"invalid_grant"}')).toBe(false);
  });

  it('refreshes idle Codex accounts directly via OAuth when expiring, skips when fresh or busy', async () => {
    const profileDir = getProfileDir('codex', 'cx-idle');
    fs.mkdirSync(profileDir, { recursive: true });
    const acct = upsertAccount({ name: 'cx-idle', provider: 'codex', kind: 'native_profile', profileDir });
    const authPath = path.join(profileDir, 'auth.json');

    const freshExp = Math.floor(Date.now() / 1000) + 3600;
    const expiredExp = Math.floor(Date.now() / 1000) - 60;
    const nextExp = Math.floor(Date.now() / 1000) + 7200;
    const freshJwt = fakeJwt({ exp: freshExp, email: 'cx@example.com' });
    const expiredJwt = fakeJwt({ exp: expiredExp, email: 'cx@example.com' });
    const refreshedJwt = fakeJwt({ exp: nextExp, email: 'cx@example.com' });

    const writeAuth = (accessToken: string, refreshToken = 'rt-1') =>
      fs.writeFileSync(
        authPath,
        JSON.stringify({
          auth_mode: 'chatgpt',
          tokens: {
            access_token: accessToken,
            refresh_token: refreshToken,
            id_token: accessToken,
            account_id: 'acct-123',
            oauth_provenance: 'native',
          },
          last_refresh: '2026-12-01T00:00:00Z',
        }),
      );

    let calls = 0;
    let lastBody = '';
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init: any) => {
      calls++;
      lastBody = String(init?.body ?? '');
      return Response.json({
        access_token: refreshedJwt,
        refresh_token: 'rt-2',
        id_token: refreshedJwt,
      });
    }) as unknown as typeof fetch;

    try {
      // Fresh token: proactive check is a no-op
      writeAuth(freshJwt);
      expect(await codexProvider.refreshIfIdle(acct, { force: false })).toEqual({ ok: true, refreshed: false });
      expect(calls).toBe(0);

      // Expired token + running PID: skippedBusy
      writeAuth(expiredJwt);
      const cleanupPid = registerProfilePid(profileDir, process.pid);
      try {
        expect(await codexProvider.refreshIfIdle(acct, { force: false })).toMatchObject({ ok: false, skippedBusy: true });
        expect(calls).toBe(0);
      } finally {
        cleanupPid();
      }

      // Expired token + idle: direct OAuth refresh writes rotated token & preserves metadata
      expect(await codexProvider.refreshIfIdle(acct, { force: false })).toEqual({ ok: true, refreshed: true });
      expect(calls).toBe(1);
      expect(lastBody).toContain('grant_type=refresh_token');
      expect(lastBody).toContain('client_id=app_EMoamEEZ73f0CkXaXp7hrann');
      expect(lastBody).toContain('refresh_token=rt-1');

      const updated = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      expect(updated.auth_mode).toBe('chatgpt');
      expect(updated.tokens.account_id).toBe('acct-123');
      expect(updated.tokens.oauth_provenance).toBe('native');
      expect(updated.tokens.access_token).toBe(refreshedJwt);
      expect(updated.tokens.refresh_token).toBe('rt-2');
      expect(readCodexAuth(profileDir)?.accessToken).toBe(refreshedJwt);

      // Terminal error marks needsRelogin
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { code: 'refresh_token_reused' } }), { status: 401 })) as unknown as typeof fetch;
      expect(await codexProvider.refreshIfIdle(acct, { force: true })).toMatchObject({
        ok: false,
        needsRelogin: true,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('recovers an agy rotation after a concurrent snapshot change without reusing the consumed token', async () => {
    upsertAccount({ name: 'live', provider: 'agy', kind: 'single_slot' });
    const profileDir = getProfileDir('agy', 'idle');
    const account = upsertAccount({ name: 'idle', provider: 'agy', kind: 'single_slot', profileDir });
    const old = JSON.stringify({ access_token: 'one', refresh_token: 'original' });
    writeAgySnapshot(profileDir, old);
    const originalSecret = process.env.ASX_AGY_OAUTH_CLIENT_SECRET;
    const originalFetch = globalThis.fetch;
    let requests = 0;
    try {
      process.env.ASX_AGY_OAUTH_CLIENT_SECRET = 'fixture';
      globalThis.fetch = (async () => {
        requests++;
        writeAgySnapshot(profileDir, JSON.stringify({ access_token: 'other', refresh_token: 'different' }));
        return Response.json({ access_token: 'two', refresh_token: 'rotated' });
      }) as unknown as typeof fetch;
      expect(await agyProvider.refreshIfIdle(account, { force: true })).toMatchObject({ ok: false });
      expect(parseAgyToken(readAgySnapshot(profileDir))?.refreshToken).toBe('different');
      writeAgySnapshot(profileDir, old);
      expect(await agyProvider.refreshIfIdle(account, { force: true })).toEqual({ ok: true, refreshed: true });
      expect(parseAgyToken(readAgySnapshot(profileDir))?.refreshToken).toBe('rotated');
      expect(requests).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSecret === undefined) delete process.env.ASX_AGY_OAUTH_CLIENT_SECRET;
      else process.env.ASX_AGY_OAUTH_CLIENT_SECRET = originalSecret;
    }
  });

  it('proactively refreshes expired idle agy and grok tokens and skips fresh ones', async () => {
    // Keep another agy account active so this test exercises the isolated snapshot without touching host live token/Keychain
    upsertAccount({ name: 'agy-active', provider: 'agy', kind: 'single_slot' }, { setActive: true });
    const agyDir = getProfileDir('agy', 'agy-idle');
    const agyAcct = upsertAccount({ name: 'agy-idle', provider: 'agy', kind: 'single_slot', profileDir: agyDir });
    writeAgySnapshot(
      agyDir,
      JSON.stringify({
        token: { access_token: 'old-agy', refresh_token: 'rt-agy', expiry: '2026-12-01T00:00:00.123456789Z' },
      }),
    );

    const grokDir = getProfileDir('grok', 'gk-idle');
    fs.mkdirSync(grokDir, { recursive: true });
    const grokAcct = upsertAccount({ name: 'gk-idle', provider: 'grok', kind: 'native_profile', profileDir: grokDir });
    const expiredGrokJwt = fakeJwt({ exp: Math.floor(Date.now() / 1000) - 60 });
    const freshGrokJwt = fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
    fs.writeFileSync(
      path.join(grokDir, 'credentials.json'),
      JSON.stringify({
        'https://auth.x.ai::u1': {
          key: expiredGrokJwt,
          refresh_token: 'rt-grok',
          oidc_client_id: 'cid-grok',
          oidc_issuer: 'https://auth.x.ai',
        },
      }),
    );

    const origFetch = globalThis.fetch;
    const originalSecret = process.env.ASX_AGY_OAUTH_CLIENT_SECRET;
    const postedSecrets: (string | null)[] = [];
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      if (String(url).includes('oauth2.googleapis.com')) {
        postedSecrets.push(new URLSearchParams(String(init?.body)).get('client_secret'));
        return Response.json({ access_token: 'new-agy', expires_in: 3600 });
      }
      return Response.json({ access_token: freshGrokJwt, refresh_token: 'rt-grok-2', expires_in: 3600 });
    }) as unknown as typeof fetch;

    try {
      delete process.env.ASX_AGY_OAUTH_CLIENT_SECRET;
      expect(await agyProvider.refreshIfIdle(agyAcct, { force: true })).toEqual({ ok: true, refreshed: false });
      expect(postedSecrets).toHaveLength(0);
      process.env.ASX_AGY_OAUTH_CLIENT_SECRET = 'test-only';
      expect(await agyProvider.refreshIfIdle(agyAcct, { force: false })).toEqual({ ok: true, refreshed: true });
      expect(postedSecrets).toEqual(['test-only']);
      expect(parseAgyToken(readAgySnapshot(agyDir))?.accessToken).toBe('new-agy');
      expect(await agyProvider.refreshIfIdle(agyAcct, { force: false })).toEqual({ ok: true, refreshed: false });

      expect(await grokProvider.refreshIfIdle(grokAcct, { force: false })).toEqual({ ok: true, refreshed: true });
      expect(await grokProvider.refreshIfIdle(grokAcct, { force: false })).toEqual({ ok: true, refreshed: false });
    } finally {
      globalThis.fetch = origFetch;
      if (originalSecret === undefined) delete process.env.ASX_AGY_OAUTH_CLIENT_SECRET;
      else process.env.ASX_AGY_OAUTH_CLIENT_SECRET = originalSecret;
    }
  });

  it('refreshes idle claude tokens with invalid_scope fallback, error classification, and deleted-profile guard', async () => {
    const profileDir = getProfileDir('claude', 'cl-idle');
    fs.mkdirSync(profileDir, { recursive: true });
    const acct = upsertAccount({ name: 'cl-idle', provider: 'claude', kind: 'native_profile', profileDir });
    const credPath = path.join(profileDir, '.credentials.json');
    const writeCred = (expiresAt: number, refreshToken = 'rt-cl-1') =>
      fs.writeFileSync(
        credPath,
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'at-cl-1',
            refreshToken,
            expiresAt,
            scopes: ['user:profile', 'user:inference'],
            subscriptionType: 'max',
          },
        }),
      );

    const calls: Record<string, unknown>[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push(body);
      if (body.scope) {
        return new Response(JSON.stringify({ error: 'invalid_scope' }), { status: 400 });
      }
      return Response.json({
        access_token: 'at-cl-2',
        refresh_token: 'rt-cl-2',
        expires_in: 3600,
      });
    }) as unknown as typeof fetch;

    try {
      // Fresh token: proactive check is a no-op
      writeCred(Date.now() + 3600_000);
      expect(await claudeProvider.refreshIfIdle(acct, { force: false })).toEqual({ ok: true, refreshed: false });
      expect(calls).toHaveLength(0);

      // Expired token: sends scope, retries without scope on 400 invalid_scope, persists rotated credentials
      writeCred(Date.now() - 60_000);
      expect(await claudeProvider.refreshIfIdle(acct, { force: false })).toEqual({ ok: true, refreshed: true });
      expect(calls).toHaveLength(2);
      expect(calls[0].scope).toBe('user:profile user:inference');
      expect(calls[1].scope).toBeUndefined();
      const updated = JSON.parse(fs.readFileSync(credPath, 'utf8'));
      expect(updated.claudeAiOauth.accessToken).toBe('at-cl-2');
      expect(updated.claudeAiOauth.refreshToken).toBe('rt-cl-2');
      expect(updated.claudeAiOauth.subscriptionType).toBe('max');
      expect(updated.claudeAiOauth.expiresAt).toBeGreaterThan(Date.now() + 3000_000);

      // Terminal invalid_grant -> needsRelogin: true
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as unknown as typeof fetch;
      expect(await claudeProvider.refreshIfIdle(acct, { force: true })).toMatchObject({
        ok: false,
        needsRelogin: true,
      });

      // Transient 503 -> needsRelogin: false
      globalThis.fetch = (async () => new Response('unavailable', { status: 503 })) as unknown as typeof fetch;
      expect(await claudeProvider.refreshIfIdle(acct, { force: true })).toMatchObject({
        ok: false,
        needsRelogin: false,
      });

      // Profile deleted mid-POST -> does not recreate profileDir
      globalThis.fetch = (async () => {
        fs.rmSync(profileDir, { recursive: true, force: true });
        return Response.json({ access_token: 'at-cl-3', refresh_token: 'rt-cl-3', expires_in: 3600 });
      }) as unknown as typeof fetch;
      const deletedRes = await claudeProvider.refreshIfIdle(acct, { force: true });
      expect(deletedRes.ok).toBe(false);
      expect(fs.existsSync(profileDir)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
