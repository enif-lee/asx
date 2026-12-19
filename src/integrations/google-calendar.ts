import crypto from 'node:crypto';
import { listAccounts, type AccountRecord } from '../store/accounts.js';
import {
  loadIntegrations,
  updateGoogleAccountTokens,
  upsertGoogleAccount,
  type GoogleConnectedAccount,
  type GoogleOAuthClient,
} from '../store/integrations.js';
import {
  DEFAULT_CALENDAR_TITLE_TEMPLATE,
  loadSettings,
  type CalendarRule,
} from '../store/settings.js';
import type { CalendarEventRow, StatsDb } from '../store/sqlite.js';

export const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_USERINFO_API = 'https://www.googleapis.com/oauth2/v2/userinfo';
const OAUTH_STATE_TTL_MS = 10 * 60_000;
const RESET_JITTER_TOLERANCE_MS = 5 * 60_000;

export interface GoogleCalendarSummary {
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
  timeZone?: string;
}

export interface CalendarSyncResult {
  ok: boolean;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  errors: string[];
}

export interface CalendarTitleVars {
  identity: string;
  email: string;
  account: string;
  provider: string;
  label: string;
  remaining: number;
}

interface PendingOAuthState {
  verifier: string;
  redirectUri: string;
  callerOrigin: string;
  createdAt: number;
}

const pendingStates = new Map<string, PendingOAuthState>();
const inflightRefreshes = new Map<string, Promise<string>>();

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pruneExpiredStates(now = Date.now()): void {
  for (const [k, v] of pendingStates) {
    if (now - v.createdAt > OAUTH_STATE_TTL_MS) pendingStates.delete(k);
  }
}

/**
 * Prefer the account's email address over its local profile name when rendering
 * Google Calendar event titles.
 */
export function resolveAccountIdentity(account: Pick<AccountRecord, 'name' | 'label' | 'identity'>): {
  identity: string;
  email: string;
} {
  const rawEmail = account.identity?.email?.trim();
  if (rawEmail) return { identity: rawEmail, email: rawEmail };
  const labelEmail = account.label?.trim();
  if (labelEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(labelEmail)) {
    return { identity: labelEmail, email: labelEmail };
  }
  return { identity: account.name, email: account.name };
}

/**
 * Render a user-configured Google Calendar event title template.
 * Supported variables: `{{identity}}`, `{{email}}`, `{{account}}`, `{{provider}}`, `{{label}}`, `{{remaining}}`.
 * Does NOT inject `[asx]` unless explicitly included in the template.
 */
export function renderCalendarTitle(template: string | undefined, vars: CalendarTitleVars): string {
  const apply = (tpl: string) =>
    tpl
      .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
        switch (key.toLowerCase()) {
          case 'identity':
            return vars.identity;
          case 'email':
            return vars.email;
          case 'account':
            return vars.account;
          case 'provider':
            return vars.provider;
          case 'label':
            return vars.label;
          case 'remaining':
            return String(vars.remaining);
          default:
            return match;
        }
      })
      .replace(/\s+/g, ' ')
      .trim();

  const raw = template?.trim() || DEFAULT_CALENDAR_TITLE_TEMPLATE;
  const rendered = apply(raw);
  return rendered || apply(DEFAULT_CALENDAR_TITLE_TEMPLATE);
}

export function startGoogleOAuth(
  redirectUri: string,
  callerOrigin?: string,
): { authUrl: string; state: string } {
  const { google } = loadIntegrations();
  if (!google.client) {
    throw new Error('Google OAuth client JSON is not configured');
  }
  pruneExpiredStates();
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  const state = crypto.randomBytes(16).toString('hex');
  const fallbackOrigin = new URL(redirectUri).origin;
  pendingStates.set(state, {
    verifier,
    redirectUri,
    callerOrigin: callerOrigin || fallbackOrigin,
    createdAt: Date.now(),
  });

  const url = new URL(google.client.authUri);
  url.searchParams.set('client_id', google.client.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_CALENDAR_SCOPES);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent select_account');
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);

  return { authUrl: url.toString(), state };
}

export async function completeGoogleOAuth(
  code: string,
  state: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; email: string; scope: string; callerOrigin: string }> {
  pruneExpiredStates();
  const pending = pendingStates.get(state);
  if (!pending) {
    throw new Error('Invalid or expired OAuth state. Please start the connection again.');
  }
  pendingStates.delete(state);

  const { google } = loadIntegrations();
  const client = google.client;
  if (!client) {
    throw new Error('Google OAuth client JSON is not configured');
  }

  const tokenRes = await fetchImpl(client.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: pending.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: pending.verifier,
    }),
  });
  const tokenJson = (await tokenRes.json().catch(() => ({}))) as Record<string, any>;
  if (!tokenRes.ok || typeof tokenJson.access_token !== 'string') {
    const errText = tokenJson.error_description || tokenJson.error || `HTTP ${tokenRes.status}`;
    throw new Error(`Google token exchange failed: ${errText}`);
  }

  const accessToken = tokenJson.access_token;
  const expiresIn = typeof tokenJson.expires_in === 'number' ? tokenJson.expires_in : 3600;
  const scope = typeof tokenJson.scope === 'string' ? tokenJson.scope : GOOGLE_CALENDAR_SCOPES;

  const userRes = await fetchImpl(GOOGLE_USERINFO_API, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const userJson = (await userRes.json().catch(() => ({}))) as Record<string, any>;
  if (!userRes.ok || typeof userJson.email !== 'string' || !userJson.email.trim()) {
    throw new Error(`Failed to fetch Google user email (HTTP ${userRes.status})`);
  }
  const email = userJson.email.trim().toLowerCase();

  // Reuse prior refresh token if Google omitted refresh_token on re-consent
  const existing = google.accounts.find((a) => a.id === email);
  const refreshToken =
    typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token
      ? tokenJson.refresh_token
      : existing?.refreshToken;
  if (!refreshToken) {
    throw new Error('Google did not return a refresh_token. Revoke app access and connect again.');
  }

  upsertGoogleAccount({
    id: email,
    email,
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    scope,
    connectedAt: Date.now(),
  });

  return { id: email, email, scope, callerOrigin: pending.callerOrigin };
}

async function refreshGoogleToken(
  client: GoogleOAuthClient,
  account: GoogleConnectedAccount,
  fetchImpl: typeof fetch,
): Promise<string> {
  const res = await fetchImpl(client.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: account.refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || typeof json.access_token !== 'string') {
    const detail = json.error_description || json.error || `HTTP ${res.status}`;
    throw new Error(`Google token refresh failed for ${account.email}: ${detail}`);
  }
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 3600;
  updateGoogleAccountTokens(account.id, {
    accessToken: json.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
    ...(typeof json.refresh_token === 'string' && json.refresh_token ? { refreshToken: json.refresh_token } : {}),
    ...(typeof json.scope === 'string' && json.scope ? { scope: json.scope } : {}),
  });
  return json.access_token;
}

export async function getValidGoogleAccessToken(
  accountId: string,
  opts: { forceRefresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { google } = loadIntegrations();
  const client = google.client;
  if (!client) throw new Error('Google OAuth client is not configured');
  const account = google.accounts.find((a) => a.id === accountId);
  if (!account) throw new Error(`Google account "${accountId}" is not connected`);

  if (!opts.forceRefresh && account.expiresAt - Date.now() > 60_000) {
    return account.accessToken;
  }

  const inflight = inflightRefreshes.get(accountId);
  if (inflight) return inflight;

  const task = refreshGoogleToken(client, account, fetchImpl).finally(() => {
    inflightRefreshes.delete(accountId);
  });
  inflightRefreshes.set(accountId, task);
  return task;
}

async function googleApiFetch(
  accountId: string,
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  let token = await getValidGoogleAccessToken(accountId, { fetchImpl });
  const doReq = (accessToken: string) =>
    fetchImpl(url, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${accessToken}`,
      },
    });
  let res = await doReq(token);
  if (res.status === 401) {
    token = await getValidGoogleAccessToken(accountId, { forceRefresh: true, fetchImpl });
    res = await doReq(token);
  }
  return res;
}

export async function listGoogleCalendars(
  accountId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GoogleCalendarSummary[]> {
  const url = `${GOOGLE_CALENDAR_API}/users/me/calendarList?minAccessRole=writer&maxResults=100`;
  const res = await googleApiFetch(accountId, url, { method: 'GET' }, fetchImpl);
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const msg = json?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Failed to list calendars for ${accountId}: ${msg}`);
  }
  const items = Array.isArray(json.items) ? json.items : [];
  const calendars: GoogleCalendarSummary[] = items
    .filter((c: any) => typeof c?.id === 'string')
    .map((c: any) => ({
      id: c.id as string,
      summary: String(c.summaryOverride || c.summary || c.id),
      primary: Boolean(c.primary),
      accessRole: String(c.accessRole || 'writer'),
      ...(typeof c.timeZone === 'string' ? { timeZone: c.timeZone } : {}),
    }));
  calendars.sort((a, b) => Number(b.primary) - Number(a.primary) || a.summary.localeCompare(b.summary));
  return calendars;
}

function couponStorageKey(label: string): string {
  return `coupon:${label}`;
}

function buildCouponExpiryEventBody(params: {
  rule: CalendarRule;
  account: AccountRecord;
  label: string;
  remaining: number;
  expiresAtMs: number;
  durationMinutes: number;
  titleTemplate: string;
}) {
  const { identity, email } = resolveAccountIdentity(params.account);
  const summary = renderCalendarTitle(params.titleTemplate, {
    identity,
    email,
    account: params.account.name,
    provider: params.account.provider,
    label: params.label,
    remaining: params.remaining,
  });
  const startIso = new Date(params.expiresAtMs).toISOString();
  const endIso = new Date(params.expiresAtMs + params.durationMinutes * 60_000).toISOString();
  const body = {
    summary,
    description: [
      `Reset coupon expiration`,
      `Account: ${identity}${identity !== params.account.name ? ` (profile: ${params.account.name})` : ''} [${params.account.provider}]`,
      `Coupon: ${params.label}`,
      `Remaining: ${params.remaining}`,
      `Expires at: ${startIso}`,
    ].join('\n'),
    start: { dateTime: startIso },
    end: { dateTime: endIso },
    transparency: 'transparent',
    extendedProperties: {
      private: {
        asxManaged: '1',
        asxKind: 'reset_coupon',
        asxRuleId: params.rule.id,
        asxAccount: params.account.name,
        asxCouponLabel: params.label,
      },
    },
  };
  const fingerprint = `${summary}\0${params.remaining}\0${params.durationMinutes}`;
  return { body, fingerprint };
}

async function findRemoteDuplicateCouponEvent(
  googleAccountId: string,
  calendarId: string,
  accountName: string,
  couponLabel: string,
  expiresAtMs: number,
  fetchImpl: typeof fetch,
): Promise<{ id: string; startMs: number | null; summary: string | null } | null> {
  const url = new URL(`${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events`);
  url.searchParams.set('singleEvents', 'true');
  url.searchParams.set('timeMin', new Date(expiresAtMs - RESET_JITTER_TOLERANCE_MS).toISOString());
  url.searchParams.set('timeMax', new Date(expiresAtMs + RESET_JITTER_TOLERANCE_MS + 1000).toISOString());
  url.searchParams.set('privateExtendedProperty', 'asxKind=reset_coupon');
  do {
    const res = await googleApiFetch(googleAccountId, url.toString(), { method: 'GET' }, fetchImpl);
    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as Record<string, any>;
      throw new Error(errJson?.error?.message || `Failed to query existing events (HTTP ${res.status})`);
    }
    const json = (await res.json()) as Record<string, any>;
    for (const ev of json.items ?? []) {
      const props = ev?.extendedProperties?.private;
      if (!ev?.id || ev.status === 'cancelled' || props?.asxManaged !== '1' ||
          props.asxKind !== 'reset_coupon' || props.asxAccount !== accountName ||
          props.asxCouponLabel !== couponLabel) continue;
      const startMs = Date.parse(ev.start?.dateTime);
      if (!Number.isFinite(startMs) || Math.abs(startMs - expiresAtMs) > RESET_JITTER_TOLERANCE_MS) continue;
      return { id: String(ev.id), startMs, summary: ev.summary ?? null };
    }
    if (!json.nextPageToken) break;
    url.searchParams.set('pageToken', json.nextPageToken);
  } while (true);
  return null;
}

let syncQueueTail: Promise<unknown> = Promise.resolve();

/**
 * Synchronize active reset-coupon (`poll_state.resets`) expiration dates to Google Calendar.
 * Regular rolling quota resets (5h / 7d) are NOT registered.
 */
export async function syncCalendarResetEvents(
  db: StatsDb,
  options: {
    force?: boolean;
    accountName?: string;
    now?: number;
    fetchImpl?: typeof fetch;
    recordRun?: boolean;
  } = {},
): Promise<CalendarSyncResult> {
  const run = syncQueueTail.catch(() => {}).then(() => runCalendarSyncInternal(db, options));
  syncQueueTail = run;
  return run;
}

async function runCalendarSyncInternal(
  db: StatsDb,
  options: {
    force?: boolean;
    accountName?: string;
    now?: number;
    fetchImpl?: typeof fetch;
    recordRun?: boolean;
  },
): Promise<CalendarSyncResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now();
  const settings = loadSettings().automations.calendarSync;
  const out: CalendarSyncResult = { ok: true, created: 0, updated: 0, deleted: 0, skipped: 0, errors: [] };

  if (!settings.enabled && !options.force) {
    return out;
  }

  // A forced sync may run with missing/invalid settings (which load as disabled defaults).
  if (!settings.enabled && settings.rules.length === 0) return out;

  // A primary calendar can be stored as either "primary" or the connected email.
  const destination = (r: CalendarRule | CalendarEventRow) =>
    r.calendarId === 'primary' ? r.googleAccountId : r.calendarId;
  const targetKey = (r: CalendarRule | CalendarEventRow, name: string) =>
    JSON.stringify([destination(r), name]);
  const targets = new Map<string, { rule: CalendarRule; account: AccountRecord }>();
  const accounts = listAccounts().filter((a) => !a.disabled);
  const connected = new Set(loadIntegrations().google.accounts.map((a) => a.id));
  for (const rule of settings.rules) {
    if (!rule.enabled) continue;
    for (const account of accounts) {
      if (options.accountName && options.accountName !== account.name) continue;
      if (rule.asxAccount !== '*' && rule.asxAccount !== account.name) continue;
      const key = targetKey(rule, account.name);
      const current = targets.get(key);
      if (!current || (!connected.has(current.rule.googleAccountId) && connected.has(rule.googleAccountId))) {
        targets.set(key, { rule, account });
      }
    }
  }

  async function removeEvent(row: CalendarEventRow) {
    const url = `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(row.calendarId)}/events/${encodeURIComponent(row.eventId)}`;
    const res = await googleApiFetch(row.googleAccountId, url, { method: 'DELETE' }, fetchImpl);
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      throw new Error(`DELETE HTTP ${res.status}`);
    }
    db.deleteCalendarEventRow(row.ruleId, row.accountName, row.windowLabel, row.resetsAtMs);
    out.deleted++;
  }

  // Reconcile old destinations before writing new rows: the primary key omits calendar_id.
  const tracked = new Map<string, CalendarEventRow[]>();
  const blocked = new Set<string>();
  const ruleKey = (ruleId: string, accountName: string) => JSON.stringify([ruleId, accountName]);
  const moves: { row: CalendarEventRow; rule: CalendarRule }[] = [];
  for (const row of db.listFutureCouponEvents(now)) {
    if (options.accountName && options.accountName !== row.accountName) continue;
    const key = targetKey(row, row.accountName);
    const owner = targets.get(key)?.rule;
    // Preserve paused rules and temporarily unavailable accounts.
    if (!owner && settings.rules.some((r) => r.id === row.ruleId && destination(r) === destination(row) &&
        (r.asxAccount === '*' || r.asxAccount === row.accountName))) continue;
    const rows = tracked.get(key) ?? [];
    if (rows.some((r) => r.eventId === row.eventId)) {
      db.deleteCalendarEventRow(row.ruleId, row.accountName, row.windowLabel, row.resetsAtMs);
      continue;
    }
    if (!owner || rows.some((r) => r.windowLabel === row.windowLabel && r.resetsAtMs === row.resetsAtMs)) {
      try {
        await removeEvent(row);
      } catch (err: any) {
        // Retry on the next sync without overwriting the old event ID.
        blocked.add(ruleKey(row.ruleId, row.accountName));
        out.ok = false;
        out.errors.push(`${row.accountName} (${row.windowLabel}): ${err.message}`);
      }
      continue;
    }
    rows.push(row);
    tracked.set(key, rows);
    if (row.ruleId !== owner.id || row.googleAccountId !== owner.googleAccountId || row.calendarId !== owner.calendarId) {
      moves.push({ row, rule: owner });
    }
  }
  // A failed delete reserves its old rule/account key. Defer transfers into that
  // key (and their dependents) without stopping independent calendars.
  if (moves.length) {
    let previousSize;
    do {
      previousSize = blocked.size;
      for (const { row, rule } of moves) {
        if (blocked.has(ruleKey(rule.id, row.accountName))) blocked.add(ruleKey(row.ruleId, row.accountName));
      }
    } while (blocked.size !== previousSize);
    const ready = moves.filter(({ row, rule }) => !blocked.has(ruleKey(rule.id, row.accountName)));
    // Remove old keys first so two rules can swap calendars.
    db.db.transaction(() => {
      for (const { row } of ready) db.deleteCalendarEventRow(row.ruleId, row.accountName, row.windowLabel, row.resetsAtMs);
      for (const { row, rule } of ready) {
        row.ruleId = rule.id;
        row.googleAccountId = rule.googleAccountId;
        row.calendarId = rule.calendarId;
        db.upsertCalendarEvent(row);
      }
    })();
  }

  for (const [key, { rule, account }] of targets) {
    if (blocked.has(ruleKey(rule.id, account.name))) continue;
    const calEnc = encodeURIComponent(rule.calendarId);
    const target = { googleAccountId: rule.googleAccountId, calendarId: rule.calendarId };
    const poll = db.getPollState(account.name);
    if (!poll) continue;
    // Preserve previously synced events during transient poll errors when resets are unavailable
    if (poll.resets == null && poll.lastError != null) continue;

    // Aggregate active future reset coupons by (label, roundedMinute)
    const activeByKey = new Map<string, { label: string; remaining: number; expiresAtMs: number; storageKey: string }>();
    for (const coupon of poll.resets ?? []) {
      if (coupon.remaining <= 0 || !coupon.expiresAt || /\(paused\)/i.test(coupon.label)) continue;
      const rawMs = Date.parse(coupon.expiresAt);
      if (!Number.isFinite(rawMs) || rawMs <= now) continue;
      const expiresAtMs = Math.round(rawMs / 60_000) * 60_000;
      const label = coupon.label.trim() || 'reset';
      const storageKey = couponStorageKey(label);
      const dedupKey = `${storageKey}\0${expiresAtMs}`;
      const prev = activeByKey.get(dedupKey);
      if (prev) prev.remaining += coupon.remaining;
      else activeByKey.set(dedupKey, { label, remaining: coupon.remaining, expiresAtMs, storageKey });
    }

    const activeEntries = [...activeByKey.values()];

    // Remove future synced coupon events that are no longer active (e.g. coupons used up)
    for (const stale of tracked.get(key) ?? []) {
      const stillActive = activeEntries.some(
        (a) => a.storageKey === stale.windowLabel && Math.abs(a.expiresAtMs - stale.resetsAtMs) <= RESET_JITTER_TOLERANCE_MS,
      );
      if (stillActive) continue;
      try {
        await removeEvent(stale);
      } catch (err: any) {
        out.ok = false;
        out.errors.push(`${account.name} (${stale.windowLabel}): ${err?.message ?? String(err)}`);
      }
    }

    // Create or update active coupon expiration events
    for (const entry of activeEntries) {
      try {
        const { body, fingerprint } = buildCouponExpiryEventBody({
          rule,
          account,
          label: entry.label,
          remaining: entry.remaining,
          expiresAtMs: entry.expiresAtMs,
          durationMinutes: settings.durationMinutes,
          titleTemplate: settings.titleTemplate,
        });

        const existing = db.findNearbyCalendarEvent(
          rule.id,
          account.name,
          entry.storageKey,
          entry.expiresAtMs,
          RESET_JITTER_TOLERANCE_MS,
          target,
        );

        if (existing && existing.resetsAtMs === entry.expiresAtMs && existing.fingerprint === fingerprint) {
          out.skipped++;
          continue;
        }

        if (existing) {
          const patchUrl = `${GOOGLE_CALENDAR_API}/calendars/${calEnc}/events/${encodeURIComponent(existing.eventId)}`;
          const patchRes = await googleApiFetch(
            rule.googleAccountId,
            patchUrl,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            },
            fetchImpl,
          );
          if (patchRes.ok) {
            db.upsertCalendarEvent(
              {
                ruleId: rule.id,
                accountName: account.name,
                windowLabel: entry.storageKey,
                resetsAtMs: entry.expiresAtMs,
                googleAccountId: rule.googleAccountId,
                calendarId: rule.calendarId,
                eventId: existing.eventId,
                syncedAt: now,
                fingerprint,
              },
              existing.resetsAtMs,
            );
            out.updated++;
            continue;
          }
          if (patchRes.status !== 404 && patchRes.status !== 410) {
            const errJson = (await patchRes.json().catch(() => ({}))) as any;
            throw new Error(errJson?.error?.message || `PATCH HTTP ${patchRes.status}`);
          }
          db.deleteCalendarEventRow(rule.id, account.name, entry.storageKey, existing.resetsAtMs);
        }

        const remote = await findRemoteDuplicateCouponEvent(
          rule.googleAccountId,
          rule.calendarId,
          account.name,
          entry.label,
          entry.expiresAtMs,
          fetchImpl,
        );
        if (remote) {
          const remoteRounded =
            remote.startMs != null ? Math.round(remote.startMs / 60_000) * 60_000 : null;
          if (remoteRounded !== entry.expiresAtMs || remote.summary !== body.summary) {
            const patchUrl = `${GOOGLE_CALENDAR_API}/calendars/${calEnc}/events/${encodeURIComponent(remote.id)}`;
            const patchRes = await googleApiFetch(
              rule.googleAccountId,
              patchUrl,
              {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              },
              fetchImpl,
            );
            if (patchRes.ok) {
              db.upsertCalendarEvent({
                ruleId: rule.id,
                accountName: account.name,
                windowLabel: entry.storageKey,
                resetsAtMs: entry.expiresAtMs,
                googleAccountId: rule.googleAccountId,
                calendarId: rule.calendarId,
                eventId: remote.id,
                syncedAt: now,
                fingerprint,
              });
              out.updated++;
              continue;
            }
            if (patchRes.status !== 404 && patchRes.status !== 410) {
              const errJson = (await patchRes.json().catch(() => ({}))) as any;
              throw new Error(errJson?.error?.message || `PATCH HTTP ${patchRes.status}`);
            }
          } else {
            db.upsertCalendarEvent({
              ruleId: rule.id,
              accountName: account.name,
              windowLabel: entry.storageKey,
              resetsAtMs: entry.expiresAtMs,
              googleAccountId: rule.googleAccountId,
              calendarId: rule.calendarId,
              eventId: remote.id,
              syncedAt: now,
              fingerprint,
            });
            out.skipped++;
            continue;
          }
        }

        const createUrl = `${GOOGLE_CALENDAR_API}/calendars/${calEnc}/events`;
        const createRes = await googleApiFetch(
          rule.googleAccountId,
          createUrl,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
          fetchImpl,
        );
        const createdJson = (await createRes.json().catch(() => ({}))) as Record<string, any>;
        if (!createRes.ok || typeof createdJson.id !== 'string') {
          const msg = createdJson?.error?.message || `POST HTTP ${createRes.status}`;
          throw new Error(msg);
        }
        db.upsertCalendarEvent({
          ruleId: rule.id,
          accountName: account.name,
          windowLabel: entry.storageKey,
          resetsAtMs: entry.expiresAtMs,
          googleAccountId: rule.googleAccountId,
          calendarId: rule.calendarId,
          eventId: createdJson.id,
          syncedAt: now,
          fingerprint,
        });
        out.created++;
      } catch (err: any) {
        out.ok = false;
        out.errors.push(`${account.name} (${entry.label}): ${err?.message ?? String(err)}`);
      }
    }
  }

  if (options.recordRun !== false && (options.force || out.created > 0 || out.updated > 0 || out.deleted > 0 || out.errors.length > 0)) {
    const summary = out.ok
      ? `created ${out.created}, updated ${out.updated}, removed ${out.deleted}, skipped ${out.skipped}`
      : `created ${out.created}, updated ${out.updated}; errors: ${out.errors.slice(0, 3).join(' | ')}`;
    db.recordAutomationRun('calendar', `sync:${new Date(now).toISOString().slice(0, 10)}`, out.ok ? 'ok' : 'error', summary, now);
  }

  return out;
}
