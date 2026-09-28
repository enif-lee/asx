import { addAccount, setActive } from '../storage/account-store.js';
import { writeVaultCredential } from '../docker/credentials.js';
import { renderUsageBar, formatReset, elapsedFromRange, toMs } from '../utils/bar.js';
import { decodeJwtClaims } from '../utils/jwt.js';
import { getGrokVersion } from '../utils/platform.js';
import type { ProviderAdapter } from './base.js';
import { readVaultAccountCredential } from './vault-credential.js';
import { parseRetryAfter, QuotaFetchError } from '../gateway/quota-cache.js';

const ZAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4';
const ZAI_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';

function parseJson(raw: string): any | undefined {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function grokBearer(raw: string): string {
  const data = parseJson(raw);
  if (data && typeof data === 'object') {
    if (typeof data.key === 'string') return data.key;
    const entry = Object.values(data).find((v: any) => v && typeof v === 'object' && typeof v.key === 'string') as any;
    if (entry?.key) return entry.key;
  }
  return raw;
}

// Extract the grok OIDC auth entry (object with key/refresh_token/oidc_*) from a
// stored secret string. Supports both the bare-key form ("ey..." / "{\"key\":...}")
// and the grok auth.json wrapper ({ "<issuer>::<uuid>": { ... } }).
function grokEntryFromRaw(raw: string): any | undefined {
  const data = parseJson(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    // Bare JWT / plain string — no refresh_token available.
    return undefined;
  }
  if (data.key && typeof data.key === 'string') return data;
  const entry = Object.values(data).find((v: any) => v && typeof v === 'object' && typeof v.key === 'string') as any;
  return entry;
}

// grok CLI refresh grant: POST https://<issuer>/oauth2/token with grant_type=refresh_token.
// Verified wire (grok 0.2.82): form-encoded body, returns { access_token, refresh_token,
// token_type, expires_in, scope }. Requires the grok-cli client headers or Cloudflare rejects.
// Returns { token, refreshToken, expiresIn } on success, or null on failure.
async function grokRefreshGrant(entry: any): Promise<{ token: string; refreshToken: string; expiresIn: number } | null> {
  const refreshToken = entry?.refresh_token;
  if (typeof refreshToken !== 'string' || !refreshToken) return null;
  const issuer = entry.oidc_issuer || 'https://auth.x.ai';
  const clientId = entry.oidc_client_id;
  if (!clientId) return null;
  const version = getGrokVersion();
  let res: Response;
  try {
    res = await fetch(`${issuer}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-grok-client-version': version,
        'x-grok-client-surface': 'grok-build',
        'x-grok-client-identifier': 'grok-shell',
        'User-Agent': `grok-shell/${version} (macos; aarch64)`,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    });
  } catch {
    return null; // network error — transient
  }
  if (!res.ok) return null;
  const j: any = await res.json().catch(() => null);
  if (!j || typeof j.access_token !== 'string') return null;
  return {
    token: j.access_token,
    refreshToken: typeof j.refresh_token === 'string' ? j.refresh_token : refreshToken,
    expiresIn: typeof j.expires_in === 'number' ? j.expires_in : 21600,
  };
}

function zaiNum(v: any): number | null {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : null;
}

export interface ZaiQuotaWindow {
  label: string;          // '5h' | '7d' | 'web/mo' | 'tokens' | <lowercased unknown type>
  usedPct: number;
  remainingPct: number;
  resetsAt?: string;      // ISO 8601
  windowSecs?: number;    // nominal window length, for elapsed/pace shading
}

// Live payloads carry `unit`/`number` bucket codes: unit 3 / number 5 is the
// 5-hour rolling token window, unit 6 / number 1 the 7-day token window, and
// TIME_LIMIT is the monthly web-search/reader/zread call budget. Older
// responses name token rows TOKENS_LIMIT; newer ones say CREDIT_LIMIT.
const ZAI_TOKEN_TYPES = new Set(['TOKENS_LIMIT', 'CREDIT_LIMIT']);
const ZAI_WINDOW_SECS: Record<string, number> = { '5h': 5 * 3600, '7d': 7 * 86400, 'web/mo': 30 * 86400 };

function zaiWindowLabel(limit: any): string | null {
  const type = limit?.type;
  if (type === 'TIME_LIMIT') return 'web/mo';
  if (ZAI_TOKEN_TYPES.has(type)) {
    if (limit?.unit === 3 || limit?.number === 5) return '5h';
    if (limit?.unit === 6 || limit?.number === 1) return '7d';
    return 'tokens';
  }
  return typeof type === 'string' && type ? type.toLowerCase() : null;
}

// nextResetTime is epoch ms in live payloads; older fixtures used ISO strings.
function zaiResetToIso(v: any): string | undefined {
  const ms = toMs(v);
  return ms == null ? undefined : new Date(ms).toISOString();
}

// Z.AI `percentage` is percent *used* — verified against live counts
// (usage=2000, currentValue=1653, percentage=82). Prefer explicit counts when
// the entry carries them; the raw 0-100 percentage is the sparse-shape
// fallback (never parsePercent: `1` is 1%, not a 0-1 fraction).
function zaiUsedPct(l: any): number | null {
  const limit = zaiNum(l?.usage);
  if (limit != null && limit > 0) {
    const cur = zaiNum(l?.currentValue);
    if (cur != null) return Math.max(0, Math.min(100, (cur / limit) * 100));
    const rem = zaiNum(l?.remaining);
    if (rem != null) return Math.max(0, Math.min(100, ((limit - rem) / limit) * 100));
  }
  const pct = zaiNum(l?.percentage);
  return pct == null ? null : Math.max(0, Math.min(100, pct));
}

function zaiLimitToWindow(l: any): ZaiQuotaWindow | null {
  const usedPct = zaiUsedPct(l);
  const label = zaiWindowLabel(l);
  if (usedPct == null || label == null) return null;
  return {
    label,
    usedPct,
    remainingPct: Math.max(0, 100 - usedPct),
    resetsAt: zaiResetToIso(l?.nextResetTime),
    windowSecs: ZAI_WINDOW_SECS[label],
  };
}

/** Every quota window in the monitor payload, shortest window first. */
export function zaiQuotasFromMonitorPayload(payload: any): ZaiQuotaWindow[] {
  const limits = payload?.data?.limits || payload?.limits || [];
  if (!Array.isArray(limits)) return [];
  const order = ['5h', '7d', 'web/mo', 'tokens'];
  return limits
    .map(zaiLimitToWindow)
    .filter((w): w is ZaiQuotaWindow => w != null)
    .sort((a, b) => {
      const ia = order.indexOf(a.label), ib = order.indexOf(b.label);
      return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib);
    });
}

/**
 * Quota-exhausted errors (1308/1310/1316-1321) embed the reset timestamp in
 * the message ("... resets at <ts>" / next_flush_time). Extract it so callers
 * can say when to retry. Returns ISO 8601, undefined when absent.
 */
export function zaiErrorResetAt(body: string): string | undefined {
  if (!body) return undefined;
  const m = /(?:next_flush_time|reset(?:s|ting)?\s*(?:at|time|on)?)[^0-9]{0,20}(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{10,13})/i.exec(body);
  if (!m) return undefined;
  const ms = toMs(/^\d+$/.test(m[1]) ? Number(m[1]) : m[1]);
  return ms == null ? undefined : new Date(ms).toISOString();
}

/** Parse an xAI amount which may be a number, a numeric string, or `{ val }`. */
export function grokNumVal(v: any): number | null {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === 'object' && 'val' in v) return grokNumVal((v as any).val);
  return null;
}

function grokCliHeaders(token: string): Record<string, string> {
  const version = getGrokVersion();
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-grok-client-version': version,
    'x-grok-client-surface': 'grok-build',
    'User-Agent': `grok-shell/${version} (macos; aarch64)`,
  };
}

export interface GrokBillingSnapshot {
  weeklyPct: number | null;
  weeklyEnd?: string;
  weeklyStart?: string;
  products: Array<{ name: string; pct: number }>;
  monthlyUsedCents: number | null;
  monthlyLimitCents: number | null;
  monthlyEnd?: string;
  monthlyStart?: string;
  prepaidCents: number | null;
  onDemandUsedCents: number | null;
  onDemandCapCents: number | null;
  isUnified: boolean;
}

/** Pure mapper for cli-chat-proxy `/v1/billing` + `?format=credits` bodies. */
export function parseGrokBilling(defaultBody: any, creditsBody?: any): GrokBillingSnapshot {
  const def = defaultBody?.config || defaultBody || {};
  const cred = creditsBody?.config || {};
  const get = (o: any, ...keys: string[]) => {
    for (const k of keys) if (o?.[k] !== undefined) return o[k];
    return undefined;
  };

  const currentPeriod = get(cred, 'currentPeriod', 'current_period');
  const period = currentPeriod || {};
  // proto3 JSON omits zero scalars: a weekly period with no percent means 0% used.
  const weeklyRaw = get(cred, 'creditUsagePercent', 'credit_usage_percent');
  const weeklyPct = weeklyRaw === undefined && currentPeriod ? 0 : grokNumVal(weeklyRaw);
  const weeklyEnd = period?.end || get(cred, 'billingPeriodEnd', 'billing_period_end') || undefined;
  const weeklyStart = period?.start || get(cred, 'billingPeriodStart', 'billing_period_start') || undefined;

  const products: Array<{ name: string; pct: number }> = [];
  const list = get(cred, 'productUsage', 'product_usage');
  if (Array.isArray(list)) {
    for (const p of list) {
      const pct = grokNumVal(p?.usagePercent ?? p?.usage_percent);
      const name = typeof p?.product === 'string' && p.product ? p.product : 'product';
      if (pct != null) products.push({ name, pct: Math.max(0, Math.min(100, pct)) });
    }
  }

  const monthlyLimitCents = grokNumVal(get(def, 'monthlyLimit', 'monthly_limit'));
  const monthlyUsedCents = grokNumVal(get(def, 'used'));
  const monthlyEnd = get(def, 'billingPeriodEnd', 'billing_period_end') || undefined;
  const monthlyStart = get(def, 'billingPeriodStart', 'billing_period_start') || undefined;
  const prepaidCents = grokNumVal(get(cred, 'prepaidBalance', 'prepaid_balance'));
  const onDemandCapCents = grokNumVal(get(cred, 'onDemandCap', 'on_demand_cap') ?? get(def, 'onDemandCap', 'on_demand_cap'));
  const onDemandUsedCents = grokNumVal(get(cred, 'onDemandUsed', 'on_demand_used') ?? get(def, 'onDemandUsed', 'on_demand_used'));
  const isUnified = get(cred, 'isUnifiedBillingUser', 'is_unified_billing_user') === true;

  return {
    weeklyPct: weeklyPct != null ? Math.max(0, Math.min(100, weeklyPct)) : null,
    weeklyEnd: typeof weeklyEnd === 'string' ? weeklyEnd : undefined,
    weeklyStart: typeof weeklyStart === 'string' ? weeklyStart : undefined,
    products,
    monthlyUsedCents, monthlyLimitCents,
    monthlyEnd: typeof monthlyEnd === 'string' ? monthlyEnd : undefined,
    monthlyStart: typeof monthlyStart === 'string' ? monthlyStart : undefined,
    prepaidCents, onDemandUsedCents, onDemandCapCents,
    isUnified,
  };
}

/** Render a billing snapshot in asx's `used X%` bar style (weekly first). */
export function formatGrokBilling(snap: GrokBillingSnapshot, nowMs = Date.now()): string {
  const lines: string[] = [];
  const weeklyElapsed = elapsedFromRange(nowMs, snap.weeklyStart, snap.weeklyEnd);
  if (snap.weeklyPct != null) {
    const used = snap.weeklyPct;
    const r = snap.weeklyEnd ? formatReset(snap.weeklyEnd, nowMs) : '';
    lines.push(`7d: ${renderUsageBar(used, weeklyElapsed)} used ${used.toFixed(1)}%${r ? ` - ${r}` : ''}`);
  }
  if (snap.monthlyLimitCents != null && snap.monthlyLimitCents > 0 && snap.monthlyUsedCents != null) {
    const used = snap.monthlyUsedCents;
    const limit = snap.monthlyLimitCents;
    const usedPct = Math.min(100, (used / limit) * 100);
    const monthlyElapsed = elapsedFromRange(nowMs, snap.monthlyStart, snap.monthlyEnd);
    const r = snap.monthlyEnd ? formatReset(snap.monthlyEnd, nowMs) : '';
    const dollars = `($${(used / 100).toFixed(2)}/$${(limit / 100).toFixed(2)})`;
        lines.push(`monthly: ${renderUsageBar(usedPct, monthlyElapsed)} used ${usedPct.toFixed(1)}% ${dollars}${r ? ` - ${r}` : ''}`);
  }
  if (snap.prepaidCents != null && snap.prepaidCents > 0) {
    lines.push(`balance=$${(snap.prepaidCents / 100).toFixed(2)}`);
  }
  if (snap.onDemandCapCents != null && snap.onDemandCapCents > 0) {
    const used = snap.onDemandUsedCents || 0;
    lines.push(`on-demand=$${(used / 100).toFixed(2)}/$${(snap.onDemandCapCents / 100).toFixed(2)}`);
  }
  return lines.join('\n');
}

async function testZaiKey(key: string): Promise<void> {
  const res = await fetch(`${ZAI_BASE_URL}/models`, {
    headers: {
      Authorization: `Bearer ${key}`,
    },
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 240);
    const reset = zaiErrorResetAt(detail);
    throw new Error(`ZAI endpoint test failed (${res.status} ${res.statusText}${reset ? `, resets ${reset}` : ''}${detail ? `: ${detail}` : ''})`);
  }
}

async function resolveKeyAdapterSecret(provider: string, accountName?: string): Promise<string | null> {
  const { raw } = await readVaultAccountCredential(provider, accountName);
  return raw;
}

interface GrokBillingFetch {
  defBody: any;
  credBody: any;
  rejectedStatus: number | null;
  unreachable: boolean;
  /** Network failure, 429 or 5xx on either call. */
  transient: boolean;
}

async function fetchGrokBillingBodies(key: string): Promise<GrokBillingFetch> {
  const headers = grokCliHeaders(key);
  const [defSettled, credSettled] = await Promise.allSettled([
    fetch('https://cli-chat-proxy.grok.com/v1/billing', { headers }),
    fetch('https://cli-chat-proxy.grok.com/v1/billing?format=credits', { headers }),
  ]);
  const defRes = defSettled.status === 'fulfilled' ? defSettled.value : null;
  const credRes = credSettled.status === 'fulfilled' ? credSettled.value : null;
  let defBody: any = null;
  let credBody: any = null;
  try { defBody = defRes && defRes.ok ? await defRes.json() : null; } catch {}
  try { credBody = credRes && credRes.ok ? await credRes.json() : null; } catch {}
  const rejectedStatus = defRes && (defRes.status === 401 || defRes.status === 403) ? defRes.status : null;
  const transientStatus = (r: Response | null) => r != null && (r.status === 429 || r.status >= 500);
  return {
    defBody,
    credBody,
    rejectedStatus,
    unreachable: !defRes && !credRes,
    transient: (!defRes && !credRes) || transientStatus(defRes) || transientStatus(credRes),
  };
}

async function fetchGrokQuotas(accountName: string): Promise<Array<{
  label?: string;
  used: number;
  limit: number;
  resetsAt?: string;
  windowStart?: string;
}>> {
  let key = await resolveKeyAdapterSecret('grok', accountName);
  if (!key) return [];
  key = grokBearer(key);
  if (!key.startsWith('ey')) return []; // API keys have no window quota
  let fetched: GrokBillingFetch;
  try {
    fetched = await fetchGrokBillingBodies(key);
  } catch (e: any) {
    throw new QuotaFetchError(`grok billing: ${e?.message || e}`);
  }
  // Neither body because of a rate limit, server error or network: keep the last quotas.
  if (!fetched.defBody && !fetched.credBody && fetched.transient) throw new QuotaFetchError('grok billing unavailable');
  if (!fetched.defBody && !fetched.credBody) return [];
  const snap = parseGrokBilling(fetched.defBody, fetched.credBody);
  // Mirror text order: weekly, monthly allowance.
  const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
  if (snap.weeklyPct != null) {
    out.push({ label: '7d', used: snap.weeklyPct, limit: 100, resetsAt: snap.weeklyEnd, windowStart: snap.weeklyStart });
  }
  if (snap.monthlyLimitCents != null && snap.monthlyLimitCents > 0 && snap.monthlyUsedCents != null) {
    const usedPct = Math.min(100, (snap.monthlyUsedCents / snap.monthlyLimitCents) * 100);
    out.push({ label: 'monthly', used: usedPct, limit: 100, resetsAt: snap.monthlyEnd, windowStart: snap.monthlyStart });
  }
  return out;
}

async function fetchZaiQuotas(accountName: string): Promise<Array<{
  label?: string;
  used: number;
  limit: number;
  resetsAt?: string;
  windowStart?: string;
}>> {
  const key = await resolveKeyAdapterSecret('zai', accountName);
  if (!key) return [];
  let res: Response;
  try {
    res = await fetch(ZAI_QUOTA_URL, {
      headers: {
        Authorization: key,
        'Accept-Language': 'en-US,en',
        'Content-Type': 'application/json',
      },
    });
  } catch (e: any) {
    throw new QuotaFetchError(`zai quota: ${e?.message || e}`);
  }
  if (res.status === 429 || res.status >= 500) {
    throw new QuotaFetchError(`zai quota HTTP ${res.status}`, res.status, parseRetryAfter(res.headers.get('retry-after')));
  }
  if (!res.ok) return [];
  try {
    const windows = zaiQuotasFromMonitorPayload(await res.json());
    return windows.map((w) => ({
      label: w.label,
      used: w.usedPct,
      limit: 100,
      resetsAt: w.resetsAt,
      // Approximate start = reset − nominal window. Only used for pace shading;
      // the 5h bucket is a rolling window so its true start is per-consumption.
      windowStart: w.resetsAt && w.windowSecs
        ? new Date(toMs(w.resetsAt)! - w.windowSecs * 1000).toISOString()
        : undefined,
    }));
  } catch {
    return [];
  }
}

export function createKeyAdapter(provider: string): ProviderAdapter {
  return {
    name: provider,
    async login(accountName: string, label?: string, vaultUser?: string, secret?: string) {
      if (provider !== 'zai') throw new Error(`Login flow is not supported for provider '${provider}'.`);
      if (!vaultUser) throw new Error('Z.AI login requires a vault user.');
      const envKey = secret || process.env.ASX_ZAI_API_KEY;
      const key = (envKey || await (async () => {
        const { password } = await import('@inquirer/prompts');
        return password({ message: 'Paste Z.AI API key:' });
      })()).trim();
      if (!key) throw new Error('No Z.AI API key provided.');

      await testZaiKey(key);
      // The key lives in the vault container only — never the host store.
      await writeVaultCredential(vaultUser, provider, key);
      addAccount({ provider, name: accountName, label: label || accountName });
      setActive(provider, accountName);
    },
    async getUsage(accountName?: string) {
      let key = await resolveKeyAdapterSecret(provider, accountName);
      if (!key) return 'API key (no live quota data)';
      if (provider === 'grok') key = grokBearer(key);

      const isGrok = provider === 'grok';
      const base = 'https://api.x.ai/v1';

      try {
        if (isGrok) {
          const isGrokJwt = key.startsWith('ey');
          if (isGrokJwt) {
            // Subscription (OIDC) accounts: cli-chat-proxy billing is the source
            // of truth — monthly allowance at /v1/billing plus the rolling
            // weekly pool at /v1/billing?format=credits (what `grok /usage`
            // shows under WEEKLY). Both need the grok-cli client headers.
            const { defBody, credBody, rejectedStatus, unreachable } = await fetchGrokBillingBodies(key);

            if (rejectedStatus) {
              return `Grok session rejected (HTTP ${rejectedStatus}) — re-login: asx login grok`;
            }
            if (defBody || credBody) {
              const snap = parseGrokBilling(defBody, credBody);
              const out = formatGrokBilling(snap);
              if (out) return out;
            }
            // Fall through to a graceful message (network or unexpected shape).
            if (unreachable) return `Grok usage fetch error: network unreachable`;
            return `Grok subscription (no quota data returned)`;
          }

          // Pure xAI API keys (xai-…): /v1/api-key carries key metadata only
          // (name/team/status) — balances live behind the Management API which
          // inference keys cannot call. Show metadata + rate-limit headers.
          const lines: string[] = [];
          try {
            const keyRes = await fetch(`${base}/api-key`, { headers: { Authorization: `Bearer ${key}` } });
            if (keyRes.status === 401 || keyRes.status === 403) {
              return `Grok API key rejected (HTTP ${keyRes.status}) — check the key`;
            }
            if (keyRes.ok) {
              const kinfo: any = await keyRes.json().catch(() => null);
              if (kinfo) {
                const parts: string[] = [];
                if (kinfo.name) parts.push(`key=${kinfo.name}`);
                if (kinfo.team_id) parts.push(`team=${kinfo.team_id}`);
                if (kinfo.api_key_disabled) parts.push('disabled');
                else if (kinfo.api_key_blocked || kinfo.team_blocked) parts.push('blocked');
                if (parts.length) lines.push(parts.join(' '));
              }
            }
          } catch {}

          try {
            const modelsRes = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` } });
            if (modelsRes.ok) {
              const remReq = modelsRes.headers.get('x-ratelimit-remaining-requests');
              const remTok = modelsRes.headers.get('x-ratelimit-remaining-tokens');
              if (remReq || remTok) {
                lines.push(`rate remaining req=${remReq ?? '?'} tok=${remTok ?? '?'}`);
              }
            }
          } catch {}

          if (lines.length === 0) {
            return `Grok key (no live quota data)`;
          }
          return lines.join('\n');
        }

        if (provider === 'zai') {
          const res = await fetch(ZAI_QUOTA_URL, {
            headers: {
              Authorization: key,
              'Accept-Language': 'en-US,en',
              'Content-Type': 'application/json',
            },
          });
          if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            const hint = zaiErrorResetAt(errBody);
            return `ZAI usage fetch failed: ${res.status}${hint ? ` (resets ${hint})` : ''}`;
          }

          const payload: any = await res.json();
          const windows = zaiQuotasFromMonitorPayload(payload);
          if (windows.length === 0) return 'ZAI usage (no token quota returned)';
          const lines: string[] = [];
          const level = payload?.data?.level;
          if (typeof level === 'string' && level) lines.push(`plan: ${level}`);
          for (const w of windows) {
            const reset = w.resetsAt ? formatReset(w.resetsAt) : '';
            lines.push(`${w.label}: ${renderUsageBar(w.usedPct)} used ${w.usedPct.toFixed(1)}%${reset ? ` - ${reset}` : ''}`);
          }
          return lines.join('\n');
        }

        // generic key provider - minimal info
        return 'API key stored';
      } catch (e: any) {
        return `API key fetch error: ${e.message || e}`;
      }
    },

    ...(provider === 'grok' ? { getQuotas: fetchGrokQuotas } : {}),
    ...(provider === 'zai' ? { getQuotas: fetchZaiQuotas } : {}),

    getLoginCommand() {
      if (provider === 'grok') return ['grok', 'login'];
      return null;
    },

    // grok OIDC accounts store a JWT (key) + refresh_token. Detect expiry from the
    // JWT exp claim (60s skew), like the codex/claude adapters. Pure API keys
    // (no refresh path) are treated as never-expiring.
    async isExpired(accountName?: string) {
      if (provider !== 'grok') return false;
      const { raw } = await readVaultAccountCredential(provider, accountName);
      if (!raw) return false;
      const entry = grokEntryFromRaw(raw);
      if (entry?.refresh_token) {
        const claims = decodeJwtClaims(entry.key);
        return !!claims && typeof claims.exp === 'number' && claims.exp * 1000 < Date.now() + 60_000;
      }
      return false; // bare API key — no expiry
    },

    // Refresh a grok OIDC account using its stored refresh_token. Mirrors the
    // claude-code adapter direct OAuth grant (no native binary needed). On
    // success, the rotated access_token/refresh_token/expires_at are written back
    // to the vault container (preserving the original issuer-keyed wrapper).
    async refresh(accountName?: string) {
      if (provider !== 'grok') return { ok: true, message: 'no refresh needed (api key)' };
      const name = accountName || '';
      const { raw, vaultUser } = await readVaultAccountCredential(provider, name);
      if (!raw) return { ok: false, message: 'no stored credential' };
      if (!vaultUser) return { ok: false, message: 'no vault user for this account', needsRelogin: true };
      const data = parseJson(raw);
      const entry = grokEntryFromRaw(raw);
      if (!entry?.refresh_token) return { ok: false, message: 'no refresh token stored', needsRelogin: true };

      const refreshed = await grokRefreshGrant(entry);
      if (!refreshed) {
        // Could be transient (network) or permanent (revoked refresh token). We can't
        // always tell, so surface a hint to re-login if it keeps failing.
        return { ok: false, message: 'refresh failed (network or revoked refresh token)', needsRelogin: true };
      }

      // Build the updated entry, then re-wrap using the same structure as the stored secret.
      const updatedEntry: any = { ...entry, key: refreshed.token, refresh_token: refreshed.refreshToken };
      // Update expires_at (ISO 8601, UTC with Z) so isExpired/expires checks stay consistent.
      updatedEntry.expires_at = new Date(Date.now() + refreshed.expiresIn * 1000).toISOString();

      let newRaw: string;
      if (data && typeof data === 'object' && !Array.isArray(data) && !data.key) {
        // Issuer-keyed wrapper { "<issuer>::<uuid>": entry } — replace the matching entry in place.
        const wrapperKey = Object.keys(data).find((k) => data[k] === entry) || Object.keys(data)[0];
        newRaw = JSON.stringify({ ...data, [wrapperKey]: updatedEntry });
      } else {
        // { key, ... } flat form.
        newRaw = JSON.stringify(updatedEntry);
      }
      await writeVaultCredential(vaultUser, provider, newRaw);

      return { ok: true, message: `refreshed (expires ${updatedEntry.expires_at}) [vault synced]` };
    },
  };
}
