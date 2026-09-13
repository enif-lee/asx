import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setSecret, getSecret } from '../storage/secure-store.js';
import { addAccount } from '../storage/account-store.js';
import { getClaudeConfigDir, getClaudeCredentialsPath, getPlatform, ensureDirFor } from '../utils/platform.js';
import { deleteClaudeKeychainCredential, getClaudeKeychainService, readClaudeKeychainCredential, writeClaudeKeychainCredential } from '../utils/claude-keychain.js';
import type { ProviderAdapter } from './base.js';
import { renderUsageBar, formatReset, elapsedFromEndAndWindow, toMs } from '../utils/bar.js';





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

function makeLongLivedTokenCredential(token: string): string {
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

async function extractClaudeEmail(credJson: string): Promise<string | undefined> {
  try {
    const token = getClaudeCodeOAuthToken(credJson);
    if (!token) return undefined;

    const { status, data } = await fetchAnthropicJson('/api/oauth/profile', token);
    if (status < 200 || status >= 300 || !data) return undefined;
    return data?.email_address || data?.email || data?.account?.email_address || data?.account?.email || data?.email;
  } catch {
    return undefined;
  }
}

function readCurrentCredentials(): string | null {
  const filePath = getClaudeCredentialsPath();
  const plat = getPlatform();
  if (plat === 'darwin') {
    const scopedDir = process.env.CLAUDE_CONFIG_DIR ? getClaudeConfigDir() : null;
    const secureDir = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    const secureStorageIsSet = Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_SECURESTORAGE_CONFIG_DIR');
    // Claude 2.1.220+ resolves secure storage from this variable when defined;
    // defined-but-empty selects the default (unsuffixed) store.
    const storageDir = secureStorageIsSet
      ? (secureDir || null)
      : scopedDir;
    if (storageDir) {
      // Hash the exported string exactly as Claude does. Unlike ordinary path use,
      // a symlink or trailing slash here changes the Keychain service identity.
      const scoped = readClaudeKeychainCredential(getClaudeKeychainService(storageDir));
      if (scoped) return scoped;
      // An explicit config dir naming the default profile is still the default
      // profile. Such users may only have Claude's legacy unsuffixed item.
      if (!secureStorageIsSet && isSameDirectory(storageDir, getClaudeConfigDir()) && isDefaultClaudeConfigDir(storageDir)) {
        const legacy = readClaudeKeychainCredential(getClaudeKeychainService());
        if (legacy) return legacy;
      }
      if (fs.existsSync(filePath)) {
        try {
          const raw = fs.readFileSync(filePath, 'utf8');
          if (raw) return raw;
        } catch {}
      }
      return null;
    }

    // Preferred on macOS: the login Keychain.
    const services = [getClaudeKeychainService(), 'Claude Code - credentials', 'claude-code-credentials'];
    for (const svc of services) {
      const out = readClaudeKeychainCredential(svc);
      if (out) return out;
    }
    // A true Keychain miss may legitimately fall back to Claude's plaintext
    // store. An unavailable Keychain already propagated above, so this is not
    // the stale-fallback-after-lock case.
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        if (raw) return raw;
      } catch {}
    }
    return null;
  }
  // Linux / Win file
  const p = filePath;
  if (fs.existsSync(p)) {
    try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
  }
  return null;
}

function isSameDirectory(a: string, b: string): boolean {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

function isDefaultClaudeConfigDir(dir: string): boolean {
  if (!process.env.HOME) return false;
  try { return isSameDirectory(dir, path.join(process.env.HOME, '.claude')); } catch { return false; }
}

export type ClaudeCredentialFingerprint = string | null;

type ClaudeIdentitySnapshot = {
  email?: string;
  organizationUuid?: string;
  accountUuid?: string;
  credential?: string | null;
};

function parseClaudeOAuth(raw: string): any | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed?.claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

export function claudeCredentialFingerprint(raw: string | null | undefined): ClaudeCredentialFingerprint {
  if (!raw) return null;
  const oauth = parseClaudeOAuth(raw);
  const refreshToken = oauth?.refreshToken;
  if (typeof refreshToken !== 'string' || !refreshToken) return null;
  return crypto.createHash('sha256').update(refreshToken).digest('hex');
}

export function claudeCredentialGeneration(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const oauth = parseClaudeOAuth(raw);
  const expiresAt = Number(oauth?.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : null;
}

export function newerClaudeCredential(candidate: string | null | undefined, baseline: string | null | undefined): boolean {
  const a = claudeCredentialGeneration(candidate);
  const b = claudeCredentialGeneration(baseline);
  if (a == null || b == null) return false;
  return a > b;
}

function readCurrentIdentitySnapshot(): ClaudeIdentitySnapshot | null {
  const configDir = getClaudeConfigDir();
  const configPath = path.join(configDir, '.claude.json');
  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const oauth = data?.oauthAccount || {};
    if (!oauth.emailAddress && !oauth.accountUuid) return null;
    return {
      email: oauth.emailAddress || undefined,
      organizationUuid: oauth.organizationUuid || undefined,
      accountUuid: oauth.accountUuid || undefined,
      credential: readCurrentCredentials(),
    };
  } catch {
    return null;
  }
}

function identityDriftedSince(identity: ClaudeIdentitySnapshot): boolean {
  const now = readCurrentIdentitySnapshot();
  if (!identity || !now) return false;
  return identity.email !== now.email
    || identity.organizationUuid !== now.organizationUuid
    || identity.accountUuid !== now.accountUuid;
}

function credentialDriftedSince(raw: string, baseline: string | null | undefined): boolean {
  const before = claudeCredentialFingerprint(baseline);
  const now = claudeCredentialFingerprint(readCurrentCredentials());
  return Boolean(before && now && before !== now);
}

async function fetchOAuthProfile(token: string): Promise<any | null> {
  try {
    const { status, data } = await fetchAnthropicJson('/api/oauth/profile', token);
    return status >= 200 && status < 300 ? data ?? null : null;
  } catch {
    return null;
  }
}

/**
 * Verify that a credential belongs to the local Claude identity. Resolved
 * disagreement refuses the capture; an unresolved network/schema answer is
 * advisory so existing setups remain usable. UUID wins when both sides have it.
 */
async function verifyCredentialOwner(raw: string, identity: ClaudeIdentitySnapshot | null): Promise<string | undefined> {
  const token = getClaudeCodeOAuthToken(raw);
  if (!token || !identity) return undefined;
  const oauth = parseClaudeOAuth(raw);
  if (oauth?.expiresAt && Number(oauth.expiresAt) < Date.now()) return undefined;

  const profile = await fetchOAuthProfile(token);
  if (!profile) return undefined;
  const resolvedEmail = profile.email_address || profile.email || profile.account?.email_address || profile.account?.email || undefined;
  const resolvedUuid = profile.uuid || profile.account?.uuid || undefined;
  const resolvedOrg = profile.organizationUuid ?? profile.organization?.organization_uuid ?? undefined;

  if (identity.accountUuid && resolvedUuid) {
    if (resolvedUuid !== identity.accountUuid) {
      throw new Error(`Claude credential owner mismatch: token belongs to account ${resolvedUuid}, but local metadata says ${identity.accountUuid}.`);
    }
  } else if (identity.email && resolvedEmail) {
    if (resolvedEmail.toLowerCase() !== identity.email.toLowerCase()) {
      throw new Error(`Claude credential owner mismatch: token belongs to ${resolvedEmail}, but local metadata says ${identity.email}.`);
    }
  }

  if (resolvedOrg != null && identity.organizationUuid !== undefined && resolvedOrg !== identity.organizationUuid) {
    throw new Error(`Claude credential owner mismatch: token belongs to organization ${resolvedOrg}, but local metadata says ${identity.organizationUuid}.`);
  }
  return resolvedEmail;
}

function readScopedAccountEmail(): string | undefined {
  if (!process.env.CLAUDE_CONFIG_DIR) return undefined;
  try {
    const p = path.join(path.dirname(getClaudeCredentialsPath()), '.claude.json');
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return data?.oauthAccount?.emailAddress || data?.oauthAccount?.email || undefined;
  } catch {
    return undefined;
  }
}

function writeActiveCredentials(raw: string): void {
  const plat = getPlatform();
  if (plat === 'darwin') {
    const svc = getClaudeKeychainService(process.env.CLAUDE_CONFIG_DIR ? getClaudeConfigDir() : null);
    writeClaudeKeychainCredential(svc, raw);
    return;
  }

  // non-mac: write the credentials file (0600)
  const p = getClaudeCredentialsPath();
  ensureDirFor(p);
  fs.writeFileSync(p, raw);
  try { fs.chmodSync(p, 0o600); } catch {}
}

// Returns { status, data }. status 0 = network error. Non-2xx (esp. 401) means the
// stored token is expired/invalid — the caller must not fall back to stale local data.
async function fetchOAuthUsage(token: string): Promise<{ status: number; data: any | null; retryAfter?: string | null }> {
  return fetchAnthropicJson('/api/oauth/usage', token);
}

async function fetchAnthropicJson(path: string, token: string): Promise<{ status: number; data: any | null; retryAfter?: string | null }> {
  const headers = {
    'Authorization': `Bearer ${token}`,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'oauth-2025-04-20',
  };
  try {
    const res = await fetch(`https://api.anthropic.com${path}`, { headers });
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

export const claudeCodeAdapter: ProviderAdapter = {
  name: PROVIDER,

  async loadCurrent(accountName: string, label?: string) {
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      await this.loadLongLivedToken?.(accountName, process.env.CLAUDE_CODE_OAUTH_TOKEN);
      return;
    }
    const current = readCurrentCredentials();
    if (!current) {
      throw new Error('No active Claude Code credentials found. Login with `claude` (or `claude auth login`) first, then run `asx load claude <name>`.');
    }
    const identity = readCurrentIdentitySnapshot();
    const email = (await verifyCredentialOwner(current, identity)) ?? (await extractClaudeEmail(current));
    if (identity && email && identity.email && email.toLowerCase() !== identity.email.toLowerCase()) {
      throw new Error(`Claude login mismatch: local account metadata says ${identity.email}, but credential token belongs to ${email}. Refusing to save credentials.`);
    }
    const scopedEmail = readScopedAccountEmail();
    if (email && scopedEmail && email.toLowerCase() !== scopedEmail.toLowerCase()) {
      throw new Error(`Claude scoped login mismatch: profile home says ${scopedEmail}, but credential token belongs to ${email}. Refusing to save stale credentials.`);
    }
    if (identity && credentialDriftedSince(current, identity.credential)) {
      throw new Error('Claude credential rotated while it was being verified. Re-run `asx load claude` before another login or refresh completes.');
    }
    if (identity && identityDriftedSince(identity)) {
      throw new Error('Claude active account changed while credentials were being verified. Re-run `asx load claude` with no other login in flight.');
    }

    await setSecret(PROVIDER, accountName, current);

    addAccount({
      provider: PROVIDER,
      name: accountName,
      label: label || accountName,
      email,
    });
  },

  async switchTo(accountName: string) {
    const stored = await getSecret(PROVIDER, accountName);
    if (!stored) throw new Error(`No credentials stored for ${PROVIDER}/${accountName}. Use 'asx load' first.`);
    if (!isClaudeCodeLongLivedToken(stored)) writeActiveCredentials(stored);
    // update lightweight active marker
    const { setActive } = await import('../storage/account-store.js');
    setActive(PROVIDER, accountName);
  },

  async getCurrentCredential() {
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      return makeLongLivedTokenCredential(process.env.CLAUDE_CODE_OAUTH_TOKEN);
    }
    return readCurrentCredentials();
  },

  async getCurrentEmail() {
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      return extractClaudeEmail(makeLongLivedTokenCredential(process.env.CLAUDE_CODE_OAUTH_TOKEN));
    }
    const current = readCurrentCredentials();
    if (!current) return undefined;
    return extractClaudeEmail(current);
  },

  async clearCurrent() {
    const plat = getPlatform();
    if (plat === 'darwin') {
      const services = process.env.CLAUDE_CONFIG_DIR
        ? [getClaudeKeychainService(getClaudeConfigDir())]
        : [getClaudeKeychainService(), 'Claude Code - credentials', 'claude-code-credentials'];
      for (const svc of services) {
        deleteClaudeKeychainCredential(svc);
      }
      return;
    }
    const p = getClaudeCredentialsPath();
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch {}
    }
  },

  getLoginCommand() {
    return ['claude', 'auth', 'login'];
  },

  async isExpired(accountName?: string) {
    const raw = await getSecret(PROVIDER, accountName || '');
    if (!raw) return false;
    if (isClaudeCodeLongLivedToken(raw)) return false;
    try {
      const o = JSON.parse(raw).claudeAiOauth || {};
      return typeof o.expiresAt === 'number' && o.expiresAt < Date.now() + 60_000;
    } catch { return false; }
  },

  async refresh(accountName?: string) {
    const raw = await getSecret(PROVIDER, accountName || '');
    if (!raw) return { ok: false, message: 'no stored credential' };
    if (isClaudeCodeLongLivedToken(raw)) return { ok: true, message: 'long-lived token does not need refresh' };
    let o: any;
    try { o = JSON.parse(raw).claudeAiOauth; } catch { return { ok: false, message: 'stored credential is not valid JSON' }; }
    if (!o?.refreshToken) return { ok: false, message: 'no refresh token stored', needsRelogin: true };
    let res: Response;
    try {
      res = await fetch('https://console.anthropic.com/v1/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: o.refreshToken, client_id: CLAUDE_OAUTH_CLIENT_ID }),
      });
    } catch (e: any) { return { ok: false, message: `network error: ${e?.message || e}` }; }
    if (!res.ok) {
      const j: any = await res.json().catch(() => ({}));
      if (j.error === 'invalid_grant') return { ok: false, message: 'refresh token invalid/revoked', needsRelogin: true };
      return { ok: false, message: `refresh failed (HTTP ${res.status}: ${j.error || ''})` };
    }
    const j: any = await res.json();
    const updated = { claudeAiOauth: { ...o, accessToken: j.access_token, refreshToken: j.refresh_token || o.refreshToken, expiresAt: Date.now() + (j.expires_in || 0) * 1000 } };
    const newRaw = JSON.stringify(updated);
    const nativeBeforeRefresh = readCurrentCredentials();
    if (newerClaudeCredential(nativeBeforeRefresh, raw)) {
      return {
        ok: false,
        message: 'native Claude credential is newer than the stored asx credential; refresh or load the newer native credential first',
      };
    }
    await setSecret(PROVIDER, accountName || '', newRaw);

    // If this account is the one currently live in the system, push the refreshed token to
    // the native store too (keychain / ~/.claude) so the native `claude` binary and any
    // non-isolated exec use the fresh token instead of the stale one.
    let syncedNative = false;
    try {
      const live = readCurrentCredentials();
      const sameGeneration = nativeBeforeRefresh === raw
        || claudeCredentialFingerprint(nativeBeforeRefresh) === claudeCredentialFingerprint(raw);

      if (sameGeneration) {
        writeActiveCredentials(newRaw);
        syncedNative = true;
      } else if (newerClaudeCredential(nativeBeforeRefresh, newRaw) || newerClaudeCredential(live, newRaw)) {
        return {
          ok: false,
          message: 'native Claude credential is newer than the refreshed asx credential; re-run refresh or load after the newer credential stabilizes',
        };
      }
    } catch (e: any) {
      return { ok: false, message: `refreshed asx credential but could not sync native store: ${e?.message || e}` };
    }
    return { ok: true, message: `refreshed (expires ${new Date(updated.claudeAiOauth.expiresAt).toISOString()})${syncedNative ? ' [native synced]' : ''}` };
  },

  async getUsage(accountName?: string) {
    try {
      const raw = await getSecret(PROVIDER, accountName || '');
      if (!raw) return 'No stored credential for this account.';

      const data = JSON.parse(raw);
      const isLongLived = data?.type === LONG_LIVED_TOKEN_TYPE;
      const oauth = data?.claudeAiOauth || {};
      const tier = oauth.rateLimitTier || 'unknown';
      const subType = oauth.subscriptionType || 'unknown';

      const token = getClaudeCodeOAuthToken(raw);
      let baseInfo = isLongLived ? 'long-lived token' : `subscription=${subType} tier=${tier}`;

      if (token) {
        try {
          const { status, data: prof } = await fetchAnthropicJson('/api/oauth/profile', token);
          if (status >= 200 && status < 300 && prof) {
            const org = prof.organization || {};
            const acc = prof.account || {};
            const orgType = org.organization_type || org.billing_type || '';
            const hasMax = acc.has_claude_max || org.has_claude_max ? 'yes' : 'no';
            baseInfo = `subscription=${subType} tier=${tier} org=${orgType} has_max=${hasMax}`;
          }
        } catch {}
      }
      // Prefer the official OAuth usage endpoint that Claude Code itself uses
      // (this is what powers /usage and /status inside the CLI).
      // It uses the per-account accessToken, so it reports the correct quota
      // for the specific stored account without depending on browser login.
      if (!token) return baseInfo + '\n  ⚠ Unable to fetch usage — no access token stored.';

      // Live usage is the source of truth. A 401/403 means the token is expired/invalid;
      // do NOT fall back to stale local history (it would report misleading usage).
      const { status, data: usage, retryAfter } = await fetchOAuthUsage(token);
      if (status === 401 || status === 403) {
        return baseInfo + `\n  ⚠ Unable to fetch usage — token expired or invalid (HTTP ${status}). Re-login: asx login claude`;
      }
      if (status === 429) {
        return baseInfo + `\n  ⚠ Unable to fetch usage — rate limited (HTTP 429)${retryAfter ? `, retry after ${retryAfter}s` : ''}.`;
      }
      if (!usage) {
        const why = status === 0 ? 'network error' : `HTTP ${status}`;
        return baseInfo + `\n  ⚠ Unable to fetch usage (${why}).`;
      }

      let extra = '';
      const nowMs = Date.now();
      const f = usage.five_hour || usage.fiveHour;
      const s = usage.seven_day || usage.sevenDay;
      if (f && typeof f.utilization === 'number') {
        const used5 = Math.max(0, Math.min(100, f.utilization));
        const r = f.resets_at ? formatReset(f.resets_at) : '';
        const elapsed = elapsedFromEndAndWindow(nowMs, f.resets_at, 5 * 3600);
        extra += `\n  5h: ${renderUsageBar(used5, elapsed)} used ${used5.toFixed(1)}%${r ? ` - ${r}` : ''}`;
      }
      if (s && typeof s.utilization === 'number') {
        const used7 = Math.max(0, Math.min(100, s.utilization));
        const r = s.resets_at ? formatReset(s.resets_at) : '';
        const elapsed = elapsedFromEndAndWindow(nowMs, s.resets_at, 7 * 86400);
        extra += `\n  7d: ${renderUsageBar(used7, elapsed)} used ${used7.toFixed(1)}%${r ? ` - ${r}` : ''}`;
      }
      if (!extra) extra = '\n  ⚠ Unable to fetch usage — no quota data returned.';

      return baseInfo + extra;
    } catch (e) {
      return 'Unable to read usage info from stored credential.';
    }
  },

  async getQuotas(accountName: string) {
    const raw = await getSecret(PROVIDER, accountName).catch(() => null);
    if (!raw) return [];
    const token = getClaudeCodeOAuthToken(raw);
    if (!token) return [];
    let usage: any = null;
    try {
      const res = await fetchOAuthUsage(token);
      usage = res.data;
    } catch {
      return [];
    }
    if (!usage) return [];
    // Mirror text order: five-hour, then seven-day.
    const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
    const push = (label: string, w: any, secs: number) => {
      if (!w || typeof w.utilization !== 'number') return;
      const endMs = toMs(w.resets_at);
      out.push({
        label,
        used: Math.max(0, Math.min(100, w.utilization)),
        limit: 100,
        resetsAt: endMs ? new Date(endMs).toISOString() : undefined,
        windowStart: endMs ? new Date(endMs - secs * 1000).toISOString() : undefined,
      });
    };
    push('5h', usage.five_hour || usage.fiveHour, 5 * 3600);
    push('7d', usage.seven_day || usage.sevenDay, 7 * 86400);
    return out;
  },

  async loadLongLivedToken(accountName: string, token: string) {
    const raw = makeLongLivedTokenCredential(token);
    const email = await extractClaudeEmail(raw);
    await setSecret(PROVIDER, accountName, raw);
    addAccount({ provider: PROVIDER, name: accountName, label: accountName, email });
  },
};
