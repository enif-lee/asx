import { writeVaultCredential } from '../docker/credentials.js';
import { getCursorAgentVersion } from '../utils/platform.js';
import { renderUsageBar, formatReset, elapsedFromRange } from '../utils/bar.js';
import { decodeJwtClaims } from '../utils/jwt.js';
import type { ProviderAdapter } from './base.js';
import { readVaultAccountCredential } from './vault-credential.js';

const P = 'cursor';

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

export const CURSOR_USAGE_URL = 'https://cursor.com/api/usage-summary';
export const CURSOR_LOGIN_HINT = 'run: cursor-agent login (or asx login cursor)';
export const CURSOR_DEFAULT_ENDPOINT = 'https://api2.cursor.sh';
/** Connect-JSON dashboard RPC used as a second quota source (quotio pattern). */
export const CURSOR_PERIOD_USAGE_PATH = '/aiserver.v1.DashboardService/GetCurrentPeriodUsage';
export const CURSOR_PERIOD_USAGE_URL = `${CURSOR_DEFAULT_ENDPOINT}${CURSOR_PERIOD_USAGE_PATH}`;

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
  const reset = snap.billingCycleEnd ? formatReset(snap.billingCycleEnd, nowMs) : '';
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

/** Normalize a date field to an ISO string: RFC3339 string, unix s/ms, or proto Timestamp {seconds}. */
function cursorDateString(v: unknown): string | undefined {
  if (typeof v === 'string') {
    if (!v) return undefined;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  let seconds = NaN;
  if (typeof v === 'number' && Number.isFinite(v)) {
    seconds = v >= 100_000_000_000 ? v / 1000 : v;
  } else if (v && typeof v === 'object') {
    // Connect-JSON renders int64 as a string: Number() covers both forms.
    seconds = Number((v as any).seconds);
  }
  if (!Number.isFinite(seconds)) return undefined;
  try {
    return new Date(seconds * 1000).toISOString();
  } catch {
    return undefined;
  }
}

/**
 * Best-effort parser for DashboardService/GetCurrentPeriodUsage (Connect-JSON):
 *   {enabled, planUsage{totalPercentUsed, autoPercentUsed, apiPercentUsed},
 *    billingCycleEnd, billingCycleStart, membershipType?}
 * camelCase and snake_case tolerated; returns null when no usable quota fields
 * exist (mirrors quotio's cursor_windows: enabled=false or missing planUsage).
 */
export function parseCursorPeriodUsage(body: any): CursorUsageSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  if (body.enabled === false || body.is_enabled === false) return null;
  const plan = body.planUsage || body.plan_usage || null;
  const totalPct = clampPct(plan?.totalPercentUsed ?? plan?.total_percent_used);
  const autoPct = clampPct(plan?.autoPercentUsed ?? plan?.auto_percent_used);
  const apiPct = clampPct(plan?.apiPercentUsed ?? plan?.api_percent_used);
  if (totalPct == null && autoPct == null && apiPct == null) return null;
  const planType = typeof body?.membershipType === 'string' && body.membershipType ? body.membershipType
    : typeof body?.membership_type === 'string' && body.membership_type ? body.membership_type : undefined;
  return {
    planType,
    isUnlimited: body?.isUnlimited === true || body?.is_unlimited === true,
    totalPct, autoPct, apiPct,
    onDemandDollars: null,
    billingCycleEnd: cursorDateString(body?.billingCycleEnd ?? body?.billing_cycle_end),
    billingCycleStart: cursorDateString(body?.billingCycleStart ?? body?.billing_cycle_start),
  };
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

/** Native dashboard quota RPC — Connect-JSON POST `{}` with bearer auth. */
async function fetchCursorPeriodUsage(token: string, usageUrl?: string): Promise<Response> {
  const base = (process.env.CURSOR_API_ENDPOINT || CURSOR_DEFAULT_ENDPOINT).replace(/\/+$/, '');
  return fetch(usageUrl || `${base}${CURSOR_PERIOD_USAGE_PATH}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'User-Agent': cursorUserAgent(),
    },
    body: '{}',
  });
}

async function resolveCursorSessionToken(accountName?: string): Promise<string> {
  if (!accountName) return '';
  const { raw } = await readVaultAccountCredential(P, accountName);
  return cursorTokenFromCred(raw);
}

export const cursorAdapter: ProviderAdapter = {
  name: P,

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
    const sessionLive = !!session && !(session.exp > 0 && session.exp * 1000 <= Date.now());

    // C2: two quota sources, merged (quotio oauth_editors.rs pattern):
    //   - cursor.com/api/usage-summary  (web; WorkosCursorSessionToken cookie)
    //   - api2 GetCurrentPeriodUsage    (native Connect-JSON; bearer token)
    // They run concurrently and are independent — a partial failure still
    // yields the other endpoint's rows; labels missing from one snapshot are
    // filled in from the other.
    const readJson = (p: Promise<Response>) =>
      p.then((r) => (r.ok ? r.json().catch(() => null) : null)).catch(() => null);
    const [summaryBody, periodBody] = await Promise.all([
      sessionLive ? readJson(fetchCursorUsageSummary(session!.cookie)) : Promise.resolve(null),
      readJson(fetchCursorPeriodUsage(token)),
    ]);
    const summary = summaryBody ? parseCursorUsageSummary(summaryBody) : null;
    const period = parseCursorPeriodUsage(periodBody);
    if (!summary && !period) return [];
    const resetsAt = summary?.billingCycleEnd || period?.billingCycleEnd;
    const windowStart = summary?.billingCycleStart || period?.billingCycleStart;
    // Mirror text order: total, auto, api. Summary is primary; period fills gaps.
    const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
    const push = (label: string, pct: number | null | undefined) => {
      if (pct == null) return;
      out.push({ label, used: pct, limit: 100, resetsAt, windowStart });
    };
    push('total', summary?.totalPct ?? period?.totalPct);
    push('auto', summary?.autoPct ?? period?.autoPct);
    push('api', summary?.apiPct ?? period?.apiPct);
    return out;
  },

  async isExpired(accountName?: string) {
    const { raw } = await readVaultAccountCredential(P, accountName);
    const token = cursorTokenFromCred(raw);
    if (!token) return false;
    const claims = decodeJwtClaims(token);
    if (!claims || typeof claims.exp !== 'number') return false; // opaque token — can't pre-check
    return claims.exp * 1000 < Date.now() + 60_000;
  },

  async refresh(accountName?: string) {
    const name = accountName || '';
    const { raw: cred, vaultUser } = await readVaultAccountCredential(P, name);
    if (!cred) return { ok: false, message: 'no stored credential' };
    if (!vaultUser) return { ok: false, message: 'no vault user for this account', needsRelogin: true };
    let stored: any = null;
    try { stored = JSON.parse(cred); } catch { stored = null; }

    // API-key exchange — the CLI's own refresh path
    // (POST {endpoint}/auth/exchange_user_api_key, Bearer apiKey, {}).
    // Only the key stored in the vault is used; host env/session is never read.
    const apiKey = String(stored?.apiKey || '').trim();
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
            await writeVaultCredential(vaultUser, P, JSON.stringify({
              accessToken: j.accessToken,
              refreshToken: j.refreshToken,
              apiKey,
            }));
            return { ok: true, message: 'refreshed via API key exchange [vault synced]' };
          }
        }
      } catch { /* fall through */ }
    }

    return { ok: false, message: `cursor session refresh unavailable — ${CURSOR_LOGIN_HINT}`, needsRelogin: true };
  },

  getLoginCommand() {
    return ['cursor-agent', 'login'];
  },
};
