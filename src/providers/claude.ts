import { loginEnv, nativeLogin, readOptional, runLogin } from './login.js';
import { promptSecret } from '../ui/secret.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  claudeKeychainService,
  deleteKeychainPassword,
  isMacOS,
  KeychainError,
  readKeychainPassword,
} from '../platform/macos-keychain.js';
import { getLiveProfilePids } from '../platform/process.js';
import { type AccountRecord } from '../store/accounts.js';
import { atomicWriteText, ensureDir, readJsonSafe } from '../store/fsutil.js';
import { withClaudeCredentialLocks, withDirLock } from '../store/lock.js';
import { getLocksDir, getProfileDir } from '../store/paths.js';
import {
  findStashedSuccessor,
  retireStashedSuccessor,
  sha256Hex,
  stashSuccessor,
} from '../store/unclaimed.js';
import {
  computeWindowStart,
  extractOAuthErrorCode,
  isTerminalRefreshError,
  REFRESH_EXPIRY_BUFFER_MS,
  type LoginOptions,
  type ProviderAdapter,
  type QuotaWindow,
  type RefreshResult,
  type ResetCoupon,
  type UsageResult,
  usageTimeout,
} from './types.js';

const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_USAGE_WITH_RESETS_URL = `${CLAUDE_USAGE_URL}?cedar_ember=1`;
const CLAUDE_CLI_USER_AGENT = 'claude-cli/2.1.346 (external, cli)';
const OAUTH_BETA_HEADER = 'oauth-2025-04-20';

export const CLAUDE_SCRUB_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_FORCE_WINDOWS_CREDMAN',
] as const;

interface ClaudeOAuthPayload {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes?: string[];
  subscriptionType?: string;
  rateLimitTier?: string;
  accountUuid?: string;
  organizationUuid?: string;
}

export function extractClaudeOAuth(raw: string | null): ClaudeOAuthPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.claudeAiOauth && typeof parsed.claudeAiOauth === 'object') {
      if (parsed.claudeAiOauth.accessToken != null && typeof parsed.claudeAiOauth.accessToken !== 'string') return null;
      return parsed.claudeAiOauth as ClaudeOAuthPayload;
    }
    return null;
  } catch {
    return null;
  }
}

export function claudeRefreshFingerprint(raw: string): string {
  const oauth = extractClaudeOAuth(raw);
  if (oauth?.refreshToken) return `rt:${sha256Hex(oauth.refreshToken)}`;
  return `full:${sha256Hex(raw)}`;
}

/**
 * Read a Claude isolated profile's credential:
 * 1) macOS hashed Keychain (`Claude Code-credentials-<sha256(NFC(profileDir))[:8]>`)
 * 2) `<profileDir>/.credentials.json` plaintext fallback
 */
export function readClaudeProfileCredential(
  profileDir: string,
): { raw: string | null; keychainUnavailable: boolean } {
  let keychainUnavailable = false;
  if (isMacOS()) {
    try {
      const val = readKeychainPassword(claudeKeychainService(profileDir));
      if (val && val.trim()) return { raw: val, keychainUnavailable: false };
    } catch (err) {
      if (err instanceof KeychainError) {
        keychainUnavailable = true;
      }
    }
  }

  const credPath = path.join(profileDir, '.credentials.json');
  try {
    if (fs.existsSync(credPath)) {
      const text = fs.readFileSync(credPath, 'utf8');
      if (text.trim()) return { raw: text, keychainUnavailable };
    }
  } catch {
    // ignore read error
  }
  return { raw: null, keychainUnavailable };
}

/**
 * Write refreshed credential to an isolated profile:
 * Per design, never author custom-profile hashed Keychain items directly.
 * Delete any stale hashed Keychain item first so Claude Code reads `.credentials.json`
 * and migrates it on its next write.
 */
export function writeClaudeProfileCredential(profileDir: string, raw: string): void {
  if (isMacOS()) {
    const cleared = deleteKeychainPassword(claudeKeychainService(profileDir));
    if (!cleared) {
      throw new Error('Could not clear stale macOS Keychain item; refusing to write shadowed .credentials.json');
    }
  }
  atomicWriteText(path.join(profileDir, '.credentials.json'), raw, 0o600);
}

function readClaudeProfileIdentity(profileDir: string): AccountRecord['identity'] {
  const cfg = readJsonSafe<any>(path.join(profileDir, '.claude.json'));
  const acct = cfg?.oauthAccount;
  if (!acct || typeof acct !== 'object') return undefined;
  return {
    email: typeof acct.emailAddress === 'string' ? acct.emailAddress : undefined,
    accountUuid: typeof acct.accountUuid === 'string' ? acct.accountUuid : undefined,
    organizationUuid: typeof acct.organizationUuid === 'string' ? acct.organizationUuid : undefined,
    organizationName: typeof acct.organizationName === 'string' ? acct.organizationName : undefined,
  };
}

export function parseClaudeUsageWindows(payload: any): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const push = (label: string, w: any, windowSecs: number) => {
    if (!w || typeof w !== 'object') return;
    const rawPct =
      typeof w.utilization_precise === 'number'
        ? w.utilization_precise
        : typeof w.utilization === 'number'
          ? w.utilization
          : null;
    if (rawPct === null || !Number.isFinite(rawPct)) return;
    const usedPct = rawPct <= 1 && rawPct >= 0 && w.utilization_is_fraction ? rawPct * 100 : rawPct;
    const resetsAt = typeof w.resets_at === 'string' ? w.resets_at : typeof w.resetsAt === 'string' ? w.resetsAt : null;
    windows.push({
      windowLabel: label,
      usedPct: Math.max(0, Math.min(100, usedPct)),
      resetsAt,
      windowStart: computeWindowStart(resetsAt, windowSecs),
    });
  };

  push('5h', payload?.five_hour ?? payload?.fiveHour, 5 * 3600);
  push('7d', payload?.seven_day ?? payload?.sevenDay, 7 * 86400);
  push('Sonnet', payload?.seven_day_sonnet ?? payload?.sevenDaySonnet, 7 * 86400);
  push('Opus', payload?.seven_day_opus ?? payload?.sevenDayOpus, 7 * 86400);

  // Scoped weekly limits (e.g. Fable)
  const limits = Array.isArray(payload?.limits) ? payload.limits : [];
  for (const e of limits) {
    if (!e || typeof e !== 'object' || e.kind !== 'weekly_scoped') continue;
    const name = e.scope?.model?.display_name;
    const p =
      typeof e.percent_precise === 'number'
        ? e.percent_precise
        : typeof e.percent === 'number'
          ? e.percent
          : null;
    if (typeof name !== 'string' || !name.trim() || p === null || !Number.isFinite(p)) continue;
    const resetsAt = typeof e.resets_at === 'string' ? e.resets_at : null;
    windows.push({
      windowLabel: name.trim(),
      usedPct: Math.max(0, Math.min(100, p)),
      resetsAt,
      windowStart: computeWindowStart(resetsAt, 7 * 86400),
    });
  }

  // Extra usage spend
  const extra = payload?.extra_usage ?? payload?.extraUsage;
  if (extra && typeof extra === 'object' && extra.is_enabled === true && typeof extra.used_credits === 'number' && extra.used_credits > 0) {
    const used = Math.round(extra.used_credits) / 100;
    windows.push({
      windowLabel: `Extra $${used.toFixed(2)}`,
      // An amount, not a quota window: shown as text, never counted as usage
      usedPct: 0,
      resetsAt: null,
      windowStart: null,
    });
  }

  return windows;
}

function claudeResetGrantLabel(grant: any): string {
  const clears: string[] = Array.isArray(grant?.clears) ? grant.clears.map(String) : [];
  let base: string;
  if (clears.includes('seven_day') && clears.includes('five_hour')) base = 'Full reset';
  else if (clears.includes('seven_day')) base = 'Weekly reset';
  else if (clears.includes('five_hour')) base = '5h reset';
  else if (clears.includes('seven_day_overage_included')) base = 'Fable reset';
  else if (clears.includes('seven_day_sonnet')) base = 'Sonnet reset';
  else if (clears.includes('seven_day_opus')) base = 'Opus reset';
  else if (typeof grant?.label === 'string' && grant.label.trim()) base = grant.label.trim();
  else base = 'Reset';
  return grant?.paused === true ? `${base} (paused)` : base;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function parseClaudeResetCoupons(payload: any): ResetCoupon[] | null {
  const ce = payload?.cedar_ember;
  if (!ce || typeof ce !== 'object' || !Array.isArray(ce.grants)) return null;
  if (ce.eligible === false || ce.ineligible_reason != null) return null;
  const grouped = new Map<string, ResetCoupon>();
  for (const g of ce.grants) {
    if (!g || typeof g !== 'object') continue;
    if (typeof g.resets_left !== 'number' || !Number.isFinite(g.resets_left) || g.resets_left <= 0) continue;
    const label = claudeResetGrantLabel(g);
    const expiresAt = normalizeIsoTimestamp(g.ends_at);
    const key = `${label}\0${expiresAt ?? ''}`;
    const cur = grouped.get(key);
    if (cur) cur.remaining += g.resets_left;
    else grouped.set(key, { label, remaining: g.resets_left, expiresAt });
  }
  return [...grouped.values()].sort(
    (a, b) => (a.expiresAt ? Date.parse(a.expiresAt) : Infinity) - (b.expiresAt ? Date.parse(b.expiresAt) : Infinity),
  );
}

function loginConfig(dir: string): Record<string, unknown> {
  const raw = readOptional(path.join(dir, '.claude.json'));
  if (raw === null) return {};
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // Do not include the JSON parser's input snippet in an error message.
  }
  throw new Error('Cannot safely update invalid .claude.json');
}

export function claudeSetupToken(profileDir: string): string | undefined {
  return readJsonSafe<{ token?: string }>(path.join(profileDir, '.asx-setup-token.json'))?.token?.trim();
}

function consoleKey(profileDir: string): string | undefined {
  const key = readJsonSafe<any>(path.join(profileDir, '.claude.json'))?.primaryApiKey;
  return typeof key === 'string' ? key.trim() : undefined;
}

export const claudeProvider: ProviderAdapter = {
  id: 'claude',
  kind: 'native_profile',
  binary: 'claude',
  envHomeKey: 'CLAUDE_CONFIG_DIR',

  async login(accountName: string, options: LoginOptions = {}): Promise<AccountRecord> {
    return nativeLogin('claude', accountName, options, async (dir, profileDir) => {
      const files: Record<string, string | null> = { '.asx-setup-token.json': null };
      if (options.longLived) {
        const token = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
          await promptSecret('Paste the token generated by claude setup-token');
        if (!token || /\s/.test(token)) throw new Error('Expected one Claude setup token');
        files['.asx-setup-token.json'] = JSON.stringify({ token });
        files['.credentials.json'] = null;
        const config = loginConfig(profileDir);
        if (config.primaryApiKey || config.oauthAccount) {
          delete config.primaryApiKey;
          delete config.oauthAccount;
          files['.claude.json'] = JSON.stringify(config);
        }
        return { files };
      }
      const env = loginEnv();
      for (const key of CLAUDE_SCRUB_ENV_VARS) delete env[key];
      env.CLAUDE_CONFIG_DIR = dir;
      env.ANTHROPIC_CONFIG_DIR = path.join(dir, 'anthropic');
      ensureDir(env.ANTHROPIC_CONFIG_DIR);
      if (!options.browser) env.BROWSER = 'true';
      const args = ['auth', 'login'];
      if (options.email) args.push('--email', options.email);
      if (options.sso) args.push('--sso');
      if (options.claudeai) args.push('--claudeai');
      if (options.console) args.push('--console');
      await runLogin('claude', args, env, dir);

      const { raw, keychainUnavailable } = readClaudeProfileCredential(dir);
      const oauth = extractClaudeOAuth(raw);
      if (keychainUnavailable || (!oauth?.accessToken?.trim() && !(options.console && consoleKey(dir)))) {
        throw new Error('Claude login did not save a usable credential');
      }
      const identity = readClaudeProfileIdentity(dir) ?? {
        accountUuid: oauth?.accountUuid, organizationUuid: oauth?.organizationUuid,
      };
      if (dir !== profileDir) {
        files['.credentials.json'] = raw;
        const config = loginConfig(profileDir);
        const login = loginConfig(dir);
        config.oauthAccount = login?.oauthAccount;
        config.primaryApiKey = login?.primaryApiKey;
        files['.claude.json'] = JSON.stringify(config);
      }
      return { files, identity };
    });
  },

  hasCredential(account: AccountRecord): boolean {
    const profileDir = account.profileDir ?? getProfileDir('claude', account.name);
    const { raw } = readClaudeProfileCredential(profileDir);
    return Boolean(claudeSetupToken(profileDir) || extractClaudeOAuth(raw)?.accessToken?.trim() || consoleKey(profileDir));
  },

  async fetchUsage(account: AccountRecord, signal?: AbortSignal): Promise<UsageResult> {
    const profileDir = account.profileDir ?? getProfileDir('claude', account.name);
    if (claudeSetupToken(profileDir) || consoleKey(profileDir)) return { ok: true, windows: [] };
    const { raw, keychainUnavailable } = readClaudeProfileCredential(profileDir);
    const oauth = extractClaudeOAuth(raw);
    if (!oauth?.accessToken) {
      return {
        ok: false,
        windows: [],
        error: keychainUnavailable ? 'macOS Keychain unavailable (locked/backed off)' : 'No Claude credential stored',
      };
    }

    try {
      const fetchEndpoint = (url: string, userAgent: string) =>
        fetch(url, {
          headers: {
            Authorization: `Bearer ${oauth.accessToken}`,
            'anthropic-beta': OAUTH_BETA_HEADER,
            'User-Agent': userAgent,
          },
          redirect: 'error',
          signal: usageTimeout(signal),
        });
      let res = await fetchEndpoint(CLAUDE_USAGE_WITH_RESETS_URL, CLAUDE_CLI_USER_AGENT);
      if (!res.ok && res.status !== 401 && res.status !== 403) {
        res = await fetchEndpoint(CLAUDE_USAGE_URL, 'asx/2.0');
      }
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
      const resets = parseClaudeResetCoupons(data);
      return {
        ok: true,
        windows: parseClaudeUsageWindows(data),
        resets,
      };
    } catch (err: any) {
      return { ok: false, windows: [], error: err?.message ?? String(err) };
    }
  },

  async refreshIfIdle(
    account: AccountRecord,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<RefreshResult> {
    const profileDir = account.profileDir ?? getProfileDir('claude', account.name);
    if (claudeSetupToken(profileDir) || consoleKey(profileDir)) return { ok: true, refreshed: false };
    if (getLiveProfilePids(profileDir).length > 0) {
      return { ok: false, skippedBusy: true, error: 'Profile has a running Claude session; refresh skipped' };
    }

    // Fast path before acquiring locks on proactive checks when the token is still fresh
    if (!options.force) {
      const quick = readClaudeProfileCredential(profileDir);
      if (quick.keychainUnavailable) {
        return { ok: false, error: 'macOS Keychain unavailable; deferring refresh' };
      }
      const quickOauth = extractClaudeOAuth(quick.raw);
      if (
        !quickOauth ||
        typeof quickOauth.expiresAt !== 'number' ||
        !Number.isFinite(quickOauth.expiresAt) ||
        Date.now() + REFRESH_EXPIRY_BUFFER_MS < quickOauth.expiresAt
      ) {
        return { ok: true, refreshed: false };
      }
    }

    const consumeLock = path.join(getLocksDir(), `consume-${account.name}.lock`);
    try {
      return await withDirLock(
        consumeLock,
        async () => {
          // Re-check idle inside consume lock
          if (getLiveProfilePids(profileDir).length > 0) {
            return { ok: false, skippedBusy: true, error: 'Profile became active; refresh skipped' };
          }

          // Step 1: Read freshest copy and adopt any stashed successor under Claude's credential locks
          let currentRaw: string | null = null;
          let consumedFp = '';
          let adopted = false;
          let preReadUnavailable = false;
          await withClaudeCredentialLocks(profileDir, () => {
            const read = readClaudeProfileCredential(profileDir);
            if (read.keychainUnavailable) {
              preReadUnavailable = true;
              return;
            }
            if (!read.raw) return;
            const fp = claudeRefreshFingerprint(read.raw);
            const stashed = findStashedSuccessor(account.name, 'claude', fp);
            if (stashed) {
              writeClaudeProfileCredential(profileDir, stashed.credentials);
              retireStashedSuccessor(stashed.id);
              currentRaw = stashed.credentials;
              adopted = true;
            } else {
              currentRaw = read.raw;
            }
            consumedFp = claudeRefreshFingerprint(currentRaw);
          });

          if (preReadUnavailable) {
            return { ok: false, error: 'macOS Keychain unavailable; deferring refresh' };
          }
          if (!currentRaw) {
            return { ok: false, needsRelogin: true, error: 'No stored credential to refresh' };
          }
          const oauth = extractClaudeOAuth(currentRaw);
          if (
            adopted &&
            typeof oauth?.expiresAt === 'number' &&
            Number.isFinite(oauth.expiresAt) &&
            Date.now() + REFRESH_EXPIRY_BUFFER_MS < oauth.expiresAt
          ) {
            return { ok: true, refreshed: true };
          }
          if (
            !options.force &&
            (typeof oauth?.expiresAt !== 'number' ||
              !Number.isFinite(oauth.expiresAt) ||
              Date.now() + REFRESH_EXPIRY_BUFFER_MS < oauth.expiresAt)
          ) {
            return { ok: true, refreshed: false };
          }
          if (!oauth?.refreshToken) {
            return { ok: false, needsRelogin: true, error: 'No refresh token present' };
          }
          if (options.signal?.aborted) {
            return { ok: false, error: 'Aborted' };
          }

          // Step 2: Perform network POST outside Claude's credential lock (do not abort mid-flight to avoid burning single-use RT)
          let tokenJson: any;
          try {
            const postRefresh = (scope?: string) =>
              fetch(CLAUDE_OAUTH_TOKEN_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  grant_type: 'refresh_token',
                  refresh_token: oauth.refreshToken,
                  client_id: CLAUDE_OAUTH_CLIENT_ID,
                  ...(scope ? { scope } : {}),
                }),
                signal: AbortSignal.timeout(30_000),
              });
            const storedScope =
              Array.isArray(oauth.scopes) && oauth.scopes.length > 0 ? oauth.scopes.join(' ') : undefined;
            let res = await postRefresh(storedScope);
            let errBody = '';
            if (!res.ok) {
              errBody = await res.text().catch(() => '');
              if (storedScope && res.status === 400 && extractOAuthErrorCode(errBody) === 'invalid_scope') {
                res = await postRefresh(undefined);
                if (!res.ok) errBody = await res.text().catch(() => '');
              }
            }
            if (!res.ok) {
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

          const parsedRoot = JSON.parse(currentRaw);
          const nextExpiresAt =
            typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
              ? Date.now() + tokenJson.expires_in * 1000
              : undefined;
          const nextScopes =
            typeof tokenJson.scope === 'string' && tokenJson.scope.trim()
              ? tokenJson.scope.trim().split(/\s+/)
              : oauth.scopes;
          parsedRoot.claudeAiOauth = {
            ...parsedRoot.claudeAiOauth,
            accessToken: tokenJson.access_token,
            refreshToken:
              typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token
                ? tokenJson.refresh_token
                : oauth.refreshToken,
            ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : { expiresAt: undefined }),
            ...(nextScopes ? { scopes: nextScopes } : {}),
          };
          const nextRaw = JSON.stringify(parsedRoot);

          // Step 3: CAS persist under Claude's credential locks; never drop a consumed successor or resurrect removed profiles
          if (!fs.existsSync(profileDir)) {
            return { ok: false, error: 'Profile removed during refresh' };
          }
          try {
            let stashedDuringPersist = false;
            await withClaudeCredentialLocks(profileDir, () => {
              if (!fs.existsSync(profileDir)) return;
              const latest = readClaudeProfileCredential(profileDir);
              if (latest.keychainUnavailable) {
                stashSuccessor(account.name, 'claude', consumedFp, nextRaw, 'keychain-unavailable');
                stashedDuringPersist = true;
                return;
              }
              if (!latest.raw || claudeRefreshFingerprint(latest.raw) === consumedFp) {
                writeClaudeProfileCredential(profileDir, nextRaw);
              } else {
                stashSuccessor(account.name, 'claude', consumedFp, nextRaw, 'cas-mismatch');
                stashedDuringPersist = true;
              }
            });
            return stashedDuringPersist
              ? { ok: false, error: 'Refreshed token stashed due to concurrent modification or locked Keychain' }
              : { ok: true, refreshed: true };
          } catch (err: any) {
            stashSuccessor(account.name, 'claude', consumedFp, nextRaw, 'persist-failed');
            return { ok: false, error: `Refreshed token stashed after persist error: ${err?.message ?? err}` };
          }
        },
        { timeoutMs: 10_000, stalenessMs: 45_000, signal: options.signal },
      );
    } catch (err: any) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  },

  cleanup(account: AccountRecord): void {
    const profileDir = account.profileDir ?? getProfileDir('claude', account.name);
    if (isMacOS()) {
      deleteKeychainPassword(claudeKeychainService(profileDir));
    }
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  },
};
