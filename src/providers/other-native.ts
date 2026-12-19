import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loginEnv, nativeLogin, runLogin } from './login.js';
import { promisify } from 'node:util';
import { getLiveProfilePids } from '../platform/process.js';
import { type AccountRecord } from '../store/accounts.js';
import { atomicWriteText, ensureDir, readJsonSafe } from '../store/fsutil.js';
import { withDirLock } from '../store/lock.js';
import { getLocksDir, getProfileDir } from '../store/paths.js';
import { sha256Hex, stashSuccessor } from '../store/unclaimed.js';
import {
  decodeJwtPayload,
  extractOAuthErrorCode,
  isTerminalRefreshError,
  jwtExpiryMs,
  REFRESH_EXPIRY_BUFFER_MS,
  type LoginOptions,
  type ProviderAdapter,
  type QuotaWindow,
  type RefreshResult,
  type UsageResult,
} from './types.js';

const execFileAsync = promisify(execFile);
const GROK_USAGE_TTL_MS = 30 * 60 * 1000;
const grokUsageCache = new Map<string, { credentialId?: string; at: number; windows: QuotaWindow[] }>();
const AUTH_ERROR_RE = /\b401\b|unauthoriz|unauthenticat|token.{0,20}expir|expir.{0,20}token|not logged in|invalid[_ ]token|invalid[_ ]grant/i;

function grokExpiryMs(entry: any): number | null {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.expires_at ?? entry.expiresAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return jwtExpiryMs(entry.key);
}

// --- Grok (`GROK_HOME`) ---

function readGrokCredPath(profileDir: string): string | null {
  for (const name of ['auth.json', 'credentials.json']) {
    const p = path.join(profileDir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function readGrokEntry(profileDir: string): { filePath: string; root: any; entry: any; entryKey?: string } | null {
  const filePath = readGrokCredPath(profileDir);
  if (!filePath) return null;
  const root = readJsonSafe<any>(filePath);
  if (!root || typeof root !== 'object') return null;
  if (typeof root.key === 'string' && root.key.trim()) return { filePath, root, entry: root };
  for (const [k, v] of Object.entries<any>(root)) {
    if (v && typeof v === 'object' && typeof v.key === 'string' && v.key.trim()) {
      return { filePath, root, entry: v, entryKey: k };
    }
  }
  return null;
}

/** Parse `grok usage --json` ({ status, period, usedPercent, resetsAt }) into quota windows. */
export function parseGrokUsageWindows(payload: any): QuotaWindow[] {
  if (payload?.status !== 'ok' || typeof payload.usedPercent !== 'number') return [];
  const resetsAt = typeof payload.resetsAt === 'string' ? payload.resetsAt : null;
  let windowStart: string | null = null;
  if (resetsAt && payload.period === 'monthly') {
    const start = new Date(resetsAt);
    const day = start.getUTCDate();
    start.setUTCMonth(start.getUTCMonth() - 1);
    // e.g. Mar 31 - 1 month overflows into March; clamp to the last day of the previous month
    if (start.getUTCDate() !== day) start.setUTCDate(0);
    if (!Number.isNaN(start.getTime())) windowStart = start.toISOString();
  }
  return [
    {
      windowLabel: typeof payload.period === 'string' ? payload.period : 'plan',
      usedPct: Math.max(0, Math.min(100, payload.usedPercent)),
      resetsAt,
      windowStart,
    },
  ];
}

export const grokProvider: ProviderAdapter = {
  id: 'grok',
  kind: 'native_profile',
  binary: 'grok',
  envHomeKey: 'GROK_HOME',

  async login(accountName: string, options: LoginOptions = {}): Promise<AccountRecord> {
    return nativeLogin('grok', accountName, options, async (dir) => {
      const args = ['login'];
      if (options.deviceAuth) args.push('--device-auth');
      if (options.oauth) args.push('--oauth');
      await runLogin('grok', args, { ...loginEnv(), GROK_HOME: dir }, dir);
      const parsed = readGrokEntry(dir);
      if (!parsed) throw new Error('Grok login did not save a usable key');
      const claims = decodeJwtPayload(parsed.entry.key);
      return {
        files: {
          'auth.json': null, 'credentials.json': null,
          [path.basename(parsed.filePath)]: fs.readFileSync(parsed.filePath, 'utf8'),
        },
        identity: { email: claims?.email, accountUuid: claims?.sub },
      };
    });
  },

  hasCredential(account: AccountRecord): boolean {
    const profileDir = account.profileDir ?? getProfileDir('grok', account.name);
    return Boolean(readGrokEntry(profileDir));
  },

  async fetchUsage(account: AccountRecord, signal?: AbortSignal): Promise<UsageResult> {
    const profileDir = account.profileDir ?? getProfileDir('grok', account.name);
    const parsed = readGrokEntry(profileDir);
    if (!parsed) return { ok: false, windows: [], error: 'No Grok credential stored' };
    // The plan allowance is only exposed through the CLI (`grok usage --json`). Each call boots
    // grok's background service and appends to the profile's logs, and the allowance is monthly,
    // so a long-lived process (the daemon) reuses a result for 30 minutes.
    const cached = grokUsageCache.get(account.name);
    if (cached && cached.credentialId === account.credentialId && Date.now() - cached.at < GROK_USAGE_TTL_MS) return { ok: true, windows: cached.windows };
    try {
      const { stdout } = await execFileAsync('grok', ['usage', '--json'], {
        env: { ...loginEnv(), GROK_HOME: profileDir },
        signal,
        timeout: 30_000,
      });
      const payload = JSON.parse(stdout);
      const windows = parseGrokUsageWindows(payload);
      // Keep the last good quota (poller convention) when grok reports no allowance
      if (windows.length === 0) {
        const msg = String(payload?.error ?? payload?.message ?? '');
        return {
          ok: false,
          windows: [],
          unauthorized: AUTH_ERROR_RE.test(msg),
          error: msg ? `grok usage failed: ${msg}` : 'grok usage returned no plan allowance',
        };
      }
      grokUsageCache.set(account.name, { credentialId: account.credentialId, at: Date.now(), windows });
      return { ok: true, windows };
    } catch (err: any) {
      const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join(' ');
      return {
        ok: false,
        windows: [],
        unauthorized: AUTH_ERROR_RE.test(detail),
        error: `grok usage failed: ${err?.message ?? String(err)}`,
      };
    }
  },

  async refreshIfIdle(
    account: AccountRecord,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<RefreshResult> {
    const profileDir = account.profileDir ?? getProfileDir('grok', account.name);
    if (getLiveProfilePids(profileDir).length > 0) {
      return { ok: false, skippedBusy: true, error: 'Profile has a running Grok session; refresh skipped' };
    }

    if (!options.force) {
      const quick = readGrokEntry(profileDir);
      const exp = quick ? grokExpiryMs(quick.entry) : null;
      if (exp == null || Date.now() + REFRESH_EXPIRY_BUFFER_MS < exp) {
        return { ok: true, refreshed: false };
      }
    }

    const consumeLock = path.join(getLocksDir(), `consume-${account.name}.lock`);
    try {
      return await withDirLock(
        consumeLock,
        async () => {
          if (getLiveProfilePids(profileDir).length > 0) {
            return { ok: false, skippedBusy: true, error: 'Profile became active; refresh skipped' };
          }
          const parsed = readGrokEntry(profileDir);
          const exp = parsed ? grokExpiryMs(parsed.entry) : null;
          if (!options.force && (exp == null || Date.now() + REFRESH_EXPIRY_BUFFER_MS < exp)) {
            return { ok: true, refreshed: false };
          }
          if (!parsed?.entry?.refresh_token || !parsed.entry.oidc_client_id) {
            grokUsageCache.delete(account.name);
            return { ok: false, needsRelogin: true, error: 'No Grok OIDC refresh token stored' };
          }
          if (options.signal?.aborted) {
            return { ok: false, error: 'Aborted' };
          }
          const consumedRt = String(parsed.entry.refresh_token);
          const consumedFp = `rt:${sha256Hex(consumedRt)}`;
          const issuer = parsed.entry.oidc_issuer || 'https://auth.x.ai';
          try {
            const res = await fetch(`${issuer}/oauth2/token`, {
              method: 'POST',
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                'user-agent': 'grok-shell',
                'x-grok-client-surface': 'grok-build',
                'x-grok-client-identifier': 'grok-shell',
              },
              body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: consumedRt,
                client_id: parsed.entry.oidc_client_id,
              }),
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) {
              const errBody = await res.text().catch(() => '');
              const code = extractOAuthErrorCode(errBody);
              const terminal = isTerminalRefreshError(res.status, errBody);
              if (terminal) grokUsageCache.delete(account.name);
              return {
                ok: false,
                needsRelogin: terminal,
                error: code ? `Token refresh failed (${code})` : `Token refresh failed (HTTP ${res.status})`,
              };
            }
            const next: any = await res.json();
            if (typeof next?.access_token !== 'string' || !next.access_token) {
              return { ok: false, error: 'Missing access_token' };
            }
            parsed.entry.key = next.access_token;
            if (typeof next.refresh_token === 'string' && next.refresh_token) {
              parsed.entry.refresh_token = next.refresh_token;
            }
            if (typeof next.expires_in === 'number' && Number.isFinite(next.expires_in) && next.expires_in > 0) {
              parsed.entry.expires_at = new Date(Date.now() + next.expires_in * 1000).toISOString();
            }
            if (parsed.entryKey) parsed.root[parsed.entryKey] = parsed.entry;
            const nextRaw = JSON.stringify(parsed.root, null, 2) + '\n';

            if (!fs.existsSync(profileDir)) {
              return { ok: false, error: 'Profile removed during refresh' };
            }
            if (getLiveProfilePids(profileDir).length > 0) {
              stashSuccessor(account.name, 'grok', consumedFp, nextRaw, 'became-busy');
              return { ok: false, skippedBusy: true, error: 'Profile became active during refresh; token stashed' };
            }
            const latest = readGrokEntry(profileDir);
            if (latest?.entry?.refresh_token && latest.entry.refresh_token !== consumedRt) {
              stashSuccessor(account.name, 'grok', consumedFp, nextRaw, 'cas-mismatch');
              return { ok: false, error: 'Refreshed Grok token stashed due to concurrent modification' };
            }
            try {
              atomicWriteText(parsed.filePath, nextRaw, 0o600);
            } catch (err: any) {
              stashSuccessor(account.name, 'grok', consumedFp, nextRaw, 'persist-failed');
              return { ok: false, error: `Refreshed Grok token stashed after persist error: ${err?.message ?? err}` };
            }
            grokUsageCache.delete(account.name);
            return { ok: true, refreshed: true };
          } catch (err: any) {
            return { ok: false, error: err?.message ?? String(err) };
          }
        },
        { timeoutMs: 10_000, stalenessMs: 45_000, signal: options.signal },
      );
    } catch (err: any) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  },

  cleanup(account: AccountRecord): void {
    fs.rmSync(account.profileDir ?? getProfileDir('grok', account.name), { recursive: true, force: true });
  },
};

// --- Devin (`XDG_DATA_HOME` / `XDG_CONFIG_HOME`) ---

export function parseDevinCredentials(raw: string): Record<string, string> | null {
  try {
    const data = Bun.TOML.parse(raw) as Record<string, unknown>;
    const fields = Object.fromEntries(Object.entries(data).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ));
    return fields.windsurf_api_key?.trim() || fields.api_key?.trim() ? fields : null;
  } catch {
    return null;
  }
}

function readDevinToml(profileDir: string): Record<string, string> | null {
  try {
    return parseDevinCredentials(fs.readFileSync(path.join(profileDir, 'data/devin/credentials.toml'), 'utf8'));
  } catch {
    return null;
  }
}

export const devinProvider: ProviderAdapter = {
  id: 'devin',
  kind: 'native_profile',
  binary: 'devin',

  async login(accountName: string, options: LoginOptions = {}): Promise<AccountRecord> {
    return nativeLogin('devin', accountName, options, async (dir) => {
      const data = path.join(dir, 'data');
      const config = path.join(dir, 'config');
      ensureDir(data);
      ensureDir(config);
      const args = ['auth', 'login'];
      if (options.forceManualTokenFlow) args.push('--force-manual-token-flow');
      await runLogin('devin', args, { ...loginEnv(), XDG_DATA_HOME: data, XDG_CONFIG_HOME: config }, dir);
      const creds = readDevinToml(dir);
      if (!creds) throw new Error('Devin login did not save a usable API key in credentials.toml');
      return {
        files: { 'data/devin/credentials.toml': fs.readFileSync(path.join(data, 'devin/credentials.toml'), 'utf8') },
        identity: { email: creds.email ?? creds.user_email },
      };
    });
  },

  hasCredential(account: AccountRecord): boolean {
    const profileDir = account.profileDir ?? getProfileDir('devin', account.name);
    return Boolean(readDevinToml(profileDir));
  },

  async fetchUsage(account: AccountRecord): Promise<UsageResult> {
    const profileDir = account.profileDir ?? getProfileDir('devin', account.name);
    const creds = readDevinToml(profileDir);
    if (!creds) return { ok: false, windows: [], error: 'No Devin credential stored' };
    return { ok: true, windows: [] };
  },

  async refreshIfIdle(
    account: AccountRecord,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<RefreshResult> {
    if (!options.force) return { ok: true, refreshed: false };
    const profileDir = account.profileDir ?? getProfileDir('devin', account.name);
    if (getLiveProfilePids(profileDir).length > 0) {
      return { ok: false, skippedBusy: true, error: 'Profile has a running Devin session; refresh skipped' };
    }
    const consumeLock = path.join(getLocksDir(), `consume-${account.name}.lock`);
    try {
      return await withDirLock(
        consumeLock,
        async () => {
          if (getLiveProfilePids(profileDir).length > 0) {
            return { ok: false, skippedBusy: true, error: 'Profile became active; refresh skipped' };
          }
          const before = JSON.stringify(readDevinToml(profileDir));
          const dataDir = path.join(profileDir, 'data');
          const configDir = path.join(profileDir, 'config');
          try {
            await execFileAsync('devin', ['auth', 'status'], {
              env: { ...loginEnv(), XDG_DATA_HOME: dataDir, XDG_CONFIG_HOME: configDir },
              signal: options.signal,
              timeout: 20_000,
            });
          } catch (err: any) {
            const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join(' ');
            if (AUTH_ERROR_RE.test(detail)) {
              return { ok: false, needsRelogin: true, error: 'Devin session expired; run `asx login devin <name>`' };
            }
            return { ok: false, error: `devin auth status failed: ${err?.message ?? String(err)}` };
          }
          const afterCreds = readDevinToml(profileDir);
          if (!afterCreds) {
            return { ok: false, needsRelogin: true, error: 'No Devin credential after refresh' };
          }
          return { ok: true, refreshed: JSON.stringify(afterCreds) !== before };
        },
        { timeoutMs: 10_000, stalenessMs: 45_000, signal: options.signal },
      );
    } catch (err: any) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  },

  cleanup(account: AccountRecord): void {
    fs.rmSync(account.profileDir ?? getProfileDir('devin', account.name), { recursive: true, force: true });
  },
};

// --- Pi (`PI_CODING_AGENT_DIR`) ---

export function validPiAuth(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const entries = Object.values(data);
  return entries.length > 0 && entries.every(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const key = entry.type === 'api_key' ? entry.key : entry.type === 'oauth' ? entry.access : null;
    return typeof key === 'string' && key.trim().length > 0;
  });
}

export const piProvider: ProviderAdapter = {
  id: 'pi',
  kind: 'native_profile',
  binary: 'pi',
  envHomeKey: 'PI_CODING_AGENT_DIR',

  async login(accountName: string, options: LoginOptions = {}): Promise<AccountRecord> {
    return nativeLogin('pi', accountName, options, async (dir, profileDir) => {
      const authPath = path.join(dir, 'auth.json');
      if (process.env.PI_AUTH_JSON) {
        atomicWriteText(authPath, process.env.PI_AUTH_JSON);
      } else {
        console.log('Run /login inside Pi, then exit.');
        await runLogin('pi', [], { ...loginEnv(), PI_CODING_AGENT_DIR: dir }, dir);
      }
      const next = readJsonSafe<Record<string, unknown>>(authPath);
      if (!validPiAuth(next)) throw new Error('Pi login did not save usable credentials in auth.json');
      const old = path.join(profileDir, 'auth.json');
      const previous = readJsonSafe<Record<string, unknown>>(old);
      if (fs.existsSync(old) && (!previous || typeof previous !== 'object' || Array.isArray(previous))) {
        throw new Error('Cannot safely update invalid Pi auth.json');
      }
      return { files: { 'auth.json': JSON.stringify({ ...previous, ...next }) } };
    });
  },

  hasCredential(account: AccountRecord): boolean {
    const profileDir = account.profileDir ?? getProfileDir('pi', account.name);
    return validPiAuth(readJsonSafe(path.join(profileDir, 'auth.json')));
  },

  async fetchUsage(account: AccountRecord): Promise<UsageResult> {
    return this.hasCredential(account)
      ? { ok: true, windows: [] }
      : { ok: false, windows: [], error: 'No Pi auth.json stored' };
  },

  async refreshIfIdle(): Promise<RefreshResult> {
    return { ok: true, refreshed: false };
  },

  cleanup(account: AccountRecord): void {
    fs.rmSync(account.profileDir ?? getProfileDir('pi', account.name), { recursive: true, force: true });
  },
};
