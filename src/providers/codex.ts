import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { setSecret, getSecret } from '../storage/secure-store.js';
import { addAccount } from '../storage/account-store.js';
import { getCodexAuthPath, ensureDirFor } from '../utils/platform.js';
import { getProfileHome } from '../storage/profile-home.js';
import { renderUsageBar, formatReset, elapsedFromEndAndWindow } from '../utils/bar.js';
import { decodeJwtClaims } from '../utils/jwt.js';

// Codex windows report reset_at (unix seconds) or reset_after_seconds (relative).
function codexReset(w: any): string {
  if (w?.reset_at) return formatReset(w.reset_at * 1000);
  if (w?.reset_after_seconds) return formatReset(Date.now() + w.reset_after_seconds * 1000);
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
// order), with real windowStart derived from limit_window_seconds.
export function mapCodexQuotas(payload: any): Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> {
  const rl = payload?.rate_limit || payload?.rate_limits || {};
  const primary = rl.primary_window || rl.primary;
  const secondary = rl.secondary_window || rl.secondary;
  const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
  const push = (w: any, fallback: string) => {
    if (!w || typeof w.used_percent !== 'number') return;
    const nowMs = Date.now();
    const endMs = codexWindowEndMs(w, nowMs);
    const secs = typeof w.limit_window_seconds === 'number' ? w.limit_window_seconds : null;
    out.push({
      label: codexWindowLabel(w, fallback),
      used: w.used_percent,
      limit: 100,
      resetsAt: endMs ? new Date(endMs).toISOString() : undefined,
      windowStart: endMs && secs ? new Date(endMs - secs * 1000).toISOString() : undefined,
    });
  };
  push(primary, '5h');
  push(secondary, '7d');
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

function extractCodexEmail(authJson: string): string | undefined {
  try {
    const data = JSON.parse(authJson);
    if (data.email) return data.email;
    const claims = decodeJwtClaims(data?.tokens?.id_token);
    return claims?.email || claims?.email_address;
  } catch {
    return undefined;
  }
}

const P = 'codex';

function readCodexAuth(p = getCodexAuthPath()): string | null {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

function writeCodexAuth(raw: string, p = getCodexAuthPath()) {
  ensureDirFor(p);
  fs.writeFileSync(p, raw);
  try { fs.chmodSync(p, 0o600); } catch {}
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
  try {
    const stored = await getSecret(P, accountName);
    if (!stored) return false;

    // The profile home IS this account's CODEX_HOME and its auth.json is the SSOT,
    // so native Codex refreshes the tokens in place — no temp copy, no sync-back,
    // and it never touches the shared ~/.codex.
    const home = getProfileHome(P, accountName);
    const authPath = path.join(home, 'auth.json');
    const env = { ...process.env, CODEX_HOME: home };

    // `codex doctor --summary` validates auth.credentials and makes Codex perform
    // its internal refresh (using the refresh_token) if the access token is expired
    // or near expiry, writing the fresh tokens back to auth.json.
    try {
      execSync('codex doctor --summary', { env, stdio: 'ignore', timeout: 20000 });
    } catch {
      // Non-fatal. Even if doctor reports issues, refresh may have occurred.
      // As a fallback also try the lighter status command.
      try {
        execSync('codex login status', { env, stdio: 'ignore', timeout: 8000 });
      } catch {}
    }

    // Re-snapshot whatever is now in the SSOT file (should contain refreshed tokens).
    const fresh = readCodexAuth(authPath);
    if (!fresh) return false;

    const email = extractCodexEmail(fresh);
    addAccount({ provider: P, name: accountName, label: accountName, email });
    // If the shared ~/.codex default still holds this account's old creds, update it too.
    if (readCodexAuth() === stored) writeCodexAuth(fresh);

    return true;
  } catch {
    return false;
  }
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
    res = await fetch(url, { headers });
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
    const r = codexReset(primary);
    const elapsed = codexWindowElapsed(primary, nowMs);
    output += `\n  ${codexWindowLabel(primary, '5h')}: ${renderUsageBar(used, elapsed)} used ${used.toFixed(1)}%${r ? ` - ${r}` : ''}`;
  }
  if (secondary && typeof secondary.used_percent === 'number') {
    const used = secondary.used_percent;
    const r = codexReset(secondary);
    const elapsed = codexWindowElapsed(secondary, nowMs);
    output += `\n  ${codexWindowLabel(secondary, '7d')}: ${renderUsageBar(used, elapsed)} used ${used.toFixed(1)}%${r ? ` - ${r}` : ''}`;
  }

  return output;
}

export const codexAdapter: ProviderAdapter = {
  name: P,
  async loadCurrent(name: string, label?: string) {
    const cur = readCodexAuth();
    if (!cur) throw new Error('No ~/.codex/auth.json found. Login with `codex` first.');
    const email = extractCodexEmail(cur);
    await setSecret(P, name, cur);

    addAccount({ provider: P, name, label: label || name, email });
  },
  async switchTo(name: string) {
    const s = await getSecret(P, name);
    if (!s) throw new Error('Account not found');
    writeCodexAuth(s);
    const { setActive } = await import('../storage/account-store.js');
    setActive(P, name);
  },
  async isExpired(accountName?: string) {
    const raw = await getSecret(P, accountName || '');
    if (!raw) return false;
    try {
      const t = (JSON.parse(raw).tokens) || {};
      const claims = decodeJwtClaims(t.access_token || t.id_token);
      return !!claims && typeof claims.exp === 'number' && claims.exp * 1000 < Date.now() + 60_000;
    } catch { return false; }
  },

  async refresh(accountName?: string) {
    // Reuse Codex's own refresh flow (writes to native location, runs codex, reloads).
    const did = await attemptCodexNativeRefresh(accountName || '');
    return did
      ? { ok: true, message: 'refreshed via native codex' }
      : { ok: false, message: 'native refresh failed', needsRelogin: true };
  },

  async getUsage(accountName?: string) {
    const name = accountName || '';
    try {
      let raw = await getSecret(P, name);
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

      // If it failed with an auth-related error, attempt indirect native refresh:
      //  - write the snapshot to native location
      //  - let `codex login status` (or equivalent) run Codex's own refresh using its refresh_token
      //  - re-load the (now refreshed) credential back into the asx vault
      //  - retry the usage fetch once
      const looksLikeAuthFail = /live usage fetch failed: (401|403)/.test(output) ||
        /auth|token|expired|unauthorized|invalid/i.test(output);

      if (looksLikeAuthFail) {
        const didRefresh = await attemptCodexNativeRefresh(name);
        if (didRefresh) {
          raw = await getSecret(P, name);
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
          const raw2 = await getSecret(P, name);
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
      const raw = await getSecret(P, accountName).catch(() => null);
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
    if (!fetched.payload) {
      // Mirror getUsage: one native-refresh retry on auth failure.
      const did = await attemptCodexNativeRefresh(accountName).catch(() => false);
      if (!did) return [];
      const retry = await loadToken();
      if (!retry) return [];
      fetched = await fetchCodexUsagePayload(retry.token, retry.accountId);
      if (!fetched.payload) return [];
    }
    return mapCodexQuotas(fetched.payload);
  },

  async getCurrentEmail() {
    const cur = readCodexAuth();
    return cur ? extractCodexEmail(cur) : undefined;
  },

  async getCurrentCredential() {
    return readCodexAuth();
  },

  async clearCurrent() {
    const p = getCodexAuthPath();
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch {}
    }
  },

  getLoginCommand() {
    return ['codex'];
  },
};
