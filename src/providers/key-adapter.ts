import fs from 'node:fs';
import { setSecret, getSecret } from '../storage/secure-store.js';
import { addAccount, setActive, getAccount } from '../storage/account-store.js';
import { renderUsageBar, formatReset, elapsedFromRange } from '../utils/bar.js';
import { decodeJwtClaims } from '../utils/jwt.js';
import { ensureDirFor, getGrokAuthPath, getGrokVersion } from '../utils/platform.js';
import type { ProviderAdapter } from './base.js';

const ZAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4';
const ZAI_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';

function getEnvKey(provider: string): string | undefined {
  const prefix = provider.toUpperCase();
  return process.env[`${prefix}_API_KEY`]
    || process.env[`${prefix}_KEY`]
    || (provider === 'grok' ? process.env.XAI_API_KEY : undefined);
}

function getGrokAuthFile(): any | undefined {
  try {
    const grokPath = getGrokAuthPath();
    if (fs.existsSync(grokPath)) {
      return JSON.parse(fs.readFileSync(grokPath, 'utf8'));
    }
  } catch {}
  return undefined;
}

function getGrokAuth(): any | undefined {
  const data = getGrokAuthFile();
  if (!data || typeof data !== 'object') return undefined;
  if (data.key) return data;
  return Object.values(data)[0] as any;
}

function parseJson(raw: string): any | undefined {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function grokAuthFileFromCredential(raw: string): any {
  const data = parseJson(raw);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (data.key) return { asx: data };
    return data;
  }
  return { asx: { key: raw } };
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

function writeGrokAuth(raw: string): void {
  const p = getGrokAuthPath();
  ensureDirFor(p);
  fs.writeFileSync(p, JSON.stringify(grokAuthFileFromCredential(raw)), { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch {}
}

function tryExtractGrokEmail(): string | undefined {
  const auth = getGrokAuth();
  return auth?.email;
}

function parseGrokTokenInfo(token: string): any {
  if (!token || !token.startsWith('ey')) return null;
  return decodeJwtClaims(token);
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

function parsePercent(value: any): number | null {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(n)) return null;
  return n <= 1 && !String(value).trim().endsWith('%') ? n * 100 : n;
}

export interface ZaiQuotaWindow {
  remainingPct: number;
  usedPct: number;
  resetsAt?: string;
}

/**
 * Z.AI monitor `percentage` is remaining quota, not consumed.
 * Convert at this boundary so CLI bars and gateway windows share one mapping.
 */
export function mapZaiRemainingToUsed(tokenLimit: any): ZaiQuotaWindow | null {
  const remainingPct = parsePercent(tokenLimit?.percentage);
  if (remainingPct == null) return null;
  const usedPct = Math.max(0, Math.min(100, 100 - remainingPct));
  const resetsAt = typeof tokenLimit?.nextResetTime === 'string' && tokenLimit.nextResetTime
    ? tokenLimit.nextResetTime
    : undefined;
  return { remainingPct, usedPct, resetsAt };
}

export function zaiQuotaFromMonitorPayload(payload: any): ZaiQuotaWindow | null {
  const limits = payload?.data?.limits || payload?.limits || [];
  const tokenLimit = Array.isArray(limits) ? limits.find((x: any) => x?.type === 'TOKENS_LIMIT') : null;
  return mapZaiRemainingToUsed(tokenLimit);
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

  const weeklyPct = grokNumVal(get(cred, 'creditUsagePercent', 'credit_usage_percent'));
  const period = get(cred, 'currentPeriod', 'current_period') || {};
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

function shortGrokProduct(name: string): string {
  if (name === 'GrokBuild') return 'build';
  if (name === 'Api' || name === 'API') return 'api';
  if (name === 'GrokChat') return 'chat';
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Render a billing snapshot in asx's `used X%` bar style (weekly first). */
export function formatGrokBilling(snap: GrokBillingSnapshot, nowMs = Date.now()): string {
  const lines: string[] = [];
  const weeklyElapsed = elapsedFromRange(nowMs, snap.weeklyStart, snap.weeklyEnd);
  if (snap.weeklyPct != null) {
    const used = snap.weeklyPct;
    const r = snap.weeklyEnd ? formatReset(snap.weeklyEnd, nowMs) : '';
    lines.push(`7d: ${renderUsageBar(used, weeklyElapsed)} used ${used.toFixed(1)}%${r ? ` - ${r}` : ''}`);
    for (const p of snap.products) {
      lines.push(`7d/${shortGrokProduct(p.name)}: ${renderUsageBar(p.pct, weeklyElapsed)} used ${p.pct.toFixed(1)}%`);
    }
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
    throw new Error(`ZAI endpoint test failed (${res.status} ${res.statusText}${detail ? `: ${detail}` : ''})`);
  }
}

async function resolveKeyAdapterSecret(provider: string, accountName?: string): Promise<string | null> {
  const key: string | null = await getSecret(provider, accountName || '');
  if (key || provider !== 'grok') return key;
  const env = process.env.XAI_API_KEY || process.env['XAI_API_KEY'];
  if (env) return env;
  // Fallback for Grok accounts loaded from ~/.grok/auth.json (no XAI env)
  return getGrokAuth()?.key || null;
}

interface GrokBillingFetch {
  defBody: any;
  credBody: any;
  rejectedStatus: number | null;
  unreachable: boolean;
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
  return {
    defBody,
    credBody,
    rejectedStatus,
    unreachable: !defRes && !credRes,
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
  } catch {
    return [];
  }
  if (!fetched.defBody && !fetched.credBody) return [];
  const snap = parseGrokBilling(fetched.defBody, fetched.credBody);
  // Mirror text order: weekly, product breakdown, monthly allowance.
  const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
  if (snap.weeklyPct != null) {
    out.push({ label: '7d', used: snap.weeklyPct, limit: 100, resetsAt: snap.weeklyEnd, windowStart: snap.weeklyStart });
    for (const p of snap.products) {
      out.push({ label: `7d/${shortGrokProduct(p.name)}`, used: p.pct, limit: 100, resetsAt: snap.weeklyEnd, windowStart: snap.weeklyStart });
    }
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
  try {
    const res = await fetch(ZAI_QUOTA_URL, {
      headers: {
        Authorization: key,
        'Accept-Language': 'en-US,en',
        'Content-Type': 'application/json',
      },
    });
    if (!res.ok) return [];
    const q = zaiQuotaFromMonitorPayload(await res.json());
    if (!q) return [];
    return [{
      label: '5h',
      used: q.usedPct,
      limit: 100,
      resetsAt: q.resetsAt,
    }];
  } catch {
    return [];
  }
}

export function createKeyAdapter(provider: string): ProviderAdapter {
  return {
    name: provider,
    async loadCurrent(accountName: string, label?: string) {
      // Prefer real key from env so it gets stored in the single vault (matching openusage credential handling).
      let val = getEnvKey(provider);
      if (!val && provider === 'grok') {
        // For Grok consumer/CLI accounts, read the token from ~/.grok/auth.json
        // (openusage appears to use this for subscription quota without XAI_API_KEY env)
        const auth = getGrokAuthFile();
        if (auth) {
          // Store the full auth file so the native CLI issuer key is preserved.
          val = JSON.stringify(auth);
        }
      }
      if (!val) val = 'demo-key-' + accountName; // demo only
      let email: string | undefined;
      if (provider === 'grok') {
        email = tryExtractGrokEmail();
      }
      await setSecret(provider, accountName, val);

      addAccount({ provider, name: accountName, label: label || accountName, email });
    },
    async login(accountName: string, label?: string) {
      if (provider !== 'zai') throw new Error(`Login flow is not supported for provider '${provider}'.`);
      const envKey = process.env.ASX_ZAI_API_KEY;
      const key = (envKey || await (async () => {
        const { password } = await import('@inquirer/prompts');
        return password({ message: 'Paste Z.AI API key:' });
      })()).trim();
      if (!key) throw new Error('No Z.AI API key provided.');

      await testZaiKey(key);
      await setSecret(provider, accountName, key);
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
              return `Grok session rejected (HTTP ${rejectedStatus}) — run \`grok login\` then \`asx login grok\``;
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
          // inference keys cannot call. Show metadata + rate-limit headers,
          // plus prepaid balance when a management key is configured.
          const lines: string[] = [];
          let teamId: string | undefined;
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
                if (kinfo.team_id) { parts.push(`team=${kinfo.team_id}`); teamId = kinfo.team_id; }
                if (kinfo.api_key_disabled) parts.push('disabled');
                else if (kinfo.api_key_blocked || kinfo.team_blocked) parts.push('blocked');
                if (parts.length) lines.push(parts.join(' '));
              }
            }
          } catch {}

          const mgmtKey = process.env.XAI_MANAGEMENT_KEY || process.env.XAI_MANAGEMENT_API_KEY;
          const mgmtTeam = teamId || process.env.XAI_TEAM_ID;
          if (mgmtKey && mgmtTeam) {
            try {
              const balRes = await fetch(`https://management-api.x.ai/v1/billing/teams/${mgmtTeam}/prepaid/balance`, {
                headers: { Authorization: `Bearer ${mgmtKey}` },
              });
              if (balRes.ok) {
                const bal: any = await balRes.json().catch(() => null);
                const totalCents = grokNumVal(bal?.total);
                if (totalCents != null) {
                  // Ledger is inverted: remaining credit shows as negative cents.
                  const remaining = Math.abs(totalCents) / 100;
                  lines.push(`balance=$${remaining.toFixed(2)}`);
                }
              }
            } catch {}
          }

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
            return `Grok key (no live quota — set XAI_MANAGEMENT_KEY + XAI_TEAM_ID for prepaid balance)`;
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
          if (!res.ok) return `ZAI usage fetch failed: ${res.status}`;

          const payload: any = await res.json();
          const q = zaiQuotaFromMonitorPayload(payload);
          if (!q) return 'ZAI usage (no token quota returned)';
          const reset = q.resetsAt ? formatReset(q.resetsAt) : '';
          return `5h: ${renderUsageBar(q.usedPct)} used ${q.usedPct.toFixed(1)}%${reset ? ` - ${reset}` : ''}`;
        }

        // generic key provider - minimal info
        return 'API key stored';
      } catch (e: any) {
        return `API key fetch error: ${e.message || e}`;
      }
    },

    ...(provider === 'grok' ? { getQuotas: fetchGrokQuotas } : {}),
    ...(provider === 'zai' ? { getQuotas: fetchZaiQuotas } : {}),

    async getCurrentEmail() {
      if (provider === 'grok') {
        return tryExtractGrokEmail();
      }
      return undefined;
    },

    async getCurrentCredential() {
      if (provider === 'grok') {
        const auth = getGrokAuthFile();
        return auth ? JSON.stringify(auth) : null;
      }
      // For other key providers (e.g. zai), prefer the env if present
      return getEnvKey(provider) || null;
    },

    async clearCurrent() {
      if (provider === 'grok') {
        try { fs.rmSync(getGrokAuthPath(), { force: true }); } catch {}
      }
      // Other API-key providers have no local persistent session to clear.
    },

    getLoginCommand() {
      if (provider === 'grok') return ['grok', 'login'];
      return null;
    },

    // grok OIDC accounts store a JWT (key) + refresh_token. Detect expiry from the
    // JWT exp claim (60s skew), like the codex/claude adapters. Pure API keys
    // (no refresh path) are treated as never-expiring.
    async isExpired(accountName?: string) {
      if (provider !== 'grok') return false;
      const raw = await getSecret(provider, accountName || '');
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
    // to the asx vault (preserving the original issuer-keyed wrapper), and pushed
    // to the native ~/.grok/auth.json if it holds this account's old credential.
    async refresh(accountName?: string) {
      if (provider !== 'grok') return { ok: true, message: 'no refresh needed (api key)' };
      const name = accountName || '';
      const raw = await getSecret(provider, name);
      if (!raw) return { ok: false, message: 'no stored credential' };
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
      await setSecret(provider, name, newRaw);

      // Leftover system-typed records used ~/.grok/auth.json as the native home.
      // Vault accounts keep the credential in the secure store only.
      let syncedNative = false;
      try {
        const acc = getAccount(provider, name);
        const isSystem = acc?.profileType === 'system';
        if (isSystem) {
          writeGrokAuth(newRaw);
          syncedNative = true;
        }
      } catch {}

      return { ok: true, message: `refreshed (expires ${updatedEntry.expires_at})${syncedNative ? ' [native synced]' : ''}` };
    },
  };
}
