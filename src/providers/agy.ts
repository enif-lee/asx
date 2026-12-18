import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  isMacOS,
  readKeychainPassword,
  writeKeychainPassword,
} from '../platform/macos-keychain.js';
import { getRunningAgyPids } from '../platform/process.js';
import {
  getAccount,
  getActiveAccountName,
  setActiveAccount,
  upsertAccount,
  type AccountRecord,
} from '../store/accounts.js';
import { atomicWriteText, ensureDir } from '../store/fsutil.js';
import { withDirLock } from '../store/lock.js';
import { getDefaultAgyTokenPath, getLocksDir, getProfileDir } from '../store/paths.js';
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

const AGY_KEYCHAIN_SERVICE = 'gemini';
const AGY_KEYCHAIN_ACCOUNT = 'antigravity';
const AGY_OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const AGY_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AGY_CODEASSIST_BASE = 'https://daily-cloudcode-pa.googleapis.com';
const AGY_USER_AGENT = 'antigravity/1.104.0 linux/arm64';
const AGY_HUB_USER_AGENT = 'antigravity/hub/2.23.0 darwin/arm64';
const AGY_DEFAULT_PROJECT = 'default-cli-project';

function agyHeaders(accessToken: string, userAgent = AGY_USER_AGENT): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': userAgent,
  };
}

/**
 * Parse `/v1internal:retrieveUserQuotaSummary` into pooled `(5h)` / `(7d)` quota windows
 * and `bankedResets` reset coupons.
 */
export function parseAgyQuotaSummary(payload: any): { windows: QuotaWindow[]; resets: ResetCoupon[] } {
  const byLabel = new Map<string, { usedPct: number; resetsAt: string | null; windowSecs: number | null }>();
  const groups: any[] = Array.isArray(payload?.groups) && payload.groups.length
    ? payload.groups
    : Array.isArray(payload?.buckets) && payload.buckets.length
      ? [{ displayName: '', buckets: payload.buckets }]
      : [];

  for (const g of groups) {
    const groupName = String(g?.displayName ?? '');
    const isGemini = /gemini/i.test(groupName) || !/claude|gpt|3p/i.test(groupName);
    const defaultPool = /argon/i.test(groupName) ? 'argon' : isGemini ? 'gemini' : 'claude';
    for (const b of g?.buckets || []) {
      const rawFrac = b?.remainingFraction ?? b?.remaining_fraction;
      if (typeof rawFrac !== 'number' || !Number.isFinite(rawFrac)) continue;
      const bucketId = String(b?.bucketId ?? b?.bucket_id ?? '').toLowerCase();
      const pool = bucketId.startsWith('gemini-argon-') || /argon/i.test(bucketId)
        ? 'argon'
        : bucketId.startsWith('3p-')
          ? 'claude'
          : defaultPool;
      const usedPct = Math.round(Math.max(0, Math.min(100, (1 - rawFrac) * 100)) * 10) / 10;
      const desc = String(b?.displayName ?? b?.display_name ?? b?.window ?? '').toLowerCase();
      const winLabel = /week|7d/i.test(desc)
        ? '7d'
        : /five|5h|5-hour/i.test(desc)
          ? '5h'
          : typeof b?.window === 'string' && b.window
            ? b.window.toLowerCase()
            : '5h';
      const rawReset = b?.resetTime ?? b?.reset_time;
      const resetsAt = typeof rawReset === 'string' && rawReset ? rawReset : null;
      const windowSecs = winLabel === '7d' ? 7 * 86400 : winLabel === '5h' ? 5 * 3600 : null;
      const label = `${pool} (${winLabel})`;
      const cur = byLabel.get(label) ?? { usedPct: 0, resetsAt: null, windowSecs };
      cur.usedPct = Math.max(cur.usedPct, usedPct);
      if (resetsAt && (!cur.resetsAt || resetsAt < cur.resetsAt)) cur.resetsAt = resetsAt;
      byLabel.set(label, cur);
    }
  }

  const windows: QuotaWindow[] = [...byLabel.entries()].map(([windowLabel, entry]) => ({
    windowLabel,
    usedPct: entry.usedPct,
    resetsAt: entry.resetsAt,
    windowStart: entry.windowSecs ? computeWindowStart(entry.resetsAt, entry.windowSecs) : null,
  }));

  const rank = (label: string) => {
    const l = label.toLowerCase();
    if (l.startsWith('gemini (5h)')) return 0;
    if (l.startsWith('gemini (7d)')) return 1;
    if (l.startsWith('gemini')) return 2;
    if (l.startsWith('argon (5h)')) return 3;
    if (l.startsWith('argon (7d)')) return 4;
    if (l.startsWith('argon')) return 5;
    if (l.startsWith('claude (5h)')) return 6;
    if (l.startsWith('claude (7d)')) return 7;
    return 8;
  };
  windows.sort((a, b) => rank(a.windowLabel) - rank(b.windowLabel) || a.windowLabel.localeCompare(b.windowLabel));

  const resets: ResetCoupon[] = [];
  const rawBanked = payload?.bankedResets ?? payload?.banked_resets;
  if (Array.isArray(rawBanked)) {
    for (const r of rawBanked) {
      const count = Number(r?.remainingCount ?? r?.remaining_count ?? 0);
      if (!Number.isFinite(count) || count <= 0) continue;
      const rawLabel = r?.displayLabel ?? r?.display_label;
      const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : 'reset';
      const rawExp = r?.expireTime ?? r?.expire_time;
      const expiresAt = typeof rawExp === 'string' && rawExp ? rawExp : null;
      resets.push({ label, remaining: count, expiresAt });
    }
  }
  resets.sort((a, b) => (a.expiresAt ?? '\uffff').localeCompare(b.expiresAt ?? '\uffff'));

  return { windows, resets };
}

/**
 * Collapse per-model agy quota buckets into pool rows (`gemini`, `argon`, `claude`),
 * taking the worst (max) usedPct and earliest resetTime per pool — matching v1 display.
 */
export function aggregateAgyQuotaBuckets(buckets: any[]): QuotaWindow[] {
  const pools = new Map<string, { used: number; resetsAt: string | null; types: Set<string> }>();
  for (const b of buckets || []) {
    const id = b?.modelId;
    if (typeof id !== 'string' || !id || /^(chat_|tab_)/.test(id)) continue;
    const frac = b.remainingFraction;
    if (typeof frac !== 'number' || !Number.isFinite(frac)) continue;

    const pool =
      /^gemini-4-argon/i.test(id) || /argon/i.test(id)
        ? 'argon'
        : /^gemini/i.test(id)
          ? 'gemini'
          : 'claude';
    const used = Math.round(Math.max(0, Math.min(100, (1 - frac) * 100)) * 10) / 10;
    const tokenType = typeof b.tokenType === 'string' ? b.tokenType : '';
    const key = tokenType ? `${pool}|${tokenType}` : pool;
    const cur = pools.get(key) ?? { used: 0, resetsAt: null, types: new Set<string>() };
    cur.used = Math.max(cur.used, used);
    if (typeof b.resetTime === 'string' && b.resetTime && (!cur.resetsAt || b.resetTime < cur.resetsAt)) {
      cur.resetsAt = b.resetTime;
    }
    if (tokenType) cur.types.add(tokenType);
    pools.set(key, cur);
  }

  const typesPerPool = new Map<string, number>();
  for (const [key, entry] of pools) {
    const pool = key.split('|')[0]!;
    typesPerPool.set(pool, (typesPerPool.get(pool) ?? 0) + entry.types.size);
  }

  const out: QuotaWindow[] = [];
  for (const [key, entry] of pools) {
    const [pool, tokenType] = key.split('|');
    const label = (typesPerPool.get(pool!) ?? 0) > 1 && tokenType ? `${pool} (${tokenType})` : pool!;
    out.push({
      windowLabel: label,
      usedPct: entry.used,
      resetsAt: entry.resetsAt,
      windowStart: null,
    });
  }

  const rank = (label: string) => {
    const l = label.toLowerCase();
    if (l.startsWith('gemini')) return 0;
    if (l.startsWith('argon')) return 1;
    if (l.startsWith('claude')) return 2;
    return 3;
  };
  return out.sort((a, b) => rank(a.windowLabel) - rank(b.windowLabel) || a.windowLabel.localeCompare(b.windowLabel));
}

async function resolveAgyProject(accessToken: string, signal?: AbortSignal): Promise<string> {
  try {
    const res = await fetch(`${AGY_CODEASSIST_BASE}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: agyHeaders(accessToken),
      body: JSON.stringify({
        metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' },
      }),
      signal: usageTimeout(signal, 8000),
    });
    if (res.ok) {
      const data: any = await res.json().catch(() => null);
      if (typeof data?.cloudaicompanionProject === 'string' && data.cloudaicompanionProject) {
        return data.cloudaicompanionProject;
      }
    }
  } catch {
    // fall back to default project
  }
  return AGY_DEFAULT_PROJECT;
}

function snapshotPath(profileDir: string): string {
  return path.join(profileDir, 'token.json');
}

function keychainSnapshotPath(profileDir: string): string {
  return path.join(profileDir, 'keychain.raw');
}

export function readLiveAgyToken(): string | null {
  const filePath = getDefaultAgyTokenPath();
  try {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8');
      if (text.trim() && parseAgyToken(text)?.accessToken) return text;
    }
  } catch {
    // fall through to keychain
  }
  if (isMacOS()) {
    try {
      const kc = readKeychainPassword(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
      if (kc && kc.trim() && parseAgyToken(kc)?.accessToken) return kc;
    } catch {
      // ignore
    }
  }
  return null;
}

function readLiveAgyKeychainRaw(): string | null {
  if (!isMacOS()) return null;
  try {
    const kc = readKeychainPassword(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
    return kc && kc.trim() ? kc : null;
  } catch {
    return null;
  }
}

export function writeLiveAgyToken(raw: string, keychainRaw?: string | null): void {
  const prevFile = readLiveAgyToken();
  const prevKc = isMacOS() && keychainRaw ? readLiveAgyKeychainRaw() : null;
  try {
    atomicWriteText(getDefaultAgyTokenPath(), raw, 0o600);
    if (isMacOS() && keychainRaw) {
      writeKeychainPassword(AGY_KEYCHAIN_SERVICE, keychainRaw, AGY_KEYCHAIN_ACCOUNT);
    }
  } catch (err) {
    // Rollback on partial failure
    try {
      if (prevFile) atomicWriteText(getDefaultAgyTokenPath(), prevFile, 0o600);
      if (isMacOS() && prevKc) writeKeychainPassword(AGY_KEYCHAIN_SERVICE, prevKc, AGY_KEYCHAIN_ACCOUNT);
    } catch {
      // best-effort rollback
    }
    throw err;
  }
}

export function readAgySnapshot(profileDir: string): string | null {
  try {
    const p = snapshotPath(profileDir);
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, 'utf8');
      return raw.trim() ? raw : null;
    }
  } catch {
    // ignore
  }
  return null;
}

function readAgyKeychainSnapshot(profileDir: string): string | null {
  try {
    const p = keychainSnapshotPath(profileDir);
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, 'utf8');
      return raw.trim() ? raw : null;
    }
  } catch {
    // ignore
  }
  return null;
}

export function writeAgySnapshot(profileDir: string, raw: string, captureLiveKeychain = false): void {
  ensureDir(profileDir, 0o700);
  atomicWriteText(snapshotPath(profileDir), raw, 0o600);
  if (captureLiveKeychain) {
    const kc = readLiveAgyKeychainRaw();
    if (kc) atomicWriteText(keychainSnapshotPath(profileDir), kc, 0o600);
  }
}

export function parseAgyToken(raw: string | null): {
  accessToken?: string;
  refreshToken?: string;
  email?: string;
  expiry?: number;
} | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw);
    if (!d || typeof d !== 'object') return null;
    const tok = d.token && typeof d.token === 'object' ? d.token : d;
    const accessToken = tok.access_token ?? tok.accessToken ?? d.access_token ?? d.accessToken;
    const refreshToken = tok.refresh_token ?? tok.refreshToken ?? d.refresh_token ?? d.refreshToken;
    const email =
      typeof d.id_token_email === 'string'
        ? d.id_token_email
        : typeof d.email === 'string'
          ? d.email
          : typeof tok.email === 'string'
            ? tok.email
            : undefined;
    const rawExpiry = tok.expiry_date ?? tok.expiry ?? d.expiry_date ?? d.expiry;
    let expiry: number | undefined;
    if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry)) {
      expiry = rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry;
    } else if (typeof rawExpiry === 'string' && rawExpiry.trim()) {
      const normalized = rawExpiry.trim().replace(/(\.\d{3})\d+/, '$1');
      const ms = Date.parse(normalized);
      if (Number.isFinite(ms)) expiry = ms;
    }
    return { accessToken, refreshToken, email, expiry };
  } catch {
    return null;
  }
}

export async function killPidsGracefully(pids: number[]): Promise<void> {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const remaining = getRunningAgyPids().filter((p) => pids.includes(p));
    if (remaining.length === 0) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  for (const pid of getRunningAgyPids().filter((p) => pids.includes(p))) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function handleRunningAgyBeforeMutate(
  actionLabel: string,
  options: { force?: boolean } = {},
): Promise<void> {
  const running = getRunningAgyPids();
  if (running.length === 0) return;
  if (options.force) {
    await killPidsGracefully(running);
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      `Cannot ${actionLabel} while agy is running (PID: ${running.join(', ')}). Exit running agy sessions first.`,
    );
  }
  const { confirmPrompt } = await import('../ui/shell.js');
  const shouldKill = await confirmPrompt(
    `Running agy process(es) found (PID: ${running.join(', ')}). Force-kill all and continue?`,
    false,
  );
  if (!shouldKill) {
    throw new Error(`Aborted ${actionLabel}: agy is still running (PID: ${running.join(', ')}).`);
  }
  await killPidsGracefully(running);
}

/**
 * Single-slot switch for `agy`:
 * 1) Prompts to force-kill if another `agy` process is running (or refuses in non-TTY)
 * 2) Captures current live token back into the outgoing active account snapshot
 * 3) Writes target snapshot into OS Keychain (`gemini`/`antigravity`) + token file
 */
export async function switchAgyAccount(targetName: string, options: { force?: boolean } = {}): Promise<void> {
  const target = getAccount(targetName, 'agy');
  if (!target) throw new Error(`Agy account "${targetName}" not found`);

  await handleRunningAgyBeforeMutate('switch agy account', options);

  const lockDir = path.join(getLocksDir(), 'agy-slot.lock');
  await withDirLock(lockDir, () => {
    const prevName = getActiveAccountName('agy');
    if (prevName && prevName !== targetName) {
      const prevAcct = getAccount(prevName, 'agy');
      const live = readLiveAgyToken();
      if (prevAcct && live) {
        writeAgySnapshot(prevAcct.profileDir ?? getProfileDir('agy', prevName), live, true);
      }
    }

    const targetDir = target.profileDir ?? getProfileDir('agy', targetName);
    const snap = readAgySnapshot(targetDir);
    if (!snap) {
      throw new Error(`No saved snapshot for agy account "${targetName}". Run: asx login agy ${targetName}`);
    }
    writeLiveAgyToken(snap, readAgyKeychainSnapshot(targetDir));
    setActiveAccount('agy', targetName);
  });
}

export const agyProvider: ProviderAdapter = {
  id: 'agy',
  kind: 'single_slot',
  binary: 'agy',

  async login(accountName: string, options: LoginOptions = {}): Promise<AccountRecord> {
    if (!options.fromLive) {
      await handleRunningAgyBeforeMutate('run agy login');
    }

    const profileDir = getProfileDir('agy', accountName);
    ensureDir(profileDir, 0o700);

    const slotLock = path.join(getLocksDir(), 'agy-slot.lock');
    return withDirLock(
      slotLock,
      () => {
        // Backup outgoing active account before running `agy login`
        const prevName = getActiveAccountName('agy');
        if (prevName && prevName !== accountName) {
          const prevAcct = getAccount(prevName, 'agy');
          const liveBefore = readLiveAgyToken();
          if (prevAcct && liveBefore) {
            writeAgySnapshot(prevAcct.profileDir ?? getProfileDir('agy', prevName), liveBefore, true);
          }
        }

        if (!options.fromLive) {
          const res = spawnSync('agy', ['login'], { stdio: 'inherit' });
          if (res.error) throw new Error(`Failed to execute 'agy': ${res.error.message}`);
          if (res.status !== 0) throw new Error(`agy login exited with code ${res.status ?? 1}`);
        }

        const live = readLiveAgyToken();
        const parsed = parseAgyToken(live);
        if (!live || !parsed?.accessToken) {
          throw new Error('No live agy OAuth token found in Keychain or ~/.gemini/antigravity-cli/antigravity-oauth-token');
        }

        writeAgySnapshot(profileDir, live, true);
        return upsertAccount(
          {
            name: accountName,
            provider: 'agy',
            kind: 'single_slot',
            label: options.label ?? parsed.email,
            profileDir,
            identity: { email: parsed.email },
          },
          { setActive: true },
        );
      },
      { timeoutMs: 10_000, stalenessMs: 300_000 },
    );
  },

  hasCredential(account: AccountRecord): boolean {
    const profileDir = account.profileDir ?? getProfileDir('agy', account.name);
    return Boolean(parseAgyToken(readAgySnapshot(profileDir))?.accessToken);
  },

  async fetchUsage(account: AccountRecord, signal?: AbortSignal): Promise<UsageResult> {
    const profileDir = account.profileDir ?? getProfileDir('agy', account.name);
    const isActive = getActiveAccountName('agy') === account.name;
    const raw = (isActive ? readLiveAgyToken() : null) ?? readAgySnapshot(profileDir);
    const parsed = parseAgyToken(raw);
    if (!parsed?.accessToken) {
      return { ok: false, windows: [], error: 'No agy OAuth token stored' };
    }

    try {
      const project = await resolveAgyProject(parsed.accessToken, signal);
      let summaryResets: ResetCoupon[] | undefined;
      const summaryRes = await fetch(`${AGY_CODEASSIST_BASE}/v1internal:retrieveUserQuotaSummary`, {
        method: 'POST',
        headers: agyHeaders(parsed.accessToken, AGY_HUB_USER_AGENT),
        body: JSON.stringify({ project }),
        signal: usageTimeout(signal),
      }).catch(() => null);
      if (summaryRes && (summaryRes.status === 401 || summaryRes.status === 403)) {
        return {
          ok: false,
          windows: [],
          httpStatus: summaryRes.status,
          unauthorized: summaryRes.status === 401,
          error: `HTTP ${summaryRes.status}`,
        };
      }
      if (summaryRes?.ok) {
        const summaryData: any = await summaryRes.json().catch(() => null);
        if (summaryData && typeof summaryData === 'object') {
          const parsedSummary = parseAgyQuotaSummary(summaryData);
          summaryResets = parsedSummary.resets;
          if (parsedSummary.windows.length > 0) {
            return { ok: true, windows: parsedSummary.windows, resets: summaryResets };
          }
        }
      }

      const res = await fetch(`${AGY_CODEASSIST_BASE}/v1internal:retrieveUserQuota`, {
        method: 'POST',
        headers: agyHeaders(parsed.accessToken),
        body: JSON.stringify({ project }),
        signal: usageTimeout(signal),
      });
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
      const data: any = await res.json();
      const buckets: any[] = Array.isArray(data?.buckets) ? data.buckets : [];
      const windows = aggregateAgyQuotaBuckets(buckets);
      return { ok: true, windows, ...(summaryResets !== undefined ? { resets: summaryResets } : {}) };
    } catch (err: any) {
      return { ok: false, windows: [], error: err?.message ?? String(err) };
    }
  },

  async refreshIfIdle(
    account: AccountRecord,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<RefreshResult> {
    const clientSecret = process.env.ASX_AGY_OAUTH_CLIENT_SECRET?.trim();
    if (!clientSecret) return { ok: true, refreshed: false };
    const profileDir = account.profileDir ?? getProfileDir('agy', account.name);
    if (getActiveAccountName('agy') === account.name && getRunningAgyPids().length > 0) {
      return { ok: false, skippedBusy: true, error: 'Active agy process is running; refresh skipped' };
    }

    // Fast path before acquiring locks on proactive checks when the token is still fresh
    if (!options.force) {
      const isActive = getActiveAccountName('agy') === account.name;
      const quickRaw = (isActive ? readLiveAgyToken() : null) ?? readAgySnapshot(profileDir);
      const quickParsed = parseAgyToken(quickRaw);
      if (
        !quickParsed ||
        typeof quickParsed.expiry !== 'number' ||
        !Number.isFinite(quickParsed.expiry) ||
        Date.now() + REFRESH_EXPIRY_BUFFER_MS < quickParsed.expiry
      ) {
        return { ok: true, refreshed: false };
      }
    }

    const consumeLock = path.join(getLocksDir(), `consume-${account.name}.lock`);
    const slotLock = path.join(getLocksDir(), 'agy-slot.lock');

    try {
      return await withDirLock(
        consumeLock,
        async () => {
          let raw: string | null = null;
          let busy = false;

          await withDirLock(slotLock, () => {
            const isActive = getActiveAccountName('agy') === account.name;
            if (isActive && getRunningAgyPids().length > 0) {
              busy = true;
              return;
            }
            raw = (isActive ? readLiveAgyToken() : null) ?? readAgySnapshot(profileDir);
          }, { signal: options.signal });

          if (busy) {
            return { ok: false, skippedBusy: true, error: 'Active agy process is running; refresh skipped' };
          }
          const parsed = parseAgyToken(raw);
          if (
            !options.force &&
            (!parsed || typeof parsed.expiry !== 'number' || !Number.isFinite(parsed.expiry) || Date.now() + REFRESH_EXPIRY_BUFFER_MS < parsed.expiry)
          ) {
            return { ok: true, refreshed: false };
          }
          if (!raw || !parsed?.refreshToken) {
            return { ok: false, needsRelogin: true, error: 'No agy refresh token stored' };
          }
          if (options.signal?.aborted) {
            return { ok: false, error: 'Aborted' };
          }

          try {
            const res = await fetch(AGY_OAUTH_TOKEN_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: parsed.refreshToken,
                client_id: AGY_OAUTH_CLIENT_ID,
                client_secret: clientSecret,
              }),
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
            const next: any = await res.json();
            if (typeof next?.access_token !== 'string' || !next.access_token) {
              return { ok: false, error: 'Missing access_token in refresh response' };
            }

            const root = JSON.parse(raw);
            const targetObj = root.token && typeof root.token === 'object' ? root.token : root;
            targetObj.access_token = next.access_token;
            if (typeof next.refresh_token === 'string' && next.refresh_token) {
              targetObj.refresh_token = next.refresh_token;
            }
            if (typeof next.expires_in === 'number' && Number.isFinite(next.expires_in) && next.expires_in > 0) {
              targetObj.expires_in = next.expires_in;
              const expMs = Date.now() + next.expires_in * 1000;
              const expIso = new Date(expMs).toISOString();
              if ('expiry' in targetObj) targetObj.expiry = expIso;
              if ('expiry_date' in targetObj || !('expiry' in targetObj)) targetObj.expiry_date = expMs;
            }
            const updated = JSON.stringify(root);

            if (!fs.existsSync(profileDir)) {
              return { ok: false, error: 'Profile removed during refresh' };
            }

            let skippedConcurrent = false;
            await withDirLock(slotLock, () => {
              if (!fs.existsSync(profileDir)) {
                skippedConcurrent = true;
                return;
              }
              const isActive = getActiveAccountName('agy') === account.name;
              if (isActive && getRunningAgyPids().length > 0) {
                skippedConcurrent = true;
                return;
              }
              const latest = (isActive ? readLiveAgyToken() : null) ?? readAgySnapshot(profileDir);
              const latestRt = parseAgyToken(latest)?.refreshToken;
              if (latestRt && latestRt !== parsed.refreshToken) {
                skippedConcurrent = true;
                return;
              }

              writeAgySnapshot(profileDir, updated);
              // Keep JSON keychain.raw in sync for both active and inactive snapshots (skip non-JSON raw blobs)
              const existingKcSnap = readAgyKeychainSnapshot(profileDir);
              const kcSnapIsJson = Boolean(existingKcSnap && parseAgyToken(existingKcSnap)?.accessToken);
              if (kcSnapIsJson) {
                atomicWriteText(keychainSnapshotPath(profileDir), updated, 0o600);
              }
              if (isActive) {
                writeLiveAgyToken(updated);
                if (isMacOS() && kcSnapIsJson) {
                  try {
                    writeKeychainPassword(AGY_KEYCHAIN_SERVICE, updated, AGY_KEYCHAIN_ACCOUNT);
                  } catch {
                    // locked/unavailable Keychain: live token file already holds the refreshed token
                  }
                }
              }
            });
            if (skippedConcurrent) {
              return { ok: false, error: 'Agy token modified or became active during refresh' };
            }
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
    const profileDir = account.profileDir ?? getProfileDir('agy', account.name);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  },
};
