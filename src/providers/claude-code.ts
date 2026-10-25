import { execFileSync } from 'node:child_process';
import { writeVaultCredential } from '../docker/credentials.js';
import type { ProviderAdapter } from './base.js';
import { renderUsageBar, formatReset, elapsedFromEndAndWindow, toMs } from '../utils/bar.js';
import { readVaultAccountCredential } from './vault-credential.js';
import { parseRetryAfter, QuotaFetchError } from '../gateway/quota-cache.js';





const PROVIDER = 'claude';
// Claude Code's public OAuth client id (used for the refresh_token grant).
const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const LONG_LIVED_TOKEN_TYPE = 'claude-code-oauth-token';

export function normalizeClaudeCodeOAuthToken(input: string): string {
  let token = input.trim();
  const m = token.match(/^(?:export\s+)?CLAUDE_CODE_OAUTH_TOKEN=(.+)$/s);
  if (m) token = m[1].trim();
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    token = token.slice(1, -1);
  }
  return token.trim();
}

export function makeLongLivedTokenCredential(token: string): string {
  return JSON.stringify({ type: LONG_LIVED_TOKEN_TYPE, token: normalizeClaudeCodeOAuthToken(token) });
}

export function getClaudeCodeOAuthToken(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.type === LONG_LIVED_TOKEN_TYPE && typeof parsed.token === 'string') return normalizeClaudeCodeOAuthToken(parsed.token);
    return parsed?.claudeAiOauth?.accessToken || parsed?.accessToken || null;
  } catch {
    return raw || null;
  }
}

export function isClaudeCodeLongLivedToken(raw: string): boolean {
  try {
    return JSON.parse(raw)?.type === LONG_LIVED_TOKEN_TYPE;
  } catch {
    return false;
  }
}

function parseClaudeOAuth(raw: string): any | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed?.claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

type OAuthUsageResult = { status: number; data: any | null; retryAfter?: string | null };
// /api/oauth/usage rate-limits hard. The text view (getUsage) and the quota
// windows (getQuotas) both read it, so share one call per token and remember
// a 429 until its Retry-After (else 60s) instead of asking again.
const oauthUsageInflight = new Map<string, Promise<OAuthUsageResult>>();
const oauthUsageRateLimited = new Map<string, number>();

/** Tests: forget remembered rate limits and in-flight calls. */
export function resetOAuthUsageState(): void {
  oauthUsageInflight.clear();
  oauthUsageRateLimited.clear();
}

async function fetchOAuthUsage(token: string): Promise<OAuthUsageResult> {
  const until = oauthUsageRateLimited.get(token);
  if (until != null && Date.now() < until) {
    return { status: 429, data: null, retryAfter: String(Math.ceil((until - Date.now()) / 1000)) };
  }
  const running = oauthUsageInflight.get(token);
  if (running) return running;
  const p = fetchAnthropicJson('/api/oauth/usage', token).then((r) => {
    if (r.status === 429) oauthUsageRateLimited.set(token, Date.now() + (parseRetryAfter(r.retryAfter) ?? 60_000));
    else oauthUsageRateLimited.delete(token);
    return r;
  }).finally(() => oauthUsageInflight.delete(token));
  oauthUsageInflight.set(token, p);
  return p;
}

async function fetchAnthropicJson(path: string, token: string): Promise<{ status: number; data: any | null; retryAfter?: string | null }> {
  // Header identity copied from openusage's ClaudeUsageClient: the OAuth usage
  // endpoint rate-limits aggressively without a `claude-code/*` User-Agent
  // (persistent 429s on the generic bucket).
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'oauth-2025-04-20',
    'User-Agent': 'claude-code/2.1.69',
  };
  try {
    const res = await fetch(`https://api.anthropic.com${path}`, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { status: res.status, data: null, retryAfter: res.headers.get('retry-after') };
    return { status: res.status, data: await res.json(), retryAfter: res.headers.get('retry-after') };
  } catch {
    return fetchAnthropicJsonWithCurl(path, headers);
  }
}

function fetchAnthropicJsonWithCurl(path: string, headers: Record<string, string>): { status: number; data: any | null; retryAfter?: string | null } {
  try {
    const config = [
      'silent',
      'show-error',
      `url = ${JSON.stringify(`https://api.anthropic.com${path}`)}`,
      'dump-header = -',
      ...Object.entries(headers).map(([k, v]) => `header = ${JSON.stringify(`${k}: ${v}`)}`),
    ].join('\n');
    const out = execFileSync('curl', ['--config', '-', '--write-out', '\nASX_HTTP_STATUS:%{http_code}'], {
      input: config,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 15_000,
    });
    const m = out.match(/\nASX_HTTP_STATUS:(\d{3})\s*$/);
    if (!m) return { status: 0, data: null };
    const raw = out.slice(0, m.index);
    const split = raw.match(/\r?\n\r?\n/);
    const headerText = split ? raw.slice(0, split.index) : '';
    const body = (split ? raw.slice((split.index || 0) + split[0].length) : raw).trim();
    const retryAfter = headerText.match(/^retry-after:\s*(.+)$/im)?.[1]?.trim() || null;
    const status = Number(m[1]);
    return { status, data: status >= 200 && status < 300 && body ? JSON.parse(body) : null, retryAfter };
  } catch {
    return { status: 0, data: null };
  }
}

export interface ClaudeUsageWindow {
  label: string;
  /** Percent (0-100) for quota windows, dollars for Extra spend. */
  used: number;
  /** 100 for quota windows, dollar cap (or spent) for Extra. */
  limit: number;
  resetsAt?: string;
  windowStart?: string;
  kind: 'percent' | 'spend';
  windowSecs?: number;
}

function claudeNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** resets_at arrives as ISO (sometimes microsecond fractions), epoch seconds, or epoch ms. */
function claudeResetsAt(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const t = v.trim().replace(/(\.\d{3})\d+/, '$1');
    const ms = toMs(t);
    return ms != null ? new Date(ms).toISOString() : undefined;
  }
  if (typeof v === 'number') {
    const ms = toMs(v);
    return ms != null ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}

/**
 * Parse `GET /api/oauth/usage` (the same payload powering Claude Code's
 * `/usage`; schema mirrored from openusage's ClaudeUsageMapper):
 * `five_hour` / `seven_day` / legacy `seven_day_sonnet` windows, per-model
 * `limits[]` rows (`kind: "weekly_scoped"`, e.g. Fable), and `extra_usage`
 * spend (cents → dollars).
 */
export function parseClaudeOauthUsage(usage: any): ClaudeUsageWindow[] {
  if (!usage || typeof usage !== 'object') return [];
  const out: ClaudeUsageWindow[] = [];
  const pushWindow = (label: string, w: any, secs: number) => {
    const u = w && typeof w === 'object' ? claudeNum(w.utilization) : null;
    if (u == null) return;
    const resetsAt = claudeResetsAt(w.resets_at);
    const endMs = resetsAt ? Date.parse(resetsAt) : NaN;
    out.push({
      label,
      used: Math.max(0, Math.min(100, u)),
      limit: 100,
      kind: 'percent',
      windowSecs: secs,
      resetsAt,
      windowStart: Number.isFinite(endMs) ? new Date(endMs - secs * 1000).toISOString() : undefined,
    });
  };
  pushWindow('5h', usage.five_hour ?? usage.fiveHour, 5 * 3600);
  pushWindow('7d', usage.seven_day ?? usage.sevenDay, 7 * 86400);
  pushWindow('Sonnet', usage.seven_day_sonnet ?? usage.sevenDaySonnet, 7 * 86400);
  const limits = Array.isArray(usage.limits) ? usage.limits : [];
  for (const e of limits) {
    if (!e || typeof e !== 'object' || e.kind !== 'weekly_scoped') continue;
    const name = e.scope?.model?.display_name;
    const p = claudeNum(e.percent);
    if (typeof name !== 'string' || !name.trim() || p == null) continue;
    const resetsAt = claudeResetsAt(e.resets_at);
    const endMs = resetsAt ? Date.parse(resetsAt) : NaN;
    const secs = 7 * 86400;
    out.push({
      label: name.trim(),
      used: Math.max(0, Math.min(100, p)),
      limit: 100,
      kind: 'percent',
      windowSecs: secs,
      resetsAt,
      windowStart: Number.isFinite(endMs) ? new Date(endMs - secs * 1000).toISOString() : undefined,
    });
  }
  const x = usage.extra_usage ?? usage.extraUsage;
  if (x && typeof x === 'object' && x.is_enabled === true) {
    const cents = claudeNum(x.used_credits);
    if (cents != null && cents > 0) {
      const used = Math.round(cents) / 100;
      const cap = claudeNum(x.monthly_limit);
      out.push({
        label: 'Extra',
        used,
        limit: cap != null && cap > 0 ? Math.round(cap) / 100 : used,
        kind: 'spend',
      });
    }
  }
  return out;
}

export const claudeCodeAdapter: ProviderAdapter = {
  name: PROVIDER,

  getLoginCommand() {
    return ['claude', 'auth', 'login'];
  },

  async isExpired(accountName?: string) {
    const { raw } = await readVaultAccountCredential(PROVIDER, accountName);
    if (!raw) return false;
    if (isClaudeCodeLongLivedToken(raw)) return false;
    try {
      const o = JSON.parse(raw).claudeAiOauth || {};
      return typeof o.expiresAt === 'number' && o.expiresAt < Date.now() + 60_000;
    } catch { return false; }
  },

  async refresh(accountName?: string) {
    const { raw, vaultUser } = await readVaultAccountCredential(PROVIDER, accountName);
    if (!raw) return { ok: false, message: 'no stored credential' };
    if (isClaudeCodeLongLivedToken(raw)) return { ok: true, message: 'long-lived token does not need refresh' };
    let o: any;
    try { o = JSON.parse(raw).claudeAiOauth; } catch { return { ok: false, message: 'stored credential is not valid JSON' }; }
    if (!o?.refreshToken) return { ok: false, message: 'no refresh token stored', needsRelogin: true };
    let res: Response;
    try {
      // Current OAuth token endpoint (openclaude getOauthConfig().TOKEN_URL).
      res = await fetch('https://platform.claude.com/v1/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: o.refreshToken, client_id: CLAUDE_OAUTH_CLIENT_ID }),
      });
    } catch (e: any) { return { ok: false, message: `network error: ${e?.message || e}` }; }
    if (!res.ok) {
      const j: any = await res.json().catch(() => ({}));
      // Anthropic returns error as a string ("invalid_grant") or an object
      // ({type:'rate_limit_error',...}); normalize both for checks + messages.
      const errKind = typeof j?.error === 'string' ? j.error : (j?.error?.type || '');
      const errMsg = typeof j?.error === 'string' ? j.error : (j?.error?.message || j?.error?.type || '');
      if (errKind === 'invalid_grant') return { ok: false, message: 'refresh token invalid/revoked', needsRelogin: true };
      return { ok: false, message: `refresh failed (HTTP ${res.status}: ${errMsg})`, retryAfter: res.headers.get('retry-after') };
    }
    const j: any = await res.json();
    const updated = {
      claudeAiOauth: {
        ...o,
        accessToken: j.access_token,
        refreshToken: j.refresh_token || o.refreshToken,
        expiresAt: Date.now() + (j.expires_in || 0) * 1000,
        // Account/org identity from the token response — feeds metadata.user_id
        // synthesis on inference calls (adapters/claude.ts claudeAccountUuid).
        ...(j.account?.uuid || j.account_uuid ? { accountUuid: j.account?.uuid || j.account_uuid } : {}),
        ...(j.organization ? { organization: j.organization } : {}),
        ...(j.organization?.uuid || j.organization_uuid ? { organizationUuid: j.organization?.uuid || j.organization_uuid } : {}),
      },
    };
    const newRaw = JSON.stringify(updated);
    if (!vaultUser) return { ok: false, message: 'no vault user for this account', needsRelogin: true };
    // The container owns this login: the rotated credential lives there.
    try {
      await writeVaultCredential(vaultUser, PROVIDER, newRaw);
    } catch (e: any) {
      return { ok: false, message: `refreshed but could not write vault credential: ${e?.message || e}` };
    }
    return { ok: true, message: `refreshed (expires ${new Date(updated.claudeAiOauth.expiresAt).toISOString()}) [vault synced]` };
  },

  async getUsage(accountName?: string) {
    try {
      const { raw } = await readVaultAccountCredential(PROVIDER, accountName);
      if (!raw) return 'No stored credential for this account.';

      // Vault captures occasionally store non-JSON blobs; fall back to the raw
      // value as a bearer token so the failure surfaces as an actionable
      // auth message instead of "Unable to read usage info".
      let data: any = null;
      try { data = JSON.parse(raw); } catch { data = null; }
      const isLongLived = data?.type === LONG_LIVED_TOKEN_TYPE;
      const oauth = data?.claudeAiOauth || {};
      const subType = oauth.subscriptionType || 'unknown';

      const token = getClaudeCodeOAuthToken(raw);
      // First line stays minimal: subscription only (tier/org/max add noise).
      const baseInfo = isLongLived ? 'long-lived token' : `subscription=${subType}`;
      // Prefer the official OAuth usage endpoint that Claude Code itself uses
      // (this is what powers /usage and /status inside the CLI).
      // It uses the per-account accessToken, so it reports the correct quota
      // for the specific stored account without depending on browser login.
      if (!token) return baseInfo + '\n  ⚠ Unable to fetch usage — no access token stored.';

      // Live usage is the source of truth. A 401/403 means the token is expired/invalid;
      // do NOT fall back to stale local history (it would report misleading usage).
      const { status, data: usage, retryAfter } = await fetchOAuthUsage(token);
      if (status === 401 || status === 403) {
        // Setup-tokens (`claude setup-token`) are inference-only: they lack the
        // user:profile scope, so usage reads 403 by design (openusage shows a
        // re-login notice for the same case).
        const hint = isLongLived
          ? 'setup-token cannot read usage (no profile scope). Re-login: asx login claude'
          : `token expired or invalid (HTTP ${status}). Re-login: asx login claude`;
        return baseInfo + `\n  ⚠ Unable to fetch usage — ${hint}`;
      }
      if (status === 429) {
        return baseInfo + `\n  ⚠ Unable to fetch usage — rate limited (HTTP 429)${retryAfter ? `, retry after ${retryAfter}s` : ''}.`;
      }
      if (!usage) {
        const why = status === 0 ? 'network error' : `HTTP ${status}`;
        return baseInfo + `\n  ⚠ Unable to fetch usage (${why}).`;
      }

      const windows = parseClaudeOauthUsage(usage);
      if (!windows.length) return baseInfo + '\n  ⚠ Unable to fetch usage — no quota data returned.';

      const nowMs = Date.now();
      let extra = '';
      for (const w of windows) {
        if (w.kind === 'spend') {
          extra += `\n  ${w.label}: used $${w.used.toFixed(2)}/$${w.limit.toFixed(2)}`;
          continue;
        }
        const r = w.resetsAt ? formatReset(w.resetsAt, nowMs) : '';
        const elapsed = elapsedFromEndAndWindow(nowMs, w.resetsAt, w.windowSecs);
        extra += `\n  ${w.label}: ${renderUsageBar(w.used, elapsed)} used ${w.used.toFixed(1)}%${r ? ` - ${r}` : ''}`;
      }

      return baseInfo + extra;
    } catch (e) {
      return 'Unable to read usage info from stored credential.';
    }
  },

  async getQuotas(accountName: string) {
    const { raw } = await readVaultAccountCredential(PROVIDER, accountName);
    if (!raw) return [];
    const token = getClaudeCodeOAuthToken(raw);
    if (!token) return [];
    const res = await fetchOAuthUsage(token);
    // Transient (rate limit, server, network): the gateway keeps the last quotas and backs off.
    if (res.status === 429 || res.status === 0 || res.status >= 500) {
      throw new QuotaFetchError(`claude usage HTTP ${res.status || 'network error'}`, res.status, parseRetryAfter(res.retryAfter));
    }
    const usage = res.data;
    if (!usage) return [];
    // Same order as the text view: 5h, 7d, Sonnet, scoped models, Extra spend.
    return parseClaudeOauthUsage(usage).map((w) => ({
      label: w.label,
      used: w.used,
      limit: w.limit,
      resetsAt: w.resetsAt,
      windowStart: w.windowStart,
    }));
  },
};
