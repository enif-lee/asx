import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  completeGoogleOAuth,
  listGoogleCalendars,
  startGoogleOAuth,
  syncCalendarResetEvents,
} from '../integrations/google-calendar.js';
import {
  buildDailyReportPayload,
  listSlackChannels,
  sendSlackDailyReport,
  testSlackAuth,
} from '../integrations/slack-report.js';
import { getLiveProfilePids, getRunningAgyPids } from '../platform/process.js';
import { getAdapterForAccount } from '../providers/index.js';
import {
  getActiveAccountName,
  loadAccountsFile,
  removeAccount,
  updateAccount,
  type AccountRecord,
} from '../store/accounts.js';
import {
  clearGoogleOAuthClient,
  getSanitizedIntegrations,
  removeGoogleAccount,
  setGoogleOAuthClient,
  setSlackBotToken,
} from '../store/integrations.js';
import { getProfileDir } from '../store/paths.js';
import { deleteAccountFromSettings, loadSettings, updateSettings, type SlackChartEstimate } from '../store/settings.js';
import { readUsageHistory, type StatsDb } from '../store/sqlite.js';
import type { EstimateMode } from '../ui/usage-chart.js';
import { renderChartPng } from '../ui/usage-chart-pixel.js';
import { representativeWindow } from '../usage-pace.js';
import { nextRefreshAt, type UsagePoller } from './poller.js';
import type { TranscriptIndexer } from './transcript-indexer.js';

export interface DaemonServerOptions {
  port?: number;
  db: StatsDb;
  poller: UsagePoller;
  indexer: TranscriptIndexer;
  dashboardDistDir?: string;
  scheduleCalendarSync?: () => void;
}

function resolveDashboardDistDir(explicit?: string): string | null {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'dashboard'),
    path.resolve(here, '../dist/dashboard'),
    path.resolve(here, '../../dist/dashboard'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return null;
}

function resolveAsxIconPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../docs/assets/asx-icon.png'),
    path.resolve(here, '../../docs/assets/asx-icon.png'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function activePidsFor(account: AccountRecord, active: Record<string, string>): number[] {
  if (account.kind === 'single_slot' && account.provider === 'agy') {
    return getActiveAccountName('agy', active) === account.name ? getRunningAgyPids() : [];
  }
  const dir = account.profileDir ?? getProfileDir(account.provider, account.name);
  return getLiveProfilePids(dir);
}

function sanitizeAccountForApi(account: AccountRecord) {
  const { envConfig, ...rest } = account;
  return {
    ...rest,
    hasApiKey: Boolean(envConfig?.apiKey),
    targetHarness: envConfig?.targetHarness,
    baseUrl: envConfig?.baseUrl,
  };
}

function parseSlackChartEstimate(raw: unknown): SlackChartEstimate | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'off') return 'none';
  if (v === 'worktime') return 'work';
  if (v === 'none' || v === 'linear' || v === 'work' || v === 'simple' || v === 'text') return v;
  return undefined;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function allowedLocalOrigins(port: number): Set<string> {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

function isCrossOriginBrowserRequest(req: Request, port: number): boolean {
  const allowed = allowedLocalOrigins(port);
  const origin = req.headers.get('origin');
  if (origin && !allowed.has(origin)) return true;
  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    return true;
  }
  return false;
}

function oauthCallbackHtml(
  ok: boolean,
  message: string,
  targetOrigin: string,
  email?: string,
): Response {
  const safeMsg = escapeHtml(message);
  const payload = safeInlineJson({ type: 'asx-google-oauth', ok, email: email ?? null, message });
  const originLiteral = safeInlineJson(targetOrigin);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>ASX Google Calendar</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; background: #14161d; color: #e5e7eb; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { max-width: 420px; padding: 24px 28px; border-radius: 12px; background: #1e222d; border: 1px solid rgba(255,255,255,0.1); text-align: center; }
    h1 { font-size: 16px; margin: 0 0 8px; color: ${ok ? '#4ade80' : '#f87171'}; }
    p { font-size: 13px; color: #cbd5e1; margin: 0 0 14px; line-height: 1.5; }
    button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; font-size: 12px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${ok ? 'Google Account Connected' : 'Connection Failed'}</h1>
    <p>${safeMsg}</p>
    <button onclick="window.close()">Close Tab</button>
  </div>
  <script>
    try { window.opener && window.opener.postMessage(${payload}, ${originLiteral}); } catch {}
    ${ok ? 'setTimeout(() => { try { window.close(); } catch {} }, 1200);' : ''}
  </script>
</body>
</html>`;
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function startDaemonServer(options: DaemonServerOptions) {
  const port = options.port ?? loadSettings().daemonPort;
  const dashboardDir = resolveDashboardDistDir(options.dashboardDistDir);

  function usageResponse(data: unknown) {
    const response = jsonResponse(data);
    const next = nextRefreshAt(options.db);
    if (next != null) response.headers.set('x-usage-next-refresh-at', String(next));
    return response;
  }

  let boundPort = port;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const pathname = url.pathname;

      // Healthz (compatible with desktop/main.swift: status == "ok" && service == "asx-gateway")
      if (pathname === '/healthz') {
        const { accounts, active } = loadAccountsFile();
        const activeAccounts = accounts
          .filter((a) => activePidsFor(a, active).length > 0)
          .map((a) => ({ account: a.name, provider: a.provider }));
        return jsonResponse({
          ok: true,
          status: 'ok',
          service: 'asx-gateway',
          pid: process.pid,
          version: '2.0.0',
          activity: {
            activeRequests: activeAccounts.length,
            activeAccounts,
            accountResults: {},
          },
        });
      }

      // Accounts list
      if (pathname === '/api/accounts' && req.method === 'GET') {
        const { accounts, active } = loadAccountsFile();
        const rows = accounts.map((a) => {
          const adapter = getAdapterForAccount(a);
          const pids = activePidsFor(a, active);
          return {
            ...sanitizeAccountForApi(a),
            active: getActiveAccountName(a.provider, active) === a.name,
            hasCredential: adapter.hasCredential(a),
            runningPids: pids,
          };
        });
        return jsonResponse({ accounts: rows });
      }

      // Update/delete account
      if (pathname.startsWith('/api/accounts/') && req.method === 'PATCH') {
        const name = decodeURIComponent(pathname.slice('/api/accounts/'.length));
        try {
          const body = (await req.json()) as Record<string, any>;
          const updated = updateAccount(name, (rec) => ({
            ...rec,
            disabled: typeof body.disabled === 'boolean' ? body.disabled : rec.disabled,
            priority: typeof body.priority === 'number' ? body.priority : rec.priority,
            label: typeof body.label === 'string' ? body.label : rec.label,
          }));
          return jsonResponse({ account: sanitizeAccountForApi(updated) });
        } catch (err: any) {
          return jsonResponse({ error: err?.message ?? 'Update failed' }, 400);
        }
      }

      if (pathname.startsWith('/api/accounts/') && req.method === 'DELETE') {
        const name = decodeURIComponent(pathname.slice('/api/accounts/'.length));
        const { accounts, active } = loadAccountsFile();
        const existing = accounts.find((a) => a.name === name);
        if (!existing) return jsonResponse({ error: 'Not found' }, 404);
        const pids = activePidsFor(existing, active);
        if (pids.length > 0) {
          return jsonResponse(
            { error: `Account "${name}" has running process(es): ${pids.join(', ')}` },
            409,
          );
        }
        const removed = removeAccount(name);
        if (!removed) return jsonResponse({ error: 'Not found' }, 404);
        getAdapterForAccount(removed).cleanup?.(removed);
        deleteAccountFromSettings(name);
        options.db.deleteAccountData(name);
        return jsonResponse({ ok: true });
      }

      // Usage snapshot (compatible with desktop/main.swift: UsageRow[])
      if (pathname === '/api/usage' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        if (force) {
          await options.poller.pollAll(true);
        }
        const { accounts, active } = loadAccountsFile();
        const now = Date.now();
        const order = loadSettings().dashboard.accountOrder;
        const rank = new Map(order.map((name, i) => [name, i]));
        accounts.sort((a, b) => (rank.get(a.name) ?? order.length) - (rank.get(b.name) ?? order.length));
        const rows = accounts.map((a) => {
          const quotas = options.db.getQuotas(a.name);
          const poll = options.db.getPollState(a.name);
          const pids = activePidsFor(a, active);
          return {
            accountName: a.name,
            provider: a.provider,
            label: a.label ?? a.identity?.email ?? '',
            active: getActiveAccountName(a.provider, active) === a.name,
            disabled: Boolean(a.disabled),
            busy: pids.length > 0,
            runningPids: pids,
            headline: representativeWindow(quotas, now),
            windows: quotas.map((q) => ({
              windowLabel: q.windowLabel,
              usedPct: q.usedPct,
              resetsAt: q.resetsAt,
              windowStart: q.windowStart,
            })),
            resets: poll?.resets ?? null,
            error: poll?.lastError ?? null,
            fetchedAt: quotas[0]?.fetchedAt ?? null,
          };
        });
        return usageResponse(rows);
      }

      if (pathname === '/api/usage/chart.png' && req.method === 'GET') {
        const now = Date.now();
        const parseIntParam = (key: string, fallback: number, min: number, max: number) => {
          const raw = url.searchParams.get(key)?.trim();
          if (!raw) return fallback;
          const n = Number(raw);
          return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
        };
        const hours = parseIntParam('hours', 48, 1, 168);
        const from = now - hours * 3_600_000;
        const cols = parseIntParam('cols', 100, 40, 160);
        const rows = parseIntParam('rows', 15, 11, 41);
        const windowLabel = url.searchParams.get('window')?.trim() || undefined;
        const estRaw = url.searchParams.get('estimate')?.trim().toLowerCase();
        const estimate: EstimateMode | undefined =
          estRaw === 'linear'
            ? 'linear'
            : estRaw === 'work' || estRaw === 'worktime'
              ? 'work'
              : estRaw === 'simple'
                ? 'simple'
                : estRaw === 'text'
                  ? 'text'
                  : undefined;
        const showValues = url.searchParams.get('values') !== '0';

        const requestedAccounts = url.searchParams
          .getAll('account')
          .flatMap((v) => v.split(','))
          .map((s) => s.trim())
          .filter(Boolean);
        const activeAccountNames = requestedAccounts.length
          ? requestedAccounts
          : loadAccountsFile().accounts.filter((a) => !a.disabled).map((a) => a.name);

        const points = readUsageHistory(options.db.db, {
          from,
          to: now,
          accounts: activeAccountNames,
          includeLatestQuotas: true,
        });
        const rendered = renderChartPng(points, from, now, cols, rows, {
          window: windowLabel,
          showValues,
          estimate,
        });
        if (!rendered) {
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
        }
        return new Response(new Uint8Array(rendered.png), {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'cache-control': 'no-store',
          },
        });
      }

      if (pathname === '/api/usage/refresh' && req.method === 'POST') {
        const splitParams = (key: string) =>
          url.searchParams.getAll(key).flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
        const accounts = splitParams('account');
        const providers = splitParams('provider');
        if ((url.searchParams.has('account') && !accounts.length) || (url.searchParams.has('provider') && !providers.length)) {
          return jsonResponse({ error: 'Empty account or provider filter' }, 400);
        }
        const outcomes = await options.poller.pollAll(url.searchParams.get('due') !== '1', {
          ...(accounts.length ? { accounts } : {}),
          ...(providers.length ? { providers } : {}),
        });
        return usageResponse({ ok: true, outcomes });
      }

      // Settings (compatible with desktop/main.swift menubar.accounts)
      if (pathname === '/api/settings' && req.method === 'GET') {
        return jsonResponse(loadSettings());
      }

      if ((pathname === '/api/settings' && (req.method === 'PUT' || req.method === 'PATCH'))) {
        try {
          const patch = (await req.json()) as Record<string, any>;
          if ((patch.automations?.calendarSync || 'systemSessions' in patch || 'sessions' in patch)
            && isCrossOriginBrowserRequest(req, boundPort)) {
            return jsonResponse({ error: 'Cross-origin request rejected' }, 403);
          }
          const next = updateSettings(patch);
          if (patch.systemSessions === false) options.db.clearSystemSessions();
          if (patch.automations?.calendarSync) options.scheduleCalendarSync?.();
          return jsonResponse(next);
        } catch (err: any) {
          const msg =
            (Array.isArray(err?.issues) && err.issues[0]?.message) ||
            err?.message ||
            'Invalid settings';
          return jsonResponse({ error: msg }, 400);
        }
      }

      // Stats API (from bun:sqlite)
      if (pathname === '/api/stats' && req.method === 'GET') {
        return jsonResponse({
          counters: options.db.getCounters(),
          quotas: options.db.getQuotas(),
        });
      }

      if (pathname === '/api/stats/summary' && req.method === 'GET') {
        const days = Number.parseInt(url.searchParams.get('days') ?? '7', 10) || 7;
        const account = url.searchParams.get('account') || undefined;
        const provider = url.searchParams.get('provider') || undefined;
        return jsonResponse(options.db.getStatsSummary(days, { account, provider }));
      }

      if (pathname === '/api/stats/tokens' && req.method === 'GET') {
        return jsonResponse(options.db.getAccountTokenWindows());
      }

      if (pathname === '/api/stats/requests' && req.method === 'GET') {
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50;
        const account = url.searchParams.get('account') || undefined;
        const provider = url.searchParams.get('provider') || undefined;
        const model = url.searchParams.get('model') || undefined;
        return jsonResponse({
          requests: options.db.getRecentRequests({ limit, account, provider, model }),
        });
      }

      // Unified Session Search API (FTS5)
      if (pathname === '/api/sessions' && req.method === 'GET') {
        if (isCrossOriginBrowserRequest(req, boundPort)) return jsonResponse({ error: 'Cross-origin request rejected' }, 403);
        if (url.searchParams.get('reindex') === '1') {
          options.indexer.scanAll();
        }
        const query = url.searchParams.get('q') || undefined;
        const account = url.searchParams.get('account') || undefined;
        const provider = url.searchParams.get('provider') || undefined;
        const project = url.searchParams.get('project') || undefined;
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '30', 10) || 30;
        const sessions = options.db.searchSessions({ query, account, provider, project, limit });
        return jsonResponse({ sessions });
      }

      // Reject cross-origin browser requests to integration/automation mutation endpoints
      if (
        req.method !== 'GET' &&
        (pathname.startsWith('/api/integrations/') || pathname.startsWith('/api/automations/')) &&
        isCrossOriginBrowserRequest(req, boundPort)
      ) {
        return jsonResponse({ error: 'Cross-origin request rejected' }, 403);
      }

      // Integrations & Automations API (Google Calendar + Slack Daily Report)
      if (pathname === '/api/integrations' && req.method === 'GET') {
        try {
          const integrations = getSanitizedIntegrations();
          return jsonResponse({
            ...integrations,
            recentRuns: {
              calendar: options.db.getRecentAutomationRuns('calendar', 8),
              slack: options.db.getRecentAutomationRuns('slack', 8),
            },
            calendarEvents: options.db.listCalendarEvents(25),
          });
        } catch (err: any) {
          return jsonResponse({ error: err?.message ?? 'Failed to load integrations' }, 500);
        }
      }

      if (pathname === '/api/integrations/google/client' && req.method === 'POST') {
        try {
          const body = (await req.json()) as Record<string, any>;
          if (typeof body.filePath === 'string' && body.filePath.trim()) {
            return jsonResponse(
              { error: 'Server-side filePath loading is disabled; upload or paste the JSON contents directly.' },
              400,
            );
          }
          const source: unknown = body.clientJson ?? body;
          const integrations = setGoogleOAuthClient(source);
          return jsonResponse({ ok: true, integrations });
        } catch (err: any) {
          return jsonResponse({ error: err?.message ?? 'Invalid Google OAuth client JSON' }, 400);
        }
      }

      if (pathname === '/api/integrations/google/client' && req.method === 'DELETE') {
        const integrations = clearGoogleOAuthClient();
        return jsonResponse({ ok: true, integrations });
      }

      if (pathname === '/api/integrations/google/auth/start' && req.method === 'POST') {
        try {
          const redirectUri = `http://localhost:${boundPort}/api/integrations/google/callback`;
          const reqOrigin = req.headers.get('origin');
          const allowed = allowedLocalOrigins(boundPort);
          const callerOrigin = reqOrigin && allowed.has(reqOrigin) ? reqOrigin : url.origin;
          const { authUrl } = startGoogleOAuth(redirectUri, callerOrigin);
          return jsonResponse({ ok: true, authUrl });
        } catch (err: any) {
          return jsonResponse({ error: err?.message ?? 'Could not start Google OAuth' }, 400);
        }
      }

      if (pathname === '/api/integrations/google/callback' && req.method === 'GET') {
        const fallbackOrigin = `http://localhost:${boundPort}`;
        const oauthError = url.searchParams.get('error');
        if (oauthError) {
          return oauthCallbackHtml(false, `Google denied authorization: ${oauthError}`, fallbackOrigin);
        }
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        if (!code || !state) {
          return oauthCallbackHtml(false, 'Missing authorization code or state parameter.', fallbackOrigin);
        }
        try {
          const connected = await completeGoogleOAuth(code, state);
          return oauthCallbackHtml(
            true,
            `Connected ${connected.email}. You can return to the ASX dashboard.`,
            connected.callerOrigin,
            connected.email,
          );
        } catch (err: any) {
          return oauthCallbackHtml(false, err?.message ?? 'Token exchange failed', fallbackOrigin);
        }
      }

      if (pathname.startsWith('/api/integrations/google/accounts/') && req.method === 'DELETE') {
        const accountId = decodeURIComponent(pathname.slice('/api/integrations/google/accounts/'.length));
        const integrations = removeGoogleAccount(accountId);
        return jsonResponse({ ok: true, integrations });
      }

      if (pathname === '/api/integrations/google/calendars' && req.method === 'GET') {
        const accountId = url.searchParams.get('account')?.trim();
        if (!accountId) return jsonResponse({ error: 'Missing account query parameter' }, 400);
        try {
          const calendars = await listGoogleCalendars(accountId);
          return jsonResponse({ ok: true, calendars });
        } catch (err: any) {
          return jsonResponse({ error: err?.message ?? 'Failed to fetch calendars' }, 400);
        }
      }

      if (pathname === '/api/automations/calendar/sync' && req.method === 'POST') {
        try {
          const result = await syncCalendarResetEvents(options.db, { force: true });
          return jsonResponse(result, result.ok ? 200 : 207);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message ?? 'Calendar sync failed' }, 500);
        }
      }

      if (pathname === '/api/integrations/slack/token' && req.method === 'POST') {
        try {
          const body = (await req.json()) as Record<string, any>;
          const rawToken = typeof body.botToken === 'string' ? body.botToken.trim() : null;
          let auth = null;
          if (rawToken) {
            setSlackBotToken(rawToken);
            if (body.verify !== false) {
              auth = await testSlackAuth().catch((err: any) => ({ ok: false, error: err?.message ?? String(err) }));
            }
          } else {
            setSlackBotToken(null);
          }
          return jsonResponse({ ok: true, integrations: getSanitizedIntegrations(), auth });
        } catch (err: any) {
          return jsonResponse({ error: err?.message ?? 'Failed to save Slack token' }, 400);
        }
      }

      if (pathname === '/api/integrations/slack/test' && req.method === 'POST') {
        try {
          const auth = await testSlackAuth();
          return jsonResponse({ ok: auth.ok, auth, integrations: getSanitizedIntegrations() }, auth.ok ? 200 : 400);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message ?? 'Slack auth test failed' }, 400);
        }
      }

      if (pathname === '/api/integrations/slack/channels' && req.method === 'GET') {
        try {
          const channels = await listSlackChannels();
          return jsonResponse({ ok: true, channels });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message ?? 'Failed to list Slack channels' }, 400);
        }
      }

      if (pathname === '/api/integrations/slack/asx-icon.png' && req.method === 'GET') {
        const iconPath = resolveAsxIconPath();
        if (!iconPath) return jsonResponse({ error: 'ASX icon asset not found' }, 404);
        const headers: Record<string, string> = {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=3600',
        };
        if (url.searchParams.get('download') === '1') {
          headers['content-disposition'] = 'attachment; filename="asx-icon.png"';
        }
        return new Response(Bun.file(iconPath), { status: 200, headers });
      }

      if (pathname === '/api/automations/slack/preview' && req.method === 'GET') {
        const payload = buildDailyReportPayload(options.db, { attachImage: false });
        return jsonResponse({ ok: true, preview: payload.preview });
      }

      if (pathname === '/api/automations/slack/preview-chart' && req.method === 'GET') {
        const rawHours = url.searchParams.get('hours')?.trim();
        const parsedHours = rawHours ? Number(rawHours) : undefined;
        const chartEstimate = parseSlackChartEstimate(url.searchParams.get('estimate'));
        const hasAccountsParam = url.searchParams.has('accounts');
        const rawAccounts = hasAccountsParam
          ? url.searchParams
              .getAll('accounts')
              .flatMap((v) => v.split(','))
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const payload = buildDailyReportPayload(options.db, {
          attachImage: true,
          ...(parsedHours !== undefined && Number.isFinite(parsedHours) ? { chartRangeHours: parsedHours } : {}),
          ...(chartEstimate !== undefined ? { chartEstimate } : {}),
          ...(hasAccountsParam ? { accounts: rawAccounts!.length ? rawAccounts : null } : {}),
        });
        if (!payload.chartPng) {
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
        }
        return new Response(new Uint8Array(payload.chartPng), {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'cache-control': 'no-store',
          },
        });
      }

      if (pathname === '/api/automations/slack/send' && req.method === 'POST') {
        try {
          const body = ((await req.json().catch(() => ({}))) ?? {}) as Record<string, any>;
          const rawRange = typeof body.chartRangeHours === 'number' && Number.isFinite(body.chartRangeHours)
            ? Math.min(168, Math.max(1, Math.round(body.chartRangeHours)))
            : undefined;
          const rawEstimateInput = body.chartEstimate ?? body.estimate;
          let rawEstimate: SlackChartEstimate | undefined;
          const hasEstimateInput =
            rawEstimateInput !== undefined &&
            rawEstimateInput !== null &&
            !(typeof rawEstimateInput === 'string' && !rawEstimateInput.trim());
          if (hasEstimateInput) {
            rawEstimate = parseSlackChartEstimate(rawEstimateInput);
            if (!rawEstimate) {
              return jsonResponse(
                { ok: false, error: 'Invalid chartEstimate (expected none, linear, work, simple, or text)' },
                400,
              );
            }
          }
          const rawAccounts = body.accounts === null
            ? null
            : Array.isArray(body.accounts)
              ? body.accounts.filter((a: unknown): a is string => typeof a === 'string' && a.trim().length > 0)
              : undefined;
          const result = await sendSlackDailyReport(options.db, {
            ...(typeof body.channelId === 'string' && body.channelId.trim() ? { channelId: body.channelId.trim() } : {}),
            ...(typeof body.attachImage === 'boolean' ? { attachImage: body.attachImage } : {}),
            ...(rawRange !== undefined ? { chartRangeHours: rawRange } : {}),
            ...(rawEstimate !== undefined ? { chartEstimate: rawEstimate } : {}),
            ...(rawAccounts !== undefined ? { accounts: rawAccounts } : {}),
          });
          return jsonResponse(result, result.ok ? 200 : 400);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message ?? 'Failed to send Slack report' }, 500);
        }
      }

      // Dashboard static assets
      if (dashboardDir && (pathname === '/' || pathname === '/dashboard' || pathname.startsWith('/dashboard/'))) {
        // The v2 daemon has no legacy gateway admin API. Keep old bookmarks useful.
        if (pathname === '/' || pathname === '/dashboard') {
          return Response.redirect(`${url.origin}/dashboard/${url.search}`, 302);
        }
        if (/^\/dashboard\/admin(\/|$)/.test(pathname)) {
          return Response.redirect(`${url.origin}/dashboard/`, 302);
        }
        const rel = pathname.replace(/^\/dashboard\/?/, '') || 'index.html';
        const safeRel = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
        const filePath = path.join(dashboardDir, safeRel);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          return new Response(Bun.file(filePath));
        }
        if (safeRel.startsWith('assets/') || path.extname(safeRel) !== '') {
          return jsonResponse({ error: 'Not found' }, 404);
        }
        const fallback = path.join(dashboardDir, 'index.html');
        if (fs.existsSync(fallback)) {
          return new Response(Bun.file(fallback));
        }
      }

      return jsonResponse({ error: 'Not found' }, 404);
    },
  });

  boundPort = server.port ?? port;
  return server;
}
