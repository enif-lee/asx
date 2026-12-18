import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getLiveProfilePids } from '../platform/process.js';
import { upsertAccount, type AccountRecord } from '../store/accounts.js';
import { atomicWriteText, ensureDir, readJsonSafe } from '../store/fsutil.js';
import { withDirLock } from '../store/lock.js';
import { getLocksDir, getProfileDir } from '../store/paths.js';
import {
  findStashedSuccessor,
  retireStashedSuccessor,
  sha256Hex,
  stashSuccessor,
} from '../store/unclaimed.js';
import {
  computeWindowStart,
  decodeJwtPayload,
  extractOAuthErrorCode,
  isTerminalRefreshError,
  jwtExpiryMs,
  REFRESH_EXPIRY_BUFFER_MS,
  type LoginOptions,
  type ProviderAdapter,
  type QuotaWindow,
  type RefreshResult,
  type ResetCoupon,
  type UsageResult,
  usageTimeout,
} from './types.js';

const execFileAsync = promisify(execFile);
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const CODEX_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';

interface CodexAuth {
  accessToken?: string;
  refreshToken?: string;
  accountId?: string;
  email?: string;
  expiresAtMs?: number | null;
}

function parseCodexAuthJson(data: any): CodexAuth | null {
  if (!data || typeof data !== 'object') return null;

  const tokens = data.tokens && typeof data.tokens === 'object' ? data.tokens : data;
  const accessToken =
    typeof tokens.access_token === 'string'
      ? tokens.access_token
      : typeof data.OPENAI_API_KEY === 'string'
        ? data.OPENAI_API_KEY
        : undefined;
  const refreshToken = typeof tokens.refresh_token === 'string' ? tokens.refresh_token : undefined;
  const idToken = typeof tokens.id_token === 'string' ? tokens.id_token : undefined;
  const claims = idToken ? decodeJwtPayload(idToken) : accessToken ? decodeJwtPayload(accessToken) : null;

  const accountId =
    typeof tokens.account_id === 'string'
      ? tokens.account_id
      : typeof claims?.['https://api.openai.com/auth']?.chatgpt_account_id === 'string'
        ? claims['https://api.openai.com/auth'].chatgpt_account_id
        : undefined;
  const email = typeof claims?.email === 'string' ? claims.email : undefined;

  if (!accessToken) return null;
  return { accessToken, refreshToken, accountId, email, expiresAtMs: jwtExpiryMs(accessToken) };
}

export function readCodexAuth(profileDir: string): CodexAuth | null {
  return parseCodexAuthJson(readJsonSafe<any>(path.join(profileDir, 'auth.json')));
}

function readCodexAuthRaw(profileDir: string): string | null {
  const p = path.join(profileDir, 'auth.json');
  try {
    if (!fs.existsSync(p)) return null;
    const text = fs.readFileSync(p, 'utf8');
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

function codexRefreshFingerprint(raw: string): string {
  try {
    const auth = parseCodexAuthJson(JSON.parse(raw));
    if (auth?.refreshToken) return `rt:${sha256Hex(auth.refreshToken)}`;
  } catch {
    // fall through
  }
  return `full:${sha256Hex(raw)}`;
}

function codexWindowLabel(secs: number | null, fallback: string): string {
  if (secs === 18000) return '5h';
  if (secs === 604800) return '7d';
  if (secs && secs % 86400 === 0) return `${secs / 86400}d`;
  if (secs && secs % 3600 === 0) return `${secs / 3600}h`;
  return fallback;
}

export function parseCodexUsageWindows(payload: any): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  const rl = payload?.rate_limit ?? payload?.rate_limits ?? {};
  const push = (w: any, fallback: string, prefix?: string) => {
    if (!w || typeof w.used_percent !== 'number') return;
    const nowMs = Date.now();
    const endMs =
      typeof w.reset_at === 'number'
        ? w.reset_at * 1000
        : typeof w.reset_after_seconds === 'number'
          ? nowMs + w.reset_after_seconds * 1000
          : null;
    const resetsAt = endMs && Number.isFinite(endMs) ? new Date(endMs).toISOString() : null;
    const secs = typeof w.limit_window_seconds === 'number' ? w.limit_window_seconds : null;
    const winLabel = codexWindowLabel(secs, fallback);
    out.push({
      windowLabel: prefix ? `${prefix} ${winLabel}` : winLabel,
      usedPct: Math.max(0, Math.min(100, w.used_percent)),
      resetsAt,
      windowStart: secs ? computeWindowStart(resetsAt, secs) : null,
    });
  };
  push(rl.primary_window ?? rl.primary, '5h');
  push(rl.secondary_window ?? rl.secondary, '7d');

  // Per-feature buckets (e.g. code-review, spark)
  const additional = payload?.additional_rate_limits;
  const buckets: Array<{ name: string; rl: any }> = [];
  if (Array.isArray(additional)) {
    for (const a of additional) {
      const aRl = a?.rate_limit ?? a?.rateLimit;
      const name = a?.limit_name ?? a?.limitName ?? a?.metered_feature ?? a?.meteredFeature;
      if (aRl && name) buckets.push({ name: String(name), rl: aRl });
    }
  } else if (additional && typeof additional === 'object') {
    for (const [name, v] of Object.entries<any>(additional)) {
      const aRl = v?.rate_limit ?? v?.rateLimit ?? v;
      if (aRl && typeof aRl === 'object') buckets.push({ name, rl: aRl });
    }
  }
  for (const { name, rl: aRl } of buckets) {
    push(aRl.primary_window ?? aRl.primary, name, name);
    push(aRl.secondary_window ?? aRl.secondary, name, name);
  }

  // Extra-usage credits balance
  const credits = payload?.credits;
  const balance =
    typeof credits?.balance === 'number'
      ? credits.balance
      : typeof credits?.balance === 'string' && credits.balance !== ''
        ? Number(credits.balance)
        : credits?.has_credits === false
          ? 0
          : null;
  // A zero balance carries no information, so it is not shown
  if (balance != null && Number.isFinite(balance) && balance > 0) {
    out.push({
      windowLabel: `credits $${balance.toFixed(2)}`,
      usedPct: 0,
      resetsAt: null,
      windowStart: null,
    });
  }

  return out;
}

export function parseCodexResetCoupons(creditsPayload: any, usagePayload?: any): ResetCoupon[] | undefined {
  if (creditsPayload && typeof creditsPayload === 'object') {
    const grouped = new Map<string, ResetCoupon>();
    let total = 0;
    const credits = Array.isArray(creditsPayload.credits) ? creditsPayload.credits : [];
    for (const c of credits) {
      if (!c || typeof c !== 'object') continue;
      if (typeof c.status === 'string' && c.status !== 'available') continue;
      if (c.redeemed_at != null) continue;
      const label = typeof c.title === 'string' && c.title.trim() ? c.title.trim() : 'Full reset';
      const expiresAt = typeof c.expires_at === 'string' && c.expires_at ? c.expires_at : null;
      const key = `${label}\0${expiresAt ?? ''}`;
      const cur = grouped.get(key);
      if (cur) cur.remaining += 1;
      else grouped.set(key, { label, remaining: 1, expiresAt });
      total += 1;
    }
    const avail = creditsPayload.available_count;
    if (typeof avail === 'number' && Number.isFinite(avail)) {
      if (avail <= 0) return [];
      if (avail > total) {
        const key = `Full reset\0`;
        const cur = grouped.get(key);
        if (cur) cur.remaining += avail - total;
        else grouped.set(key, { label: 'Full reset', remaining: avail - total, expiresAt: null });
      }
    }
    return [...grouped.values()].sort((a, b) => (a.expiresAt ?? '\uffff').localeCompare(b.expiresAt ?? '\uffff'));
  }

  const fallbackCount = usagePayload?.rate_limit_reset_credits?.available_count;
  if (typeof fallbackCount === 'number' && Number.isFinite(fallbackCount)) {
    return fallbackCount > 0 ? [{ label: 'Full reset', remaining: fallbackCount, expiresAt: null }] : [];
  }
  return undefined;
}

export const codexProvider: ProviderAdapter = {
  id: 'codex',
  kind: 'native_profile',
  binary: 'codex',
  envHomeKey: 'CODEX_HOME',

  async login(accountName: string, options: LoginOptions = {}): Promise<AccountRecord> {
    const profileDir = getProfileDir('codex', accountName);
    ensureDir(profileDir, 0o700);

    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: profileDir };
    delete env.OPENAI_API_KEY;

    const res = spawnSync('codex', ['login'], {
      stdio: 'inherit',
      env,
      cwd: profileDir,
    });
    if (res.error) throw new Error(`Failed to execute 'codex': ${res.error.message}`);
    if (res.status !== 0) throw new Error(`codex login exited with code ${res.status ?? 1}`);

    const auth = readCodexAuth(profileDir);
    if (!auth?.accessToken) {
      throw new Error(`codex login completed, but no auth.json token was found in ${profileDir}`);
    }

    return upsertAccount(
      {
        name: accountName,
        provider: 'codex',
        kind: 'native_profile',
        label: options.label ?? auth.email,
        profileDir,
        identity: {
          email: auth.email,
          accountUuid: auth.accountId,
        },
      },
      { setActive: true },
    );
  },

  hasCredential(account: AccountRecord): boolean {
    const profileDir = account.profileDir ?? getProfileDir('codex', account.name);
    return Boolean(readCodexAuth(profileDir)?.accessToken);
  },

  async fetchUsage(account: AccountRecord, signal?: AbortSignal): Promise<UsageResult> {
    const profileDir = account.profileDir ?? getProfileDir('codex', account.name);
    const auth = readCodexAuth(profileDir);
    if (!auth?.accessToken) {
      return { ok: false, windows: [], error: 'No Codex credential stored' };
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'asx/2.0',
    };
    if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;

    try {
      const [usageSettled, creditsSettled] = await Promise.allSettled([
        fetch(CODEX_USAGE_URL, { headers, signal: usageTimeout(signal) }),
        fetch(CODEX_RESET_CREDITS_URL, { headers, signal: usageTimeout(signal) }),
      ]);
      if (usageSettled.status === 'rejected') throw usageSettled.reason;
      const res = usageSettled.value;
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          windows: [],
          httpStatus: res.status,
          unauthorized: res.status === 401,
          error: `HTTP ${res.status}`,
        };
      }
      if (!res.ok) {
        return { ok: false, windows: [], httpStatus: res.status, error: `HTTP ${res.status}` };
      }
      const data = await res.json();
      let creditsData: any = null;
      if (creditsSettled.status === 'fulfilled' && creditsSettled.value.ok) {
        creditsData = await creditsSettled.value.json().catch(() => null);
      }
      const resets = parseCodexResetCoupons(creditsData, data);
      return { ok: true, windows: parseCodexUsageWindows(data), ...(resets !== undefined ? { resets } : {}) };
    } catch (err: any) {
      return { ok: false, windows: [], error: err?.message ?? String(err) };
    }
  },

  async refreshIfIdle(
    account: AccountRecord,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<RefreshResult> {
    const profileDir = account.profileDir ?? getProfileDir('codex', account.name);
    if (getLiveProfilePids(profileDir).length > 0) {
      return { ok: false, skippedBusy: true, error: 'Profile has a running Codex session; refresh skipped' };
    }

    // Fast path before acquiring locks on proactive checks when the token is still fresh
    if (!options.force) {
      const quick = readCodexAuth(profileDir);
      if (!quick) return { ok: false, needsRelogin: true, error: 'No Codex auth.json stored' };
      if (!quick.refreshToken || quick.expiresAtMs == null || Date.now() + REFRESH_EXPIRY_BUFFER_MS < quick.expiresAtMs) {
        return { ok: true, refreshed: false };
      }
    }

    const authPath = path.join(profileDir, 'auth.json');
    const lockDir = path.join(getLocksDir(), `consume-${account.name}.lock`);
    try {
      return await withDirLock(
        lockDir,
        async () => {
          if (getLiveProfilePids(profileDir).length > 0) {
            return { ok: false, skippedBusy: true, error: 'Profile became active; refresh skipped' };
          }

          let currentRaw = readCodexAuthRaw(profileDir);
          let adopted = false;
          if (currentRaw) {
            const fp = codexRefreshFingerprint(currentRaw);
            const stashed = findStashedSuccessor(account.name, 'codex', fp);
            if (stashed) {
              atomicWriteText(authPath, stashed.credentials, 0o600);
              retireStashedSuccessor(stashed.id);
              currentRaw = stashed.credentials;
              adopted = true;
            }
          }
          if (!currentRaw) {
            return { ok: false, needsRelogin: true, error: 'No Codex auth.json stored' };
          }

          let root: any;
          try {
            root = JSON.parse(currentRaw);
          } catch {
            return { ok: false, needsRelogin: true, error: 'Corrupt Codex auth.json' };
          }
          const auth = parseCodexAuthJson(root);
          if (!auth?.accessToken) {
            return { ok: false, needsRelogin: true, error: 'No Codex access token stored' };
          }
          if (adopted && auth.expiresAtMs != null && Date.now() + REFRESH_EXPIRY_BUFFER_MS < auth.expiresAtMs) {
            return { ok: true, refreshed: true };
          }
          if (!options.force && (auth.expiresAtMs == null || Date.now() + REFRESH_EXPIRY_BUFFER_MS < auth.expiresAtMs)) {
            return { ok: true, refreshed: false };
          }
          if (options.signal?.aborted) {
            return { ok: false, error: 'Aborted' };
          }

          // Primary path: direct OAuth refresh_token grant (same client_id/endpoint as Codex CLI & OpenUsage)
          if (auth.refreshToken) {
            const consumedFp = codexRefreshFingerprint(currentRaw);
            let tokenJson: any;
            try {
              const body =
                'grant_type=refresh_token' +
                `&client_id=${encodeURIComponent(CODEX_OAUTH_CLIENT_ID)}` +
                `&refresh_token=${encodeURIComponent(auth.refreshToken)}`;
              const res = await fetch(CODEX_OAUTH_TOKEN_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body,
                signal: AbortSignal.timeout(20_000),
              });
              if (!res.ok) {
                const errBody = await res.text().catch(() => '');
                const code = extractOAuthErrorCode(errBody);
                const terminal = isTerminalRefreshError(res.status, errBody);
                return {
                  ok: false,
                  needsRelogin: terminal,
                  error: code ? `Token refresh failed (${code})` : `Token refresh failed (HTTP ${res.status})`,
                };
              }
              tokenJson = await res.json();
            } catch (err: any) {
              return { ok: false, error: `Network error during refresh: ${err?.message ?? err}` };
            }

            if (typeof tokenJson?.access_token !== 'string' || !tokenJson.access_token) {
              return { ok: false, error: 'Refresh response missing access_token' };
            }

            const target = root.tokens && typeof root.tokens === 'object' ? root.tokens : root;
            target.access_token = tokenJson.access_token;
            if (typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token) {
              target.refresh_token = tokenJson.refresh_token;
            }
            if (typeof tokenJson.id_token === 'string' && tokenJson.id_token) {
              target.id_token = tokenJson.id_token;
            }
            root.last_refresh = new Date().toISOString();
            const nextRaw = JSON.stringify(root, null, 2) + '\n';

            if (!fs.existsSync(profileDir)) {
              return { ok: false, error: 'Profile removed during refresh' };
            }
            try {
              const latest = readCodexAuthRaw(profileDir);
              if (!latest || codexRefreshFingerprint(latest) === consumedFp) {
                atomicWriteText(authPath, nextRaw, 0o600);
                return { ok: true, refreshed: true };
              }
              stashSuccessor(account.name, 'codex', consumedFp, nextRaw, 'cas-mismatch');
              return { ok: false, error: 'Refreshed Codex token stashed due to concurrent modification' };
            } catch (err: any) {
              stashSuccessor(account.name, 'codex', consumedFp, nextRaw, 'persist-failed');
              return { ok: false, error: `Refreshed Codex token stashed after persist error: ${err?.message ?? err}` };
            }
          }

          // Fallback when no refresh_token is stored: async CLI doctor check on reactive 401
          if (!options.force) {
            return { ok: true, refreshed: false };
          }
          const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: profileDir };
          delete env.OPENAI_API_KEY;
          try {
            await execFileAsync('codex', ['doctor', '--summary'], {
              env,
              signal: options.signal,
              timeout: 20_000,
            });
          } catch {
            // check whether auth.json was still updated
          }
          const after = readCodexAuth(profileDir)?.accessToken;
          if (!after) return { ok: false, needsRelogin: true, error: 'No Codex auth.json after refresh' };
          return { ok: true, refreshed: after !== auth.accessToken };
        },
        { timeoutMs: 10_000, stalenessMs: 45_000, signal: options.signal },
      );
    } catch (err: any) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  },

  cleanup(account: AccountRecord): void {
    const profileDir = account.profileDir ?? getProfileDir('codex', account.name);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  },
};
