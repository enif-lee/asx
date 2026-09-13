import fs from 'node:fs';
import { createRequire } from 'node:module';
import { addAccount, setActive } from '../storage/account-store.js';
import { getSecret, setSecret } from '../storage/secure-store.js';
import { getCursorAgentVersion, getCursorCliAuthPath, getCursorStateVscdbPath } from '../utils/platform.js';
import { renderUsageBar, formatReset, elapsedFromRange } from '../utils/bar.js';
import { decodeJwtClaims } from '../utils/jwt.js';
import type { ProviderAdapter } from './base.js';

const require = createRequire(import.meta.url);

const P = 'cursor';

export interface CursorNativeAuth {
  accessToken: string;
  refreshToken?: string;
  email?: string;
}

/** Pull a Cursor access token out of a stored credential blob (JSON or raw). */
export function cursorTokenFromCred(cred?: string | null): string {
  const raw = (cred || '').trim();
  if (!raw) return '';
  try {
    const d = JSON.parse(raw);
    return String(
      d?.accessToken || d?.access_token || d?.token || d?.tokens?.access_token || '',
    ).trim();
  } catch {
    return raw;
  }
}

function cellText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return String(v);
}

export function parseCursorAuthRows(rows: Record<string, string>): CursorNativeAuth | null {
  const accessToken = (rows['cursorAuth/accessToken'] || '').trim();
  if (!accessToken) return null;
  const refreshToken = (rows['cursorAuth/refreshToken'] || '').trim() || undefined;
  const email = (rows['cursorAuth/cachedEmail'] || '').trim() || undefined;
  return { accessToken, refreshToken, email };
}

/** Read Cursor desktop JWT from state.vscdb (ItemTable). */
export function readCursorNativeAuth(dbPath = getCursorStateVscdbPath()): CursorNativeAuth | null {
  if (!fs.existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const stmt = db.prepare('SELECT key, value FROM ItemTable WHERE key LIKE ?');
      const rows: Record<string, string> = {};
      for (const row of stmt.all('cursorAuth/%') as Array<{ key: string; value: unknown }>) {
        rows[row.key] = cellText(row.value);
      }
      return parseCursorAuthRows(rows);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function credJson(auth: CursorNativeAuth): string {
  return JSON.stringify({
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    email: auth.email,
  });
}

export function parseCursorCliAuthFile(raw: string): CursorNativeAuth | null {
  try {
    const d = JSON.parse(raw);
    const accessToken = cursorTokenFromCred(raw);
    if (!accessToken) return null;
    return {
      accessToken,
      refreshToken: String(d?.refreshToken || d?.refresh_token || '').trim() || undefined,
      email: String(d?.email || '').trim() || undefined,
    };
  } catch {
    const token = raw.trim();
    return token ? { accessToken: token } : null;
  }
}

export function readCursorCliAuth(filePath = getCursorCliAuthPath()): CursorNativeAuth | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return parseCursorCliAuthFile(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export const CURSOR_USAGE_URL = 'https://cursor.com/api/usage-summary';
export const CURSOR_LOGIN_HINT = 'run: cursor-agent login (or asx login cursor)';
export const CURSOR_DEFAULT_ENDPOINT = 'https://api2.cursor.sh';

export interface CursorSession {
  cookie: string;
  exp: number;
}

/**
 * Build the `WorkosCursorSessionToken` cookie the way the official client does:
 * `<userID>::<accessToken>` with `::` percent-encoded, where userID is the JWT
 * `sub` claim after the final `|`. Returns null when the token is not a usable
 * session JWT.
 */
export function cursorSessionFromToken(token: string): CursorSession | null {
  const t = (token || '').trim();
  if (!t || !t.includes('.')) return null;
  const claims = decodeJwtClaims(t);
  if (!claims) return null;
  const sub = typeof claims.sub === 'string' ? claims.sub : '';
  if (!sub) return null;
  const uid = sub.includes('|') ? sub.split('|').pop()! : sub;
  if (!uid) return null;
  const exp = typeof claims.exp === 'number' ? claims.exp : 0;
  return { cookie: `WorkosCursorSessionToken=${uid}%3A%3A${t}`, exp };
}

export function cursorUserAgent(): string {
  return `cursor-agent/${getCursorAgentVersion()}`;
}

function clampPct(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function pctFromDisplayMessage(msg: unknown): number | null {
  if (typeof msg !== 'string' || !msg) return null;
  const m = msg.match(/(\d+(?:\.\d+)?)\s*%/);
  return m ? clampPct(m[1]) : null;
}

export interface CursorUsageSnapshot {
  planType?: string;
  isUnlimited: boolean;
  totalPct: number | null;
  autoPct: number | null;
  apiPct: number | null;
  onDemandDollars: number | null;
  billingCycleEnd?: string;
  billingCycleStart?: string;
}

/** Pure mapper from a `/api/usage-summary` body to quota percentages. */
export function parseCursorUsageSummary(body: any): CursorUsageSnapshot {
  const plan = body?.individualUsage?.plan || body?.individual_usage?.plan || null;
  let totalPct = clampPct(plan?.totalPercentUsed ?? plan?.total_percent_used);
  let autoPct = clampPct(plan?.autoPercentUsed ?? plan?.auto_percent_used);
  let apiPct = clampPct(plan?.apiPercentUsed ?? plan?.api_percent_used);

  // Team / token-based enterprise contracts expose no `individualUsage.plan`.
  // The same response restates the two pools in English display messages
  // ("You've used N% of your included …") — parse those as a fallback.
  if (totalPct == null && autoPct == null && apiPct == null) {
    const ind = body?.individualUsage || body?.individual_usage || {};
    const autoMsg = ind.autoModelSelectedDisplayMessage || ind.auto_model_selected_display_message;
    const namedMsg = ind.namedModelSelectedDisplayMessage || ind.named_model_selected_display_message;
    autoPct = pctFromDisplayMessage(autoMsg);
    apiPct = pctFromDisplayMessage(namedMsg);
  }

  const indOd = body?.individualUsage?.onDemand || body?.individual_usage?.on_demand || null;
  const teamOd = body?.teamUsage?.onDemand || body?.team_usage?.on_demand || null;
  const indCents = indOd?.enabled === true && typeof indOd?.used === 'number' ? indOd.used : null;
  const teamCents = typeof teamOd?.used === 'number' ? teamOd.used : null;
  const cents = indCents ?? teamCents;
  const onDemandDollars = typeof cents === 'number' ? cents / 100 : null;

  const billingCycleEnd = typeof body?.billingCycleEnd === 'string' ? body.billingCycleEnd
    : typeof body?.billing_cycle_end === 'string' ? body.billing_cycle_end : undefined;
  const billingCycleStart = typeof body?.billingCycleStart === 'string' ? body.billingCycleStart
    : typeof body?.billing_cycle_start === 'string' ? body.billing_cycle_start : undefined;
  const planType = typeof body?.membershipType === 'string' && body.membershipType ? body.membershipType
    : typeof body?.membership_type === 'string' && body.membership_type ? body.membership_type : undefined;

  return {
    planType,
    isUnlimited: body?.isUnlimited === true || body?.is_unlimited === true,
    totalPct, autoPct, apiPct, onDemandDollars,
    billingCycleEnd, billingCycleStart,
  };
}

/** Render a usage-summary snapshot in asx's `used X%` bar style. */
export function formatCursorUsageSummary(snap: CursorUsageSnapshot, nowMs = Date.now()): string {
  const base = `plan=${snap.planType || 'unknown'}${snap.isUnlimited ? ' (unlimited)' : ''}`;
  const reset = snap.billingCycleEnd ? formatReset(snap.billingCycleEnd) : '';
  const resetSuffix = reset ? ` - ${reset}` : '';
  const elapsed = elapsedFromRange(nowMs, snap.billingCycleStart, snap.billingCycleEnd);
  const lines: string[] = [base];
  const row = (label: string, pct: number | null) => {
    if (pct == null) return;
    const used = pct;
    lines.push(`${label}: ${renderUsageBar(used, elapsed)} used ${used.toFixed(1)}%${resetSuffix}`);
  };
  row('total', snap.totalPct);
  row('auto', snap.autoPct);
  row('api', snap.apiPct);
  if (snap.onDemandDollars != null && snap.onDemandDollars > 0) {
    lines.push(`on-demand=$${snap.onDemandDollars.toFixed(2)}`);
  }
  return lines.join('\n');
}

async function fetchCursorUsageSummary(cookie: string, usageUrl = CURSOR_USAGE_URL): Promise<Response> {
  return fetch(usageUrl, {
    headers: {
      Cookie: cookie,
      Accept: 'application/json',
      'User-Agent': cursorUserAgent(),
    },
  });
}

async function resolveCursorSessionToken(accountName?: string): Promise<string> {
  if (accountName) {
    const cred = await getSecret(P, accountName).catch(() => null);
    return cursorTokenFromCred(cred);
  }
  return readCursorCliAuth()?.accessToken || '';
}

async function storeCursorAccount(name: string, auth: CursorNativeAuth, label?: string): Promise<void> {
  await setSecret(P, name, credJson(auth));
  addAccount({ provider: P, name, label: label || name, email: auth.email });
  setActive(P, name);
}

export const cursorAdapter: ProviderAdapter = {
  name: P,

  async loadCurrent(name: string, label?: string) {
    const cli = readCursorCliAuth();
    if (cli?.accessToken) {
      await storeCursorAccount(name, cli, label);
      return;
    }
    throw new Error('No active Cursor CLI credential found. Run `asx login cursor` (vault `cursor-agent login`).');
  },

  async loadLongLivedToken(accountName: string, token: string) {
    const t = token.trim();
    if (!t) throw new Error('Cursor access token cannot be empty');
    await storeCursorAccount(accountName, { accessToken: t });
  },

  async switchTo(name: string) {
    const s = await getSecret(P, name);
    if (!s || !cursorTokenFromCred(s)) throw new Error('No account stored for cursor');
    setActive(P, name);
  },

  async getCurrentEmail() {
    return readCursorCliAuth()?.email;
  },

  async getUsage(accountName?: string) {
    const token = await resolveCursorSessionToken(accountName);
    if (!token) {
      return accountName
        ? 'No stored credential for this account.'
        : 'No active Cursor CLI credential. Run `asx login cursor`.';
    }
    const session = cursorSessionFromToken(token);
    if (!session) {
      return 'Cursor usage unavailable (stored token is not a session JWT). Re-login to refresh quota.';
    }
    if (session.exp > 0 && session.exp * 1000 <= Date.now()) {
      return `Cursor session expired — ${CURSOR_LOGIN_HINT}`;
    }

    let res: Response;
    try {
      res = await fetchCursorUsageSummary(session.cookie);
    } catch (e: any) {
      return `Cursor usage fetch error: ${e?.message || e}`;
    }
    if (res.status === 401 || res.status === 403) {
      return `Cursor session rejected (HTTP ${res.status}) — ${CURSOR_LOGIN_HINT}`;
    }
    if (!res.ok) {
      return `Cursor usage fetch failed: ${res.status}`;
    }
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      return 'Cursor usage fetch failed: invalid JSON';
    }
    try {
      const snap = parseCursorUsageSummary(body);
      if (snap.totalPct == null && snap.autoPct == null && snap.apiPct == null) {
        const base = `plan=${snap.planType || 'unknown'}`;
        return snap.isUnlimited ? `${base} (unlimited)` : `${base} (no quota data returned)`;
      }
      return formatCursorUsageSummary(snap);
    } catch (e: any) {
      return `Cursor usage parse error: ${e?.message || e}`;
    }
  },

  async getQuotas(accountName: string) {
    const token = await resolveCursorSessionToken(accountName);
    if (!token) return [];
    const session = cursorSessionFromToken(token);
    if (!session) return [];
    if (session.exp > 0 && session.exp * 1000 <= Date.now()) return [];
    let body: any = null;
    try {
      const res = await fetchCursorUsageSummary(session.cookie);
      if (!res.ok) return [];
      body = await res.json().catch(() => null);
    } catch {
      return [];
    }
    if (!body) return [];
    const snap = parseCursorUsageSummary(body);
    // Mirror text order: total, auto, api.
    const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
    const push = (label: string, pct: number | null) => {
      if (pct == null) return;
      out.push({ label, used: pct, limit: 100, resetsAt: snap.billingCycleEnd, windowStart: snap.billingCycleStart });
    };
    push('total', snap.totalPct);
    push('auto', snap.autoPct);
    push('api', snap.apiPct);
    return out;
  },

  async clearCurrent() {},

  async isExpired(accountName?: string) {
    const cred = await getSecret(P, accountName || '').catch(() => null);
    const token = cursorTokenFromCred(cred);
    if (!token) return false;
    const claims = decodeJwtClaims(token);
    if (!claims || typeof claims.exp !== 'number') return false; // opaque token — can't pre-check
    return claims.exp * 1000 < Date.now() + 60_000;
  },

  async refresh(accountName?: string) {
    const name = accountName || '';
    const cred = await getSecret(P, name).catch(() => null);
    if (!cred) return { ok: false, message: 'no stored credential' };
    let stored: any = null;
    try { stored = JSON.parse(cred); } catch { stored = null; }

    // 1. API-key exchange — the CLI's own refresh path
    // (POST {endpoint}/auth/exchange_user_api_key, Bearer apiKey, {}).
    const apiKey = String(stored?.apiKey || process.env.CURSOR_API_KEY || '').trim();
    if (apiKey) {
      const endpoint = (process.env.CURSOR_API_ENDPOINT || CURSOR_DEFAULT_ENDPOINT).replace(/\/+$/, '');
      try {
        const res = await fetch(`${endpoint}/auth/exchange_user_api_key`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: '{}',
        });
        if (res.ok) {
          const j: any = await res.json().catch(() => null);
          if (j?.accessToken && j?.refreshToken) {
            await setSecret(P, name, JSON.stringify({
              accessToken: j.accessToken,
              refreshToken: j.refreshToken,
              email: stored?.email,
              apiKey,
            }));
            return { ok: true, message: 'refreshed via API key exchange' };
          }
        }
      } catch { /* fall through to live adoption */ }
    }

    // 2. Adopt the live CLI session when it belongs to the same user and is
    // fresher. The sub-match guard keeps vault profiles from adopting a
    // different host-live account.
    try {
      const live = readCursorCliAuth();
      const liveToken = live?.accessToken || '';
      const storedToken = cursorTokenFromCred(cred);
      if (live && liveToken && storedToken && liveToken !== storedToken) {
        const liveClaims = decodeJwtClaims(liveToken);
        const storedClaims = decodeJwtClaims(storedToken);
        const liveSub = liveClaims?.sub;
        const storedSub = storedClaims?.sub;
        const liveExp = typeof liveClaims?.exp === 'number' ? liveClaims.exp : null;
        const storedExp = typeof storedClaims?.exp === 'number' ? storedClaims.exp : null;
        const liveFresh = liveExp != null && liveExp * 1000 > Date.now() + 60_000;
        if (liveSub && storedSub && liveSub === storedSub && liveFresh && (storedExp == null || liveExp > storedExp)) {
          await setSecret(P, name, JSON.stringify({
            accessToken: live.accessToken,
            refreshToken: live.refreshToken,
            email: live.email || stored?.email,
            ...(stored?.apiKey ? { apiKey: stored.apiKey } : {}),
          }));
          return { ok: true, message: 'adopted live Cursor session' };
        }
      }
    } catch { /* fall through */ }

    return { ok: false, message: `cursor session refresh unavailable — ${CURSOR_LOGIN_HINT}`, needsRelogin: true };
  },

  getLoginCommand() {
    return ['cursor-agent', 'login'];
  },

  async getCurrentCredential() {
    const cli = readCursorCliAuth();
    return cli?.accessToken ? credJson(cli) : null;
  },
};
