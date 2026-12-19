import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutomationScheduler } from '../daemon/automation-scheduler.js';
import { UsagePoller } from '../daemon/poller.js';
import { startDaemonServer } from '../daemon/server.js';
import { TranscriptIndexer } from '../daemon/transcript-indexer.js';
import { upsertAccount } from '../store/accounts.js';
import {
  getSanitizedIntegrations,
  setGoogleOAuthClient,
  setSlackBotToken,
  upsertGoogleAccount,
} from '../store/integrations.js';
import { getIntegrationsPath } from '../store/paths.js';
import {
  type CalendarRule,
  deleteAccountFromSettings,
  loadSettings,
  renameAccountInSettings,
  updateSettings,
} from '../store/settings.js';
import { StatsDb } from '../store/sqlite.js';
import {
  completeGoogleOAuth,
  renderCalendarTitle,
  resolveAccountIdentity,
  startGoogleOAuth,
  syncCalendarResetEvents,
} from './google-calendar.js';
import { buildDailyReportPayload, localDateKey, sendSlackDailyReport } from './slack-report.js';

let tmpHome: string;
const origAsxHome = process.env.ASX_HOME;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-automations-'));
  process.env.ASX_HOME = tmpHome;
});

afterEach(() => {
  if (origAsxHome === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = origAsxHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('Google Calendar & Slack automations', () => {
  it('stores integration secrets with 0600 permissions and never exposes raw tokens via sanitized view', () => {
    setGoogleOAuthClient({
      installed: {
        client_id: '12345.apps.googleusercontent.com',
        project_id: 'demo-proj',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token',
        client_secret: 'SUPER-SECRET-GOOGLE',
      },
    });
    upsertGoogleAccount({
      id: 'sample@example.com',
      email: 'sample@example.com',
      accessToken: 'ya29.access-secret',
      refreshToken: '1//refresh-secret',
      expiresAt: Date.now() + 3600_000,
      scope: 'calendar.events',
      connectedAt: Date.now(),
    });
    setSlackBotToken('xoxb-1111-2222-secret9876', { teamName: 'Example', botName: 'asx-bot' });

    const mode = fs.statSync(getIntegrationsPath()).mode & 0o777;
    expect(mode).toBe(0o600);

    const sanitized = getSanitizedIntegrations();
    const rawStr = JSON.stringify(sanitized);
    expect(rawStr).not.toContain('SUPER-SECRET-GOOGLE');
    expect(rawStr).not.toContain('ya29.access-secret');
    expect(rawStr).not.toContain('1//refresh-secret');
    expect(rawStr).not.toContain('xoxb-1111-2222-secret9876');
    expect(sanitized.google.hasClient).toBe(true);
    expect(sanitized.google.projectId).toBe('demo-proj');
    expect(sanitized.google.accounts).toHaveLength(1);
    expect(sanitized.slack.hasBotToken).toBe(true);
    expect(sanitized.slack.tokenHint).toBe('xoxb-••••9876');
  });

  it('resolves email ahead of profile name and renders customizable event title templates without [asx]', () => {
    expect(
      resolveAccountIdentity({ name: 'demo1.agy', identity: { email: 'demo@example.com' } }),
    ).toEqual({ identity: 'demo@example.com', email: 'demo@example.com' });
    expect(
      resolveAccountIdentity({ name: 'demo1.agy', label: 'other@example.com' }),
    ).toEqual({ identity: 'other@example.com', email: 'other@example.com' });
    expect(
      resolveAccountIdentity({ name: 'demo1.agy', label: 'Personal' }),
    ).toEqual({ identity: 'demo1.agy', email: 'demo1.agy' });

    const defaultTitle = renderCalendarTitle(undefined, {
      identity: 'demo@example.com',
      email: 'demo@example.com',
      account: 'demo1.agy',
      provider: 'agy',
      label: 'Full reset',
      remaining: 2,
    });
    expect(defaultTitle).toBe('demo@example.com Full reset (x2) expires');
    expect(defaultTitle).not.toContain('[asx]');

    const customTitle = renderCalendarTitle('{{email}} - {{label}} {{remaining}}개 만료 ({{account}})', {
      identity: 'demo@example.com',
      email: 'demo@example.com',
      account: 'demo1.agy',
      provider: 'agy',
      label: 'Model reset',
      remaining: 1,
    });
    expect(customTitle).toBe('demo@example.com - Model reset 1개 만료 (demo1.agy)');
  });

  it('completes PKCE Google OAuth exchange and saves connected account', async () => {
    setGoogleOAuthClient({
      installed: {
        client_id: 'cid-1',
        client_secret: 'csec-1',
      },
    });
    const { authUrl, state } = startGoogleOAuth('http://localhost:8080/api/integrations/google/callback');
    expect(authUrl).toContain('code_challenge_method=S256');
    expect(authUrl).toContain('calendar.events');

    const mockFetch = (async (url: any) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/token')) {
        return Response.json({
          access_token: 'ya29.fresh',
          refresh_token: '1//rt-fresh',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/calendar.events',
        });
      }
      if (u.includes('oauth2/v2/userinfo')) {
        return Response.json({ email: 'Demo@EXAMPLE.com' });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const connected = await completeGoogleOAuth('auth-code-1', state, mockFetch);
    expect(connected.email).toBe('demo@example.com');
    expect(getSanitizedIntegrations().google.accounts[0]?.email).toBe('demo@example.com');
  });

  it('syncs reset-coupon expiry dates (not 5h/7d quotas), updates on template/count changes, and deletes consumed coupons', async () => {
    const now = Date.parse('2026-12-16T04:00:00Z');
    const exp1 = Date.parse('2026-12-19T12:00:00Z');
    const exp2 = Date.parse('2026-12-22T09:00:00Z');
    const pastExp = Date.parse('2026-12-15T00:00:00Z');

    upsertAccount({
      name: 'demo-agy',
      provider: 'agy',
      kind: 'single_slot',
      identity: { email: 'demo@example.com' },
    });
    setGoogleOAuthClient({ installed: { client_id: 'cid', client_secret: 'csec' } });
    upsertGoogleAccount({
      id: 'demo@example.com',
      email: 'demo@example.com',
      accessToken: 'tok-ok',
      refreshToken: 'rt-ok',
      expiresAt: Date.now() + 3600_000,
      scope: 'calendar.events',
      connectedAt: now,
    });
    updateSettings({
      automations: {
        calendarSync: {
          enabled: true,
          durationMinutes: 15,
          rules: [
            {
              id: 'r1',
              enabled: true,
              asxAccount: 'demo-agy',
              googleAccountId: 'demo@example.com',
              calendarId: 'primary',
              windows: ['5h', 'weekly'],
            },
          ],
        },
      },
    });

    const db = new StatsDb();
    try {
      // Regular 5h/7d quotas must NOT create calendar events
      db.replaceQuotas('demo-agy', 'agy', [
        { windowLabel: '5h', usedPct: 45, resetsAt: new Date(exp1).toISOString(), windowStart: null, fetchedAt: now },
        { windowLabel: '7d', usedPct: 60, resetsAt: new Date(exp2).toISOString(), windowStart: null, fetchedAt: now },
      ]);
      db.upsertPollState({
        accountName: 'demo-agy',
        nextPollAt: now + 60_000,
        backoffUntil: 0,
        lastError: null,
        consecutiveFailures: 0,
        resets: [
          { label: 'Full reset', remaining: 2, expiresAt: new Date(exp1).toISOString() },
          { label: 'Model reset (paused)', remaining: 1, expiresAt: new Date(exp2).toISOString() },
          { label: 'Expired reset', remaining: 1, expiresAt: new Date(pastExp).toISOString() },
          { label: 'No expiry reset', remaining: 3, expiresAt: null },
        ],
      });

      const calls: Array<{ method: string; url: string; body?: any }> = [];
      let nextId = 1;
      const mockFetch = (async (url: any, init: any) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url: String(url), body });
        if (method === 'GET') return Response.json({ items: [] });
        if (method === 'POST') return Response.json({ id: `ev-${nextId++}` });
        if (method === 'PATCH') return Response.json({ id: 'patched' });
        if (method === 'DELETE') return new Response(null, { status: 204 });
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch;

      // First sync creates ONLY the active future reset coupon expiry event using email & no [asx]
      const res1 = await syncCalendarResetEvents(db, { now, fetchImpl: mockFetch });
      expect(res1).toEqual({ ok: true, created: 1, updated: 0, deleted: 0, skipped: 0, errors: [] });
      const posts = calls.filter((c) => c.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0]!.body.summary).toBe('demo@example.com Full reset (x2) expires');
      expect(posts[0]!.body.summary).not.toContain('[asx]');
      expect(posts[0]!.body.transparency).toBe('transparent');

      // Second sync with identical coupon & template is a pure no-op (0 HTTP calls)
      calls.length = 0;
      const res2 = await syncCalendarResetEvents(db, { now, fetchImpl: mockFetch });
      expect(res2).toEqual({ ok: true, created: 0, updated: 0, deleted: 0, skipped: 1, errors: [] });
      expect(calls).toHaveLength(0);

      // Updating title template or remaining count patches the existing event
      updateSettings({
        automations: {
          calendarSync: { titleTemplate: '{{email}} {{label}} {{remaining}}장 만료' },
        },
      });
      db.upsertPollState({
        accountName: 'demo-agy',
        nextPollAt: now + 60_000,
        backoffUntil: 0,
        lastError: null,
        consecutiveFailures: 0,
        resets: [{ label: 'Full reset', remaining: 1, expiresAt: new Date(exp1).toISOString() }],
      });
      const res3 = await syncCalendarResetEvents(db, { now: now + 60_000, fetchImpl: mockFetch });
      expect(res3).toEqual({ ok: true, created: 0, updated: 1, deleted: 0, skipped: 0, errors: [] });
      const patches = calls.filter((c) => c.method === 'PATCH');
      expect(patches).toHaveLength(1);
      expect(patches[0]!.body.summary).toBe('demo@example.com Full reset 1장 만료');

      // Consuming all coupons removes the future calendar event
      calls.length = 0;
      db.upsertPollState({
        accountName: 'demo-agy',
        nextPollAt: now + 120_000,
        backoffUntil: 0,
        lastError: null,
        consecutiveFailures: 0,
        resets: [],
      });
      const res4 = await syncCalendarResetEvents(db, { now: now + 120_000, fetchImpl: mockFetch });
      expect(res4).toEqual({ ok: true, created: 0, updated: 0, deleted: 1, skipped: 0, errors: [] });
      expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('shares coupon events across rules, retries failed moves and cleans up after the last rule', async () => {
    const now = Date.now();
    const googleAccountId = 'demo@example.com';
    setGoogleOAuthClient({ installed: { client_id: 'cid', client_secret: 'csec' } });
    upsertGoogleAccount({
      id: googleAccountId, email: googleAccountId, accessToken: 'test', refreshToken: 'test',
      expiresAt: now + 3600_000, scope: 'calendar.events', connectedAt: now,
    });
    const all: CalendarRule = {
      id: 'all', enabled: true, asxAccount: '*', googleAccountId, calendarId: 'primary',
      windows: [],
    };
    const specific = { ...all, id: 'specific', asxAccount: 'demo', calendarId: googleAccountId };
    const setRules = (...rules: CalendarRule[]) =>
      updateSettings({ automations: { calendarSync: { enabled: true, rules } } });
    const db = new StatsDb();
    const calls: string[] = [];
    let firstBody: any;
    let denyDelete = false;
    let recover = false;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      calls.push(`${init.method} ${decodeURIComponent(pathname.split('/calendars/')[1]!)}`);
      if (init.method === 'GET') {
        if (!recover) return Response.json({ items: [] });
        // Even in the same minute, events for another account must never be adopted.
        const props = firstBody.extendedProperties.private;
        return Response.json(searchParams.has('pageToken')
          ? { items: [{ ...firstBody, id: 'original' }] }
          : { nextPageToken: 'more', items: [{ ...firstBody, id: 'other',
              extendedProperties: { private: { ...props, asxAccount: 'other' } } }] });
      }
      if (init.method === 'POST') {
        firstBody ??= JSON.parse(String(init.body));
        return Response.json({ id: pathname.includes('team') ? 'moved' : 'original' });
      }
      if (init.method === 'DELETE') return new Response(null, { status: denyDelete ? 503 : 204 });
      throw new Error('Unexpected request');
    }) as typeof fetch;
    const sync = () => syncCalendarResetEvents(db, { now, fetchImpl });
    try {
      upsertAccount({ name: 'demo', provider: 'agy', kind: 'single_slot' });
      db.upsertPollState({
        accountName: 'demo', nextPollAt: now, backoffUntil: 0, lastError: null, consecutiveFailures: 0,
        resets: [{ label: 'Full reset', remaining: 1, expiresAt: new Date(now + 3600_000).toISOString() }],
      });
      setRules({ ...all, enabled: false });
      expect((await sync()).created).toBe(0);
      setRules(all, specific, { ...all, id: 'third' });
      expect((await sync()).created).toBe(1);
      expect(calls.splice(0)).toEqual(['GET primary/events', 'POST primary/events']);
      const row = db.listCalendarEvents()[0]!;
      db.upsertCalendarEvent({ ...row, ruleId: 'third', eventId: 'duplicate', syncedAt: now - 1 });
      setRules(specific);
      expect((await sync()).deleted).toBe(1);
      expect(calls.splice(0)).toEqual(['DELETE primary/events/duplicate']);
      expect(db.listCalendarEvents()).toMatchObject([{ eventId: 'original', ruleId: 'specific' }]);

      db.deleteCalendarEventRow(specific.id, 'demo', row.windowLabel, row.resetsAtMs);
      recover = true;
      expect((await sync()).skipped).toBe(1);
      expect(db.listCalendarEvents()[0]?.eventId).toBe('original');
      expect(calls.splice(0)).toEqual(['GET demo@example.com/events', 'GET demo@example.com/events']);
      recover = false;

      setRules({ ...specific, calendarId: 'team' });
      denyDelete = true;
      expect((await sync()).ok).toBe(false);
      expect(calls.splice(0)).toEqual(['DELETE demo@example.com/events/original']);
      expect(db.listCalendarEvents()[0]?.eventId).toBe('original');
      const other = { ...specific, id: 'other', calendarId: 'independent' };
      const disconnected = { ...other, id: 'offline', googleAccountId: 'offline@example.com' };
      setRules({ ...specific, calendarId: 'team' }, disconnected, other);
      expect(await sync()).toMatchObject({ ok: false, created: 1 });
      expect(calls.splice(0)).toContain('POST independent/events');
      denyDelete = false;
      expect(await sync()).toMatchObject({ ok: true, deleted: 1, created: 1 });
      expect(calls.splice(0)).toEqual(['DELETE demo@example.com/events/original', 'GET team/events', 'POST team/events']);
      setRules({ ...specific, calendarId: 'team', enabled: false }, other);
      expect((await sync()).deleted).toBe(0);
      setRules();
      expect((await sync()).deleted).toBe(2);
      expect(calls.sort()).toEqual(['DELETE independent/events/original', 'DELETE team/events/moved']);
      expect(db.listCalendarEvents()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('builds and sends Slack daily usage report with optional PNG chart upload', async () => {
    const now = Date.parse('2026-12-16T09:00:00Z');
    upsertAccount({ name: 'demo-codex', provider: 'codex', kind: 'native_profile' });
    setSlackBotToken('xoxb-test-token');

    const db = new StatsDb();
    try {
      db.replaceQuotas('demo-codex', 'codex', [
        {
          windowLabel: '5h',
          usedPct: 30,
          windowStart: new Date(now - 2 * 3600_000).toISOString(),
          resetsAt: new Date(now + 3 * 3600_000).toISOString(),
          fetchedAt: now - 3600_000,
        },
        {
          windowLabel: '7d',
          usedPct: 55,
          windowStart: new Date(now - 3 * 86_400_000).toISOString(),
          resetsAt: new Date(now + 4 * 86_400_000).toISOString(),
          fetchedAt: now - 3600_000,
        },
      ]);
      db.replaceQuotas('demo-codex', 'codex', [
        {
          windowLabel: '5h',
          usedPct: 48,
          windowStart: new Date(now - 2 * 3600_000).toISOString(),
          resetsAt: new Date(now + 3 * 3600_000).toISOString(),
          fetchedAt: now,
        },
        {
          windowLabel: '7d',
          usedPct: 58,
          windowStart: new Date(now - 3 * 86_400_000).toISOString(),
          resetsAt: new Date(now + 4 * 86_400_000).toISOString(),
          fetchedAt: now,
        },
      ]);

      const withImg = buildDailyReportPayload(db, { attachImage: true, chartRangeHours: 24, now });
      expect(withImg.accountNames).toEqual(['demo-codex']);
      expect(withImg.chartPng).not.toBeNull();
      // PNG magic bytes: 0x89 0x50 0x4E 0x47
      expect(withImg.chartPng!.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      // Default report has no summary subheader context block and uses ASX bot identity
      expect(withImg.blocks.some((b) => b.type === 'context')).toBe(false);
      expect(withImg.identity).toEqual({ username: 'ASX', icon_emoji: ':asx:' });

      // Inline nearest reset coupon expiry on the right end of the account row (no separate line)
      db.upsertPollState({
        accountName: 'demo-codex',
        nextPollAt: now + 60_000,
        backoffUntil: 0,
        lastError: null,
        consecutiveFailures: 0,
        resets: [
          { label: 'Later reset', remaining: 3, expiresAt: new Date(now + 5 * 86_400_000).toISOString() },
          { label: 'Soon reset', remaining: 1, expiresAt: new Date(now + 12 * 3600_000).toISOString() },
          { label: 'Model reset (paused)', remaining: 2, expiresAt: new Date(now + 2 * 3600_000).toISOString() },
        ],
      });
      const withCoupons = buildDailyReportPayload(db, {
        attachImage: false,
        botUsername: 'ASX Bot',
        botIconUrl: 'https://cdn.example.com/asx-icon.png',
        titleTemplate: 'Daily Quota ({{date}})',
        now,
      });
      expect(withCoupons.identity).toEqual({
        username: 'ASX Bot',
        icon_url: 'https://cdn.example.com/asx-icon.png',
      });
      expect(withCoupons.preview.title).toBe(`Daily Quota (${localDateKey(now)})`);
      expect(withCoupons.preview.lines).toHaveLength(1);
      expect(withCoupons.preview.lines[0]).not.toContain('\n');
      expect(withCoupons.preview.lines[0]).toContain('🚨 reset exp 12h 0m');
      expect(withCoupons.preview.lines[0]).not.toContain('Later reset');
      expect(withCoupons.preview.lines[0]).not.toContain('Paused');

      const withoutImg = buildDailyReportPayload(db, { attachImage: false, now });
      expect(withoutImg.chartPng).toBeNull();

      // Chart estimate modes (none vs linear/work/simple/text) render distinct PNGs for Slack chart uploads
      const pngNone = buildDailyReportPayload(db, { attachImage: true, chartEstimate: 'none', now }).chartPng!;
      const pngLinear = buildDailyReportPayload(db, { attachImage: true, chartEstimate: 'linear', now }).chartPng!;
      const pngSimple = buildDailyReportPayload(db, { attachImage: true, chartEstimate: 'simple', now }).chartPng!;
      const pngWork = buildDailyReportPayload(db, { attachImage: true, chartEstimate: 'work', now }).chartPng!;
      const pngText = buildDailyReportPayload(db, { attachImage: true, chartEstimate: 'text', now }).chartPng!;
      expect(pngLinear.equals(pngNone)).toBe(false);
      expect(pngSimple.equals(pngNone)).toBe(false);
      expect(pngWork.equals(pngNone)).toBe(false);
      expect(pngText.equals(pngNone)).toBe(false);
      expect(pngSimple.equals(pngLinear)).toBe(false);
      expect(pngSimple.equals(pngText)).toBe(false);

      const steps: string[] = [];
      let postedBody: any = null;
      let completeBody: any = null;
      let uploadedBytes: Buffer | null = null;
      const mockFetch = (async (url: any, init: any) => {
        const u = String(url);
        if (u.endsWith('/chat.postMessage')) {
          steps.push('postMessage');
          postedBody = JSON.parse(String(init.body));
          return Response.json({ ok: true, ts: '1700000000.000100' });
        }
        if (u.endsWith('/files.getUploadURLExternal')) {
          steps.push('getUploadURLExternal');
          return Response.json({ ok: true, upload_url: 'https://files.slack.test/upload/1', file_id: 'F12345' });
        }
        if (u === 'https://files.slack.test/upload/1') {
          steps.push('binaryUpload');
          uploadedBytes = Buffer.from(init.body);
          return new Response('OK', { status: 200 });
        }
        if (u.endsWith('/files.completeUploadExternal')) {
          steps.push('completeUploadExternal');
          completeBody = JSON.parse(String(init.body));
          return Response.json({ ok: true, files: [{ id: 'F12345' }] });
        }
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch;

      const sent1 = await sendSlackDailyReport(db, {
        channelId: 'C12345',
        attachImage: true,
        chartEstimate: 'simple',
        botUsername: 'ASX Reporter',
        botIconEmoji: ':asx:',
        now,
        fetchImpl: mockFetch,
        fileRetryDelaysMs: [1, 1],
      });
      expect(sent1).toMatchObject({ ok: true, channelId: 'C12345', imageAttached: true, fileId: 'F12345' });
      expect(uploadedBytes!.equals(pngSimple)).toBe(true);
      expect(postedBody.username).toBe('ASX Reporter');
      expect(postedBody.icon_emoji).toBe(':asx:');
      expect(completeBody.channel_id).toBeUndefined();
      expect(postedBody.blocks.some((b: any) => b.type === 'image' && b.slack_file?.id === 'F12345')).toBe(true);
      expect(steps).toEqual(['getUploadURLExternal', 'binaryUpload', 'completeUploadExternal', 'postMessage']);

      // Saved settings chartEstimate is used automatically when omitted, and explicit override takes precedence
      updateSettings({ automations: { slackReport: { chartEstimate: 'work' } } });
      uploadedBytes = null;
      const sentSaved = await sendSlackDailyReport(db, {
        channelId: 'C12345',
        attachImage: true,
        now,
        fetchImpl: mockFetch,
        fileRetryDelaysMs: [1, 1],
      });
      expect(sentSaved).toMatchObject({ ok: true, imageAttached: true });
      expect(uploadedBytes!.equals(pngWork)).toBe(true);

      uploadedBytes = null;
      const sentOverrideNone = await sendSlackDailyReport(db, {
        channelId: 'C12345',
        attachImage: true,
        chartEstimate: 'none',
        now,
        fetchImpl: mockFetch,
        fileRetryDelaysMs: [1, 1],
      });
      expect(sentOverrideNone).toMatchObject({ ok: true, imageAttached: true });
      expect(uploadedBytes!.equals(pngNone)).toBe(true);

      // With attachImage: false, only chat.postMessage is invoked
      steps.length = 0;
      const sent2 = await sendSlackDailyReport(db, {
        channelId: 'C12345',
        attachImage: false,
        now,
        fetchImpl: mockFetch,
      });
      expect(sent2).toMatchObject({ ok: true, imageAttached: false });
      expect(steps).toEqual(['postMessage']);
    } finally {
      db.close();
    }
  });

  it('schedules Slack daily report at configured local time without double-sending or firing on late enable', async () => {
    upsertAccount({ name: 'demo-claude', provider: 'claude', kind: 'native_profile' });
    setSlackBotToken('xoxb-sched');

    // Local Wednesday 2026-12-16 09:05
    const nineAm = new Date(2026, 11, 16, 9, 0, 0, 0).getTime();
    const eightFiftyFive = new Date(2026, 11, 16, 8, 55, 0, 0).getTime();
    const nineOhFive = new Date(2026, 11, 16, 9, 5, 0, 0).getTime();
    const sundayNineOhFive = new Date(2026, 11, 20, 9, 5, 0, 0).getTime();

    const db = new StatsDb();
    const poller = new UsagePoller(db);
    const scheduler = new AutomationScheduler(db, poller);

    let postCount = 0;
    const mockFetch = (async (url: any) => {
      if (String(url).endsWith('/chat.postMessage')) {
        postCount++;
        return Response.json({ ok: true, ts: '1.1' });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    try {
      // Enabled at 09:05 for 09:00 -> scheduleUpdatedAt > 09:00 -> must NOT fire immediately
      updateSettings({
        automations: {
          slackReport: {
            enabled: true,
            channelId: 'C999',
            sendTime: '09:00',
            attachImage: false,
            scheduleUpdatedAt: nineOhFive,
          },
        },
      });
      expect((await scheduler.tick(nineOhFive, mockFetch)).slackSent).toBe(false);
      expect(postCount).toBe(0);

      // Configured before 09:00: should NOT fire at 08:55, SHOULD fire once at 09:05, NOT fire again at 09:06
      updateSettings({
        automations: {
          slackReport: {
            enabled: true,
            channelId: 'C999',
            sendTime: '09:00',
            attachImage: false,
            weekdaysOnly: true,
            scheduleUpdatedAt: eightFiftyFive,
          },
        },
      });
      expect((await scheduler.tick(eightFiftyFive, mockFetch)).slackSent).toBe(false);
      expect((await scheduler.tick(nineOhFive, mockFetch)).slackSent).toBe(true);
      expect(postCount).toBe(1);
      expect(db.hasSuccessfulRun('slack', localDateKey(nineOhFive))).toBe(true);

      // Duplicate tick on same day does not re-send
      expect((await scheduler.tick(nineOhFive + 60_000, mockFetch)).slackSent).toBe(false);
      expect(postCount).toBe(1);

      // Sunday with weekdaysOnly: true does not send
      expect((await scheduler.tick(sundayNineOhFive, mockFetch)).slackSent).toBe(false);
      expect(postCount).toBe(1);
      expect(nineAm).toBeLessThan(nineOhFive);
    } finally {
      scheduler.stop();
      db.close();
    }
  });

  it('defers catch-up briefly on sleep/wake gap, force-refreshes target accounts, and uses progressive retry backoff', async () => {
    upsertAccount({ name: 'acct-active', provider: 'claude', kind: 'native_profile' });
    upsertAccount({ name: 'acct-relogin', provider: 'codex', kind: 'native_profile' });
    upsertAccount({ name: 'acct-excluded', provider: 'claude', kind: 'native_profile' });
    setSlackBotToken('xoxb-wake');

    // Local Thursday 2026-12-17
    const eightThirty = new Date(2026, 11, 17, 8, 30, 0, 0).getTime();
    const nineThirty = new Date(2026, 11, 17, 9, 30, 0, 0).getTime();

    const db = new StatsDb();
    // Transient poller backoff on acct-active must be bypassed; terminal relogin backoff on acct-relogin must be skipped
    db.upsertPollState({
      accountName: 'acct-active',
      nextPollAt: nineThirty + 600_000,
      backoffUntil: nineThirty + 600_000,
      lastError: 'Unable to connect',
      consecutiveFailures: 2,
    });
    db.upsertPollState({
      accountName: 'acct-relogin',
      nextPollAt: nineThirty + 6 * 3600_000,
      backoffUntil: nineThirty + 6 * 3600_000,
      lastError: 'Re-login required: invalid_grant',
      consecutiveFailures: 1,
    });

    const pollCalls: Array<{ force: boolean; accounts?: string[] }> = [];
    let pendingSet = new Set<string>(['acct-active']);
    let firstPollFail = true;
    const fakePoller = {
      isPending(name: string) {
        return pendingSet.has(name);
      },
      async pollAll(force = false, scope: { accounts?: string[] } = {}) {
        pollCalls.push({ force, accounts: scope.accounts });
        const accts = scope.accounts ?? [];
        if (firstPollFail) {
          firstPollFail = false;
          pendingSet.clear();
          return accts.map((accountName) => ({ accountName, ok: false, error: 'offline' }));
        }
        return accts.map((accountName) => ({ accountName, ok: true }));
      },
    } as unknown as UsagePoller;

    const scheduler = new AutomationScheduler(db, fakePoller, {
      wakeupGapMs: 60_000,
      wakeupSettleMs: 15,
      retryBackoffMs: [60_000, 5 * 60_000, 15 * 60_000],
    });

    updateSettings({
      automations: {
        slackReport: {
          enabled: true,
          channelId: 'C-WAKE',
          sendTime: '09:00',
          attachImage: false,
          accounts: ['acct-active', 'acct-relogin'],
          scheduleUpdatedAt: eightThirty,
        },
      },
    });

    let failSlack = true;
    let attempts = 0;
    let resolveFirstAttempt!: () => void;
    const firstAttemptDone = new Promise<void>((resolve) => {
      resolveFirstAttempt = resolve;
    });
    const mockFetch = (async (url: any) => {
      if (String(url).endsWith('/chat.postMessage')) {
        attempts++;
        if (attempts === 1) resolveFirstAttempt();
        if (failSlack) return Response.json({ ok: false, error: 'network_down' }, { status: 503 });
        return Response.json({ ok: true, ts: '2.2' });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    try {
      // 1) Normal tick at 08:30 establishes wall-clock baseline
      expect(await scheduler.handleScheduledTick(eightThirty, mockFetch)).toEqual({ slackSent: false });
      expect(attempts).toBe(0);

      // 2) Laptop sleeps 08:30 -> 09:30: wake tick defers by wakeupSettleMs instead of firing immediately
      const wakeRes = await scheduler.handleScheduledTick(nineThirty, mockFetch);
      expect(wakeRes).toEqual({ slackSent: false, deferredForWakeup: true });
      // Another tick arriving while wakeupTimer is still armed must NOT bypass the settle delay
      expect(await scheduler.handleScheduledTick(nineThirty + 5, mockFetch)).toEqual({
        slackSent: false,
        deferredForWakeup: true,
      });
      expect(attempts).toBe(0);

      // Wait deterministically for wakeup settle timer to fire attempt #1 (which fails because failSlack=true)
      await firstAttemptDone;
      // Let sendSlackDailyReport finish writing error state
      await new Promise((r) => setTimeout(r, 10));
      expect(attempts).toBe(1);
      // Force-refresh targeted ONLY acct-active (skipped relogin-paused acct-relogin & excluded acct-excluded),
      // and retried once because the first call joined an already-in-flight failed pending poll!
      expect(pollCalls).toEqual([
        { force: true, accounts: ['acct-active'] },
        { force: true, accounts: ['acct-active'] },
      ]);

      // 3) Progressive backoff: 1st cooldown 60s -> blocked at +30s, retries at +60s (attempt #2 fails)
      const t1 = nineThirty + 15;
      expect((await scheduler.tick(t1 + 30_000, mockFetch)).slackSent).toBe(false);
      expect(attempts).toBe(1);
      expect((await scheduler.tick(t1 + 60_000, mockFetch)).slackSent).toBe(false);
      expect(attempts).toBe(2);

      // 4) 2nd cooldown 5m -> blocked at +2m, retries at +5m (attempt #3 fails)
      const t2 = t1 + 60_000;
      expect((await scheduler.tick(t2 + 2 * 60_000, mockFetch)).slackSent).toBe(false);
      expect(attempts).toBe(2);
      expect((await scheduler.tick(t2 + 5 * 60_000, mockFetch)).slackSent).toBe(false);
      expect(attempts).toBe(3);

      // 5) 3rd cooldown clamps at 15m -> blocked at +10m; fixing channelId resets backoff immediately
      const t3 = t2 + 5 * 60_000;
      expect((await scheduler.tick(t3 + 10 * 60_000, mockFetch)).slackSent).toBe(false);
      expect(attempts).toBe(3);
      failSlack = false;
      // Config change (channelId) clears backoff immediately; empty accounts=[] polls 0 accounts (never all!)
      pollCalls.length = 0;
      updateSettings({
        automations: {
          slackReport: {
            channelId: 'C-WAKE-FIXED',
            accounts: [],
            scheduleUpdatedAt: eightThirty,
          },
        },
      });
      expect((await scheduler.tick(t3 + 11 * 60_000, mockFetch)).slackSent).toBe(true);
      expect(attempts).toBe(4);
      expect(pollCalls).toEqual([]);
      expect(db.hasSuccessfulRun('slack', localDateKey(nineThirty))).toBe(true);
    } finally {
      scheduler.stop();
      db.close();
    }
  });

  it('serves integration and automation settings over localhost daemon API without leaking secrets', async () => {
    const db = new StatsDb();
    const poller = new UsagePoller(db);
    const indexer = new TranscriptIndexer(db);
    let scheduled = 0;
    const server = startDaemonServer({
      port: 0, db, poller, indexer, dashboardDistDir: tmpHome,
      scheduleCalendarSync: () => { scheduled++; },
    });

    try {
      const base = `http://127.0.0.1:${server.port}`;
      const r1 = await fetch(`${base}/api/integrations/google/client`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          installed: { client_id: 'api-cid', client_secret: 'api-secret-hidden', project_id: 'proj-api' },
        }),
      });
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as any;
      expect(j1.integrations.google.hasClient).toBe(true);
      expect(JSON.stringify(j1)).not.toContain('api-secret-hidden');

      // Whitespace-only chartEstimate is treated as omitted (passes validation and fails downstream on missing token)
      const wsEstRes = await fetch(`${base}/api/automations/slack/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channelId: 'C777', chartEstimate: '   ' }),
      });
      const wsEstJson = (await wsEstRes.json()) as any;
      expect(wsEstRes.status).toBe(400);
      expect(wsEstJson.error).toContain('Slack Bot Token is not configured');

      const r2 = await fetch(`${base}/api/integrations/slack/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ botToken: 'xoxb-abc-secret-7777', verify: false }),
      });
      expect(r2.status).toBe(200);
      const j2 = (await r2.json()) as any;
      expect(j2.integrations.slack.tokenHint).toBe('xoxb-••••7777');
      expect(JSON.stringify(j2)).not.toContain('xoxb-abc-secret-7777');

      const crossOrigin = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: 'https://example.com' },
        body: JSON.stringify({ automations: { calendarSync: { rules: [] } } }),
      });
      expect(crossOrigin.status).toBe(403);
      expect(scheduled).toBe(0);

      const r3 = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          automations: {
            calendarSync: { enabled: true, durationMinutes: 20 },
            slackReport: { enabled: true, channelId: 'C777', sendTime: '08:30', attachImage: true, chartEstimate: 'simple' },
          },
        }),
      });
      expect(r3.status).toBe(200);
      expect(scheduled).toBe(1);
      const saved = loadSettings();
      expect(saved.automations.calendarSync.enabled).toBe(true);
      expect(saved.automations.calendarSync.durationMinutes).toBe(20);
      expect(saved.automations.slackReport.sendTime).toBe('08:30');
      expect(saved.automations.slackReport.channelId).toBe('C777');
      expect(saved.automations.slackReport.chartEstimate).toBe('simple');

      // Invalid chartEstimate on /api/settings and /api/automations/slack/send is rejected with 400
      const badSettingsEst = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ automations: { slackReport: { chartEstimate: 'bogus' } } }),
      });
      expect(badSettingsEst.status).toBe(400);

      const badEstRes = await fetch(`${base}/api/automations/slack/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channelId: 'C777', chartEstimate: 'bogus' }),
      });
      expect(badEstRes.status).toBe(400);

      const badEstTypeRes = await fetch(`${base}/api/automations/slack/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channelId: 'C777', chartEstimate: 123 }),
      });
      expect(badEstTypeRes.status).toBe(400);

      const r4 = await fetch(`${base}/api/integrations`);
      expect(r4.status).toBe(200);
      const j4 = (await r4.json()) as any;
      expect(j4.google.projectId).toBe('proj-api');
      expect(j4.slack.hasBotToken).toBe(true);
      expect(JSON.stringify(j4)).not.toContain('api-secret-hidden');
      expect(JSON.stringify(j4)).not.toContain('xoxb-abc-secret-7777');

      // Security: reject server-side filePath and cross-origin browser mutations
      const filePathRes = await fetch(`${base}/api/integrations/google/client`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: '/etc/passwd' }),
      });
      expect(filePathRes.status).toBe(400);

      const crossOriginRes = await fetch(`${base}/api/integrations/slack/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ botToken: 'xoxb-evil' }),
      });
      expect(crossOriginRes.status).toBe(403);

      // Security: OAuth callback HTML escapes </script> to prevent reflected XSS
      const xssRes = await fetch(
        `${base}/api/integrations/google/callback?error=${encodeURIComponent('</script><script>alert(1)</script>')}`,
      );
      expect(xssRes.status).toBe(400);
      const xssHtml = await xssRes.text();
      expect(xssHtml).not.toContain('</script><script>alert(1)');
      expect(xssHtml).toContain('\\u003c/script\\u003e');

      // Chart PNG endpoints return 204 when empty and valid PNG when history exists
      expect((await fetch(`${base}/api/usage/chart.png?hours=24`)).status).toBe(204);
      expect((await fetch(`${base}/api/automations/slack/preview-chart?hours=24`)).status).toBe(204);
      upsertAccount({ name: 'chart-acct', provider: 'claude', kind: 'native_profile' });
      const ts = Date.now();
      db.replaceQuotas('chart-acct', 'claude', [
        { windowLabel: '7d', usedPct: 40, resetsAt: new Date(ts + 3 * 86_400_000).toISOString(), windowStart: null, fetchedAt: ts - 3600_000 },
      ]);
      const dashChart = await fetch(`${base}/api/usage/chart.png?hours=24&estimate=work`);
      expect(dashChart.status).toBe(200);
      expect(dashChart.headers.get('content-type')).toBe('image/png');
      const dashBuf = Buffer.from(await dashChart.arrayBuffer());
      expect(dashBuf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const slackPreview = await fetch(`${base}/api/automations/slack/preview-chart?hours=24&estimate=work`);
      expect(slackPreview.status).toBe(200);
      expect(slackPreview.headers.get('content-type')).toBe('image/png');
      const prevBuf = Buffer.from(await slackPreview.arrayBuffer());
      expect(prevBuf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const previewJson = await fetch(`${base}/api/automations/slack/preview`).then((r) => r.json()) as any;
      expect(previewJson.ok).toBe(true);
      expect(previewJson.preview.botUsername).toBe('ASX');
      expect(previewJson.preview.summaryLine).toBeNull();

      const asxIcon = await fetch(`${base}/api/integrations/slack/asx-icon.png`);
      expect(asxIcon.status).toBe(200);
      expect(asxIcon.headers.get('content-type')).toBe('image/png');
      const iconBuf = Buffer.from(await asxIcon.arrayBuffer());
      expect(iconBuf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Settings validation rejects non-HTTPS botIconUrl and non-shortcode botIconEmoji with clean messages
      const badIconUrl = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ automations: { slackReport: { botIconUrl: 'http://insecure.example/a.png' } } }),
      });
      expect(badIconUrl.status).toBe(400);
      expect(((await badIconUrl.json()) as any).error).toContain('https://');

      const badEmoji = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ automations: { slackReport: { botIconEmoji: '📊' } } }),
      });
      expect(badEmoji.status).toBe(400);
      expect(((await badEmoji.json()) as any).error).toContain('shortcode');
    } finally {
      server.stop(true);
      db.close();
    }
  });

  it('rejects non-Google OAuth URLs, clears stale Slack metadata, syncs settings on rename/delete, and uses resolved Slack channel', async () => {
    expect(() =>
      setGoogleOAuthClient({
        installed: {
          client_id: 'cid',
          client_secret: 'csec',
          auth_uri: 'javascript:alert(1)',
          token_uri: 'https://evil.example/token',
        },
      }),
    ).toThrow(/Google OAuth host/i);

    setSlackBotToken('xoxb-old-1111', { teamName: 'OldTeam', botName: 'oldbot' });
    expect(getSanitizedIntegrations().slack.teamName).toBe('OldTeam');
    setSlackBotToken('xoxb-new-2222');
    expect(getSanitizedIntegrations().slack.teamName).toBeNull();
    expect(getSanitizedIntegrations().slack.botName).toBeNull();

    // Rename & delete account propagation into settings.json
    updateSettings({
      automations: {
        calendarSync: {
          rules: [
            {
              id: 'r-ren',
              enabled: true,
              asxAccount: 'acct-a',
              googleAccountId: 'demo@example.com',
              calendarId: 'primary',
              windows: ['5h', 'weekly'],
            },
          ],
        },
        slackReport: { accounts: ['acct-a', 'acct-b'] },
      },
    });
    renameAccountInSettings('acct-a', 'acct-a2');
    expect(loadSettings().automations.calendarSync.rules[0]?.asxAccount).toBe('acct-a2');
    expect(loadSettings().automations.slackReport.accounts).toEqual(['acct-a2', 'acct-b']);
    deleteAccountFromSettings('acct-a2');
    expect(loadSettings().automations.calendarSync.rules).toHaveLength(0);
    expect(loadSettings().automations.slackReport.accounts).toEqual(['acct-b']);

    // Embedded slack_file retries transient invalid_blocks and preserves custom bot identity
    const now = Date.parse('2026-12-16T09:00:00Z');
    upsertAccount({ name: 'acct-b', provider: 'claude', kind: 'native_profile' });
    const db = new StatsDb();
    try {
      db.replaceQuotas('acct-b', 'claude', [
        { windowLabel: '5h', usedPct: 25, resetsAt: null, windowStart: null, fetchedAt: now },
      ]);
      let postAttempts = 0;
      let completeHadChannel = false;
      const mockFetch = (async (url: any, init: any) => {
        const u = String(url);
        if (u.endsWith('/files.getUploadURLExternal')) {
          return Response.json({ ok: true, upload_url: 'https://files.slack.test/u', file_id: 'F99' });
        }
        if (u === 'https://files.slack.test/u') return new Response('OK', { status: 200 });
        if (u.endsWith('/files.completeUploadExternal')) {
          completeHadChannel = 'channel_id' in JSON.parse(String(init.body));
          return Response.json({ ok: true, files: [{ id: 'F99' }] });
        }
        if (u.endsWith('/chat.postMessage')) {
          postAttempts++;
          if (postAttempts === 1) {
            return Response.json({ ok: false, error: 'invalid_blocks' });
          }
          return Response.json({ ok: true, ts: '1.2', channel: 'C_RESOLVED_99' });
        }
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch;

      const res = await sendSlackDailyReport(db, {
        channelId: '#general',
        attachImage: true,
        now,
        fetchImpl: mockFetch,
        fileRetryDelaysMs: [1, 1],
      });
      expect(res.ok).toBe(true);
      expect(res.channelId).toBe('C_RESOLVED_99');
      expect(res.imageAttached).toBe(true);
      expect(res.fileId).toBe('F99');
      expect(postAttempts).toBe(2);
      expect(completeHadChannel).toBe(false);

      // Persistent invalid_blocks falls back to text-only while keeping custom bot identity
      let fallbackBody: any = null;
      const persistErrFetch = (async (url: any, init: any) => {
        const u = String(url);
        if (u.endsWith('/files.getUploadURLExternal')) {
          return Response.json({ ok: true, upload_url: 'https://files.slack.test/u2', file_id: 'F100' });
        }
        if (u === 'https://files.slack.test/u2') return new Response('OK', { status: 200 });
        if (u.endsWith('/files.completeUploadExternal')) {
          return Response.json({ ok: true, files: [{ id: 'F100' }] });
        }
        if (u.endsWith('/chat.postMessage')) {
          const body = JSON.parse(String(init.body));
          if (body.blocks.some((b: any) => b.type === 'image')) {
            return Response.json({
              ok: false,
              error: 'invalid_blocks',
              response_metadata: { messages: ['invalid slack_file'] },
            });
          }
          fallbackBody = body;
          return Response.json({ ok: true, ts: '1.3', channel: 'C_FALLBACK' });
        }
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch;

      const fb = await sendSlackDailyReport(db, {
        channelId: 'C_FALLBACK',
        attachImage: true,
        botUsername: 'ASX Custom',
        now,
        fetchImpl: persistErrFetch,
        fileRetryDelaysMs: [1],
      });
      expect(fb.ok).toBe(true);
      expect(fb.imageAttached).toBe(false);
      expect(fb.warning).toContain('invalid slack_file');
      expect(fallbackBody?.username).toBe('ASX Custom');

      // Non-block errors (e.g. channel_not_found) fail immediately without text-only fallback
      let nonBlockPosts = 0;
      const chanErrFetch = (async (url: any) => {
        const u = String(url);
        if (u.endsWith('/files.getUploadURLExternal')) {
          return Response.json({ ok: true, upload_url: 'https://files.slack.test/u3', file_id: 'F101' });
        }
        if (u === 'https://files.slack.test/u3') return new Response('OK', { status: 200 });
        if (u.endsWith('/files.completeUploadExternal')) {
          return Response.json({ ok: true, files: [{ id: 'F101' }] });
        }
        if (u.endsWith('/chat.postMessage')) {
          nonBlockPosts++;
          return Response.json({ ok: false, error: 'channel_not_found' });
        }
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch;

      const chFail = await sendSlackDailyReport(db, {
        channelId: 'C_BAD',
        attachImage: true,
        now,
        fetchImpl: chanErrFetch,
        fileRetryDelaysMs: [1],
      });
      expect(chFail.ok).toBe(false);
      expect(chFail.error).toContain('channel_not_found');
      expect(nonBlockPosts).toBe(1);
    } finally {
      db.close();
    }
  });
});
