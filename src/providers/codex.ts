import { readVaultCredential } from '../docker/credentials.js';
import { renderUsageBar, formatReset, elapsedFromEndAndWindow } from '../utils/bar.js';
import { decodeJwtClaims } from '../utils/jwt.js';
import { readVaultAccountCredential } from './vault-credential.js';
import { QuotaFetchError } from '../gateway/quota-cache.js';

// Codex windows report reset_at (unix seconds) or reset_after_seconds (relative).
function codexReset(w: any, nowMs = Date.now()): string {
  if (w?.reset_at) return formatReset(w.reset_at * 1000, nowMs);
  if (w?.reset_after_seconds) return formatReset(nowMs + w.reset_after_seconds * 1000, nowMs);
  return '';
}

function codexWindowEndMs(w: any, nowMs: number): number | null {
  if (w?.reset_at) {
    const t = Number(w.reset_at) * 1000;
    return Number.isFinite(t) && t > 0 ? t : null;
  }
  if (typeof w?.reset_after_seconds === 'number' && Number.isFinite(w.reset_after_seconds)) {
    return nowMs + w.reset_after_seconds * 1000;
  }
  return null;
}

function codexWindowElapsed(w: any, nowMs: number): number | null {
  return elapsedFromEndAndWindow(nowMs, codexWindowEndMs(w, nowMs), w?.limit_window_seconds);
}

// Structured quotas for the dashboard: primary then secondary (mirrors text
// order), with real windowStart derived from limit_window_seconds. Also maps
// per-feature buckets (additional_rate_limits — code-review, spark, ...) and the
// extra-usage credits balance.
export function mapCodexQuotas(payload: any): Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> {
  const rl = payload?.rate_limit || payload?.rate_limits || {};
  const primary = rl.primary_window || rl.primary;
  const secondary = rl.secondary_window || rl.secondary;
  const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
  const push = (w: any, fallback: string, namePrefix?: string) => {
    if (!w || typeof w.used_percent !== 'number') return;
    const nowMs = Date.now();
    const endMs = codexWindowEndMs(w, nowMs);
    const secs = typeof w.limit_window_seconds === 'number' ? w.limit_window_seconds : null;
    out.push({
      label: [namePrefix, codexWindowLabel(w, fallback)].filter(Boolean).join(' '),
      used: w.used_percent,
      limit: 100,
      resetsAt: endMs ? new Date(endMs).toISOString() : undefined,
      windowStart: endMs && secs ? new Date(endMs - secs * 1000).toISOString() : undefined,
    });
  };
  push(primary, '5h');
  push(secondary, '7d');

  // Per-feature rate buckets: /wham/usage returns an array of
  // {limit_name, metered_feature, rate_limit:{primary_window, secondary_window}};
  // the websocket quota event uses the equivalent object keyed by name.
  const additional = payload?.additional_rate_limits;
  const buckets: Array<{ name: string; rl: any }> = [];
  if (Array.isArray(additional)) {
    for (const a of additional) {
      const aRl = a?.rate_limit || a?.rateLimit;
      const name = a?.limit_name || a?.limitName || a?.metered_feature || a?.meteredFeature;
      if (aRl && name) buckets.push({ name: String(name), rl: aRl });
    }
  } else if (additional && typeof additional === 'object') {
    for (const [name, v] of Object.entries<any>(additional)) {
      const aRl = v?.rate_limit || v?.rateLimit || v;
      if (aRl && typeof aRl === 'object') buckets.push({ name, rl: aRl });
    }
  }
  for (const { name, rl: aRl } of buckets) {
    push(aRl.primary_window || aRl.primary, name, name);
    push(aRl.secondary_window || aRl.secondary, name, name);
  }

  // Extra-usage credits: balance is remaining dollars, not a depleting window —
  // carried on the label with a 0% bar so the amount is visible but never
  // reads as an exhausted quota.
  const credits = payload?.credits;
  const balance = typeof credits?.balance === 'number' ? credits.balance
    : typeof credits?.balance === 'string' && credits.balance !== '' ? Number(credits.balance)
    : credits?.has_credits === false ? 0
    : null;
  if (balance != null && Number.isFinite(balance)) {
    out.push({ label: `credits $${balance.toFixed(2)}`, used: 0, limit: 100 });
  }
  return out;
}

// Window labels come from the API's limit_window_seconds — NOT from the
// primary/secondary slot. Verified against live payloads: Plus reports
// primary=18000s (5h) + secondary=604800s (7d), while Pro reports
// primary=604800s (7d) + secondary=null (i.e. Pro has no 5h window).
export function codexWindowLabel(w: any, fallback: string): string {
  const secs = typeof w?.limit_window_seconds === 'number' ? w.limit_window_seconds : null;
  if (secs == null) return fallback;
  if (secs === 18000) return '5h';
  if (secs === 604800) return '7d';
  if (secs % 86400 === 0) return `${secs / 86400}d`;
  if (secs % 3600 === 0) return `${secs / 3600}h`;
  return `${Math.max(1, Math.round(secs / 3600))}h`;
}
import type { ProviderAdapter } from './base.js';

const P = 'codex';

/**
 * Trigger Codex's own token refresh inside the vault container: the vault
 * user's auth.json is the single source of truth, and the in-vault `codex`
 * binary refreshes it in place using the stored refresh_token.
 * Returns the fresh credential, or null when unavailable.
 */
async function attemptVaultCodexRefresh(vaultUser: string): Promise<string | null> {
  try {
    const { execInVault } = await import('../docker/container.js');
    try {
      await execInVault(['codex', 'doctor', '--summary'], { user: vaultUser });
    } catch {
      // Non-fatal. Even if doctor reports issues, refresh may have occurred.
      try {
        await execInVault(['codex', 'login', 'status'], { user: vaultUser });
      } catch {}
    }
    return await readVaultCredential(vaultUser, P).catch(() => null);
  } catch {
    return null;
  }
}

function extractPlanFromIdToken(idToken: string) {
  const claims = decodeJwtClaims(idToken);
  if (!claims) return null;
  const auth = claims['https://api.openai.com/auth'] || {};
  return {
    planType: auth.chatgpt_plan_type,
    activeUntil: auth.chatgpt_subscription_active_until,
  };
}

async function attemptCodexNativeRefresh(accountName: string): Promise<boolean> {
  const { raw, vaultUser } = await readVaultAccountCredential(P, accountName);
  if (!raw || !vaultUser) return false;
  return (await attemptVaultCodexRefresh(vaultUser)) != null;
}

async function fetchCodexUsagePayload(
  token: string,
  accountId: string | undefined,
): Promise<{ status: number; payload: any | null }> {
  const url = 'https://chatgpt.com/backend-api/wham/usage';
  const headers: any = {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/json',
    'User-Agent': 'codex-cli',
  };
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  } catch {
    return { status: 0, payload: null };
  }
  if (!res.ok) return { status: res.status, payload: null };
  return { status: res.status, payload: await res.json().catch(() => null) };
}

async function fetchAndFormatCodexUsage(
  token: string,
  accountId: string | undefined,
  originalDataForPlan: any,
  accountName?: string,
): Promise<string> {
  const { status, payload } = await fetchCodexUsagePayload(token, accountId);
  if (!payload) {
    return `live usage fetch failed: ${status}`;
  }

  const rl = payload?.rate_limit || payload?.rate_limits || {};
  const primary = rl.primary_window || rl.primary;
  const secondary = rl.secondary_window || rl.secondary;
  const planType = payload?.plan_type || rl.plan_type || (originalDataForPlan?.tokens?.id_token ? extractPlanFromIdToken(originalDataForPlan.tokens.id_token)?.planType : null);

  const parts: string[] = [];
  if (planType) parts.push(`plan=${planType}`);
  if (rl.limit_reached === true) parts.push('(limit reached)');

  let output = parts.length ? parts.join(' ') : 'subscription-based quota';

  const nowMs = Date.now();
  if (primary && typeof primary.used_percent === 'number') {
    const used = primary.used_percent;
    const r = codexReset(primary, nowMs);
    const elapsed = codexWindowElapsed(primary, nowMs);
    output += `\n  ${codexWindowLabel(primary, '5h')}: ${renderUsageBar(used, elapsed)} used ${used.toFixed(1)}%${r ? ` - ${r}` : ''}`;
  }
  if (secondary && typeof secondary.used_percent === 'number') {
    const used = secondary.used_percent;
    const r = codexReset(secondary, nowMs);
    const elapsed = codexWindowElapsed(secondary, nowMs);
    output += `\n  ${codexWindowLabel(secondary, '7d')}: ${renderUsageBar(used, elapsed)} used ${used.toFixed(1)}%${r ? ` - ${r}` : ''}`;
  }

  return output;
}

export const codexAdapter: ProviderAdapter = {
  name: P,
  async isExpired(accountName?: string) {
    const { raw } = await readVaultAccountCredential(P, accountName);
    if (!raw) return false;
    try {
      const t = (JSON.parse(raw).tokens) || {};
      const claims = decodeJwtClaims(t.access_token || t.id_token);
      return !!claims && typeof claims.exp === 'number' && claims.exp * 1000 < Date.now() + 60_000;
    } catch { return false; }
  },

  async refresh(accountName?: string) {
    // Reuse Codex's own refresh flow inside the vault container.
    const did = await attemptCodexNativeRefresh(accountName || '');
    return did
      ? { ok: true, message: 'refreshed via in-vault codex' }
      : { ok: false, message: 'in-vault refresh failed', needsRelogin: true };
  },

  async getUsage(accountName?: string) {
    const name = accountName || '';
    try {
      let raw = (await readVaultAccountCredential(P, name)).raw;
      if (!raw) return 'No stored credential for this account.';

      let data = JSON.parse(raw);
      let token = data?.tokens?.access_token;
      if (!token) {
        const plan = data?.tokens?.id_token ? extractPlanFromIdToken(data.tokens.id_token) : null;
        if (plan) return `plan=${plan.planType || 'unknown'} active_until=${plan.activeUntil || 'unknown'}`;
        return 'subscription-based quota';
      }

      const accountId = data?.tokens?.account_id || data?.account_id;

      // First attempt with current stored token
      let output = await fetchAndFormatCodexUsage(token, accountId, data, accountName);

      // If it failed with an auth-related error, trigger an in-vault refresh
      // and retry once with the rotated token.
      const looksLikeAuthFail = /live usage fetch failed: (401|403)/.test(output) ||
        /auth|token|expired|unauthorized|invalid/i.test(output);

      if (looksLikeAuthFail) {
        const didRefresh = await attemptCodexNativeRefresh(name);
        if (didRefresh) {
          raw = (await readVaultAccountCredential(P, name)).raw;
          if (raw) {
            data = JSON.parse(raw);
            token = data?.tokens?.access_token;
            const newAccountId = data?.tokens?.account_id || data?.account_id;
            if (token) {
              const retryOutput = await fetchAndFormatCodexUsage(token, newAccountId, data, accountName);
              output = retryOutput;
            }
          }
        }
      }

      return output;
    } catch (e: any) {
      // On unexpected error, still try one auto-refresh + retry
      try {
        const did = await attemptCodexNativeRefresh(name);
        if (did) {
          const raw2 = (await readVaultAccountCredential(P, name)).raw;
          if (raw2) {
            const d2 = JSON.parse(raw2);
            const t2 = d2?.tokens?.access_token;
            const aid2 = d2?.tokens?.account_id || d2?.account_id;
            if (t2) {
              return await fetchAndFormatCodexUsage(t2, aid2, d2, accountName);
            }
          }
        }
      } catch {}
      return `Unable to fetch live usage: ${e.message || e}`;
    }
  },

  async getQuotas(accountName: string) {
    const loadToken = async (): Promise<{ token: string; accountId: string | undefined } | null> => {
      const raw = (await readVaultAccountCredential(P, accountName)).raw;
      if (!raw) return null;
      try {
        const data = JSON.parse(raw);
        const token = data?.tokens?.access_token;
        if (!token) return null;
        return { token, accountId: data?.tokens?.account_id || data?.account_id };
      } catch {
        return null;
      }
    };
    const creds = await loadToken();
    if (!creds) return [];
    let fetched = await fetchCodexUsagePayload(creds.token, creds.accountId);
    const transient = (s: number) => s === 429 || s === 0 || s >= 500;
    if (!fetched.payload && transient(fetched.status)) {
      // Rate limit / server / network: not an auth problem, so no refresh; the gateway backs off.
      throw new QuotaFetchError(`codex usage HTTP ${fetched.status || 'network error'}`, fetched.status);
    }
    if (!fetched.payload) {
      // Mirror getUsage: one in-vault refresh retry on auth failure.
      const did = await attemptCodexNativeRefresh(accountName).catch(() => false);
      if (!did) return [];
      const retry = await loadToken();
      if (!retry) return [];
      fetched = await fetchCodexUsagePayload(retry.token, retry.accountId);
      if (!fetched.payload && transient(fetched.status)) throw new QuotaFetchError(`codex usage HTTP ${fetched.status || 'network error'}`, fetched.status);
      if (!fetched.payload) return [];
    }
    return mapCodexQuotas(fetched.payload);
  },

  getLoginCommand() {
    return ['codex', 'login', '--device-auth'];
  },
};
