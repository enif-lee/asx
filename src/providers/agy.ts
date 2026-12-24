import { commitFiles, loginEnv, readOptional, replaceFile, runLogin } from './login.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  deleteKeychainPassword,
  isMacOS,
  readKeychainPassword,
  writeKeychainPassword,
} from '../platform/macos-keychain.js';
import { getRunningAgyPids } from '../platform/process.js';
import {
  checkIdentity,
  getAccount,
  registrationLock,
  registrationProfile,
  validateRegistration,
  getActiveAccountName,
  setActiveAccount,
  upsertAccount,
  type AccountRecord,
} from '../store/accounts.js';
import { withDirLock, withDirLockSync } from '../store/lock.js';
import { findStashedSuccessor, retireStashedSuccessor, sha256Hex, stashSuccessor } from '../store/unclaimed.js';
import { getAgySlotLock, getDefaultAgyTokenPath, getLocksDir, getProfileDir, getUnclaimedDir } from '../store/paths.js';
import {
  computeWindowStart,
  decodeJwtPayload,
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

interface AgySlot {
  file: string | null;
  keychain: string | null;
}

function readSlot(): AgySlot {
  return {
    file: readOptional(getDefaultAgyTokenPath()),
    keychain: isMacOS() ? readKeychainPassword(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT) : null,
  };
}

function slotToken(slot: AgySlot): string | null {
  const file = parseAgyToken(slot.file);
  const keychain = parseAgyToken(slot.keychain);
  if (slot.file && slot.keychain && (!file?.accessToken || file.accessToken !== keychain?.accessToken ||
      (file.email && keychain.email && file.email !== keychain.email) ||
      (file.refreshToken && keychain.refreshToken && file.refreshToken !== keychain.refreshToken))) {
    throw new Error('agy token file and Keychain disagree. Sign in to agy again before capturing credentials.');
  }
  return file?.accessToken ? slot.file : keychain?.accessToken ? slot.keychain : null;
}

export function readLiveAgyToken(): string | null {
  return slotToken(readSlot());
}

function writeSlot(slot: AgySlot): void {
  replaceFile(getDefaultAgyTokenPath(), slot.file);
  if (!isMacOS()) return;
  if (slot.keychain !== null) {
    writeKeychainPassword(AGY_KEYCHAIN_SERVICE, slot.keychain, AGY_KEYCHAIN_ACCOUNT);
  } else if (!deleteKeychainPassword(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)) {
    throw new Error('Cannot clear the agy Keychain slot');
  }
}

function switchSlot<T>(before: AgySlot, after: AgySlot, commit: () => T, write = writeSlot): T {
  slotToken(after);
  try {
    write(after);
    return commit();
  } catch (err) {
    write(before);
    throw err;
  }
}

export function readAgySnapshot(profileDir: string): string | null {
  return readOptional(path.join(profileDir, 'token.json'));
}

function readSnapshot(profileDir: string): AgySlot {
  return {
    file: readAgySnapshot(profileDir),
    keychain: isMacOS() ? readOptional(path.join(profileDir, 'keychain.raw')) : null,
  };
}

function saveSnapshot<T>(dir: string, slot: AgySlot, commit: () => T): T {
  const raw = slotToken(slot);
  if (!raw) throw new Error('No usable agy OAuth token found');
  return commitFiles(dir, { 'token.json': raw, 'keychain.raw': slot.keychain }, commit);
}

export function writeAgySnapshot(profileDir: string, raw: string): void {
  saveSnapshot(profileDir, { file: raw, keychain: null }, () => {});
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
    const rawAccess = tok.access_token ?? tok.accessToken ?? d.access_token ?? d.accessToken;
    const rawRefresh = tok.refresh_token ?? tok.refreshToken ?? d.refresh_token ?? d.refreshToken;
    const accessToken = typeof rawAccess === 'string' && rawAccess.trim() ? rawAccess : undefined;
    const refreshToken = typeof rawRefresh === 'string' && rawRefresh.trim() ? rawRefresh : undefined;
    const idToken = d.id_token ?? tok.id_token;
    const claims = typeof idToken === 'string' ? decodeJwtPayload(idToken) : null;
    const email =
      typeof d.id_token_email === 'string'
        ? d.id_token_email
        : typeof d.email === 'string'
          ? d.email
          : typeof tok.email === 'string'
            ? tok.email
            : typeof claims?.email === 'string' ? claims.email : undefined;
    const rawExpiry = tok.expiry_date ?? tok.expiry ?? d.expiry_date ?? d.expiry;
    let expiry: number | undefined;
    if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry)) {
      expiry = rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry;
    } else if (typeof rawExpiry === 'string' && rawExpiry.trim()) {
      const normalized = rawExpiry.trim().replace(/(\.\d{3})\d+/, '$1');
      const ms = Date.parse(normalized);
      if (Number.isFinite(ms)) expiry = ms;
    }
    if (!accessToken) return null;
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
  options: {
    force?: boolean;
    getRunningPids?: () => number[];
    killPids?: (pids: number[]) => Promise<void>;
  } = {},
): Promise<void> {
  const running = (options.getRunningPids ?? getRunningAgyPids)();
  if (running.length === 0) return;
  const kill = options.killPids ?? killPidsGracefully;
  if (options.force) {
    await kill(running);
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
  await kill(running);
}

/**
 * Returns true when the current live agy token belongs to `target`, allowing
 * same-account launches to reuse the active slot without killing running agy sessions.
 */
export function isAgyLiveMatchingTarget(
  target: Pick<AccountRecord, 'identity'>,
  liveRaw: string | null,
  snapRaw: string | null,
): boolean {
  const liveParsed = parseAgyToken(liveRaw);
  if (!liveParsed?.accessToken) return false;
  const snapParsed = parseAgyToken(snapRaw);
  const expectedEmail = (target.identity?.email?.trim() || snapParsed?.email?.trim())?.toLowerCase();
  const liveEmail = liveParsed.email?.trim().toLowerCase();
  if (expectedEmail && liveEmail) return liveEmail === expectedEmail;
  if (snapParsed?.refreshToken && liveParsed.refreshToken) {
    return liveParsed.refreshToken === snapParsed.refreshToken;
  }
  if (snapParsed?.accessToken && liveParsed.accessToken) {
    return liveParsed.accessToken === snapParsed.accessToken;
  }
  return false;
}

function agyDir(account: AccountRecord): string {
  return account.profileDir ?? getProfileDir('agy', account.name);
}

// An active name is local to ASX_HOME. A different home or a direct agy login
// may already own the machine-wide live slot.
function ownsSlot(account: AccountRecord, raw: string | null): boolean {
  return isAgyLiveMatchingTarget(account, raw, readAgySnapshot(agyDir(account)));
}

function accountToken(account: AccountRecord): string | null {
  if (getActiveAccountName('agy') === account.name) {
    const raw = readLiveAgyToken();
    if (ownsSlot(account, raw)) return raw;
  }
  return readAgySnapshot(agyDir(account));
}

// Called under the host slot lock both for a fresh response and when adopting a
// successor that could not be committed while an interactive login held the slot.
function persistRefresh(account: AccountRecord, consumed: string, updated: string): void {
  const dir = agyDir(account);
  const current = getAccount(account.name, 'agy');
  if (!current || current.credentialId !== account.credentialId || !fs.existsSync(dir)) {
    throw new Error('agy account changed during refresh');
  }
  const active = getActiveAccountName('agy') === account.name;
  if (active && getRunningAgyPids().length) throw new Error('agy became active during refresh');
  const slot = active ? readSlot() : null;
  const owned = slot && ownsSlot(account, slotToken(slot));
  const previous = owned ? slot : readSnapshot(dir);
  if (parseAgyToken(slotToken(previous))?.refreshToken !== consumed) {
    throw new Error('agy token changed during refresh');
  }
  const after = { file: updated, keychain: previous.keychain ? updated : null };
  const persist = () => saveSnapshot(dir, after, () => {});
  if (owned) switchSlot(slot, after, persist);
  else persist();
}

function backupActive(slot: AgySlot): void {
  const name = getActiveAccountName('agy');
  const active = name && getAccount(name, 'agy');
  const raw = slotToken(slot);
  if (!raw) {
    if (slot.file || slot.keychain) throw new Error('Cannot replace an unreadable agy credential');
    return;
  }
  if (active && ownsSlot(active, raw)) {
    saveSnapshot(agyDir(active), slot, () => {});
    return;
  }
  // A direct login or another ASX home may have rotated this token. Keep it
  // recoverable without associating it with an unrelated local account.
  const dir = path.join(getUnclaimedDir(), 'agy-' + sha256Hex(raw).slice(0, 16));
  saveSnapshot(dir, slot, () => {});
  console.warn(`Saved the unrecognized agy login in ${dir}`);
}

function registerSlot(name: string, slot: AgySlot, label?: string): AccountRecord {
  const existing = validateRegistration('agy', name, 'single_slot');
  const profileDir = registrationProfile('agy', name, existing);
  const parsed = parseAgyToken(slotToken(slot));
  if (!parsed) throw new Error('No live agy OAuth token found. Complete sign-in before exiting agy.');
  const identity = { email: parsed.email };
  checkIdentity(existing, identity);
  return saveSnapshot(profileDir, slot, () => upsertAccount(
    { name, provider: 'agy', kind: 'single_slot', label, profileDir, identity },
    { setActive: true },
  ));
}

export function importAgySlot(name: string, expected: string, label?: string): AccountRecord {
  return withDirLockSync(getAgySlotLock(), () => {
    const slot = readSlot();
    if (slotToken(slot) !== expected) throw new Error('agy credentials changed during import. Retry import.');
    return registerSlot(name, slot, label);
  }, 0, 15_000);
}

export async function switchAgyAccount(
  targetName: string,
  options: {
    force?: boolean;
    onSwitched?: (account: AccountRecord) => void;
    getRunningPids?: () => number[];
    killPids?: (pids: number[]) => Promise<void>;
    slot?: { read: () => AgySlot; write: (slot: AgySlot) => void };
  } = {},
): Promise<{ switched: boolean }> {
  const getPids = options.getRunningPids ?? getRunningAgyPids;
  const slot = options.slot ?? { read: readSlot, write: writeSlot };
  // Validate before prompting. Re-read everything under the host-wide lock
  // after the prompt so a concurrent login cannot be silently overwritten.
  const attempt = () => withDirLock(getAgySlotLock(), () => {
    const target = getAccount(targetName, 'agy');
    if (!target) throw new Error(`Agy account "${targetName}" not found`);
    const before = slot.read();
    const live = slotToken(before);
    if (getActiveAccountName('agy') === targetName && ownsSlot(target, live)) {
      options.onSwitched?.(target);
      return { switched: false };
    }
    const after = readSnapshot(agyDir(target));
    const raw = slotToken(after);
    if (!raw || !ownsSlot(target, raw)) throw new Error(`Missing or mismatched agy snapshot for "${targetName}"`);
    if (getPids().length) return null;
    backupActive(before);
    switchSlot(before, after, () => setActiveAccount('agy', targetName), slot.write);
    options.onSwitched?.(target);
    return { switched: true };
  });
  const result = await attempt();
  if (result) return result;
  await handleRunningAgyBeforeMutate('switch agy account', options);
  const retried = await attempt();
  if (!retried) throw new Error('agy is still running');
  return retried;
}

export const agyProvider: ProviderAdapter = {
  id: 'agy',
  kind: 'single_slot',
  binary: 'agy',

  async login(accountName: string, options: LoginOptions = {}): Promise<AccountRecord> {
    validateRegistration('agy', accountName, 'single_slot');
    return withDirLock(registrationLock(accountName), async () => {
      if (!options.fromLive) await handleRunningAgyBeforeMutate('run agy login');
      return withDirLock(getAgySlotLock(), async () => {
        validateRegistration('agy', accountName, 'single_slot');
        const before = readSlot();
        if (options.fromLive) return registerSlot(accountName, before, options.label);
        if (getRunningAgyPids().length) throw new Error('agy is still running');
        backupActive(before);
        try {
          // agy has no login subcommand. Start the unauthenticated TUI.
          if (before.file !== null || before.keychain !== null) writeSlot({ file: null, keychain: null });
          console.log('Sign in inside agy, then exit.');
          await runLogin('agy', [], loginEnv());
          return registerSlot(accountName, readSlot(), options.label);
        } catch (err) {
          writeSlot(before);
          throw err;
        }
      });
    });
  },

  hasCredential(account: AccountRecord): boolean {
    const profileDir = account.profileDir ?? getProfileDir('agy', account.name);
    return Boolean(parseAgyToken(readAgySnapshot(profileDir))?.accessToken);
  },

  async fetchUsage(account: AccountRecord, signal?: AbortSignal): Promise<UsageResult> {
    const raw = accountToken(account);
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
    if (getActiveAccountName('agy') === account.name && getRunningAgyPids().length > 0) {
      return { ok: false, skippedBusy: true, error: 'Active agy process is running; refresh skipped' };
    }

    // Fast path before acquiring locks on proactive checks when the token is still fresh
    if (!options.force) {
      const quickRaw = accountToken(account);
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
    const slotLock = getAgySlotLock();

    try {
      return await withDirLock(
        consumeLock,
        async () => {
          let raw: string | null = null;
          let busy = false;
          let adopted = false;

          await withDirLock(slotLock, () => {
            const isActive = getActiveAccountName('agy') === account.name;
            if (isActive && getRunningAgyPids().length > 0) {
              busy = true;
              return;
            }
            raw = accountToken(account);
            const refreshToken = parseAgyToken(raw)?.refreshToken;
            if (!refreshToken) return;
            const saved = findStashedSuccessor(account.name, 'agy', `rt:${sha256Hex(refreshToken)}`);
            if (saved) {
              persistRefresh(account, refreshToken, saved.credentials);
              retireStashedSuccessor(saved.id);
              adopted = true;
            }
          }, { signal: options.signal });

          if (adopted) return { ok: true, refreshed: true };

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

            const consumed = parsed.refreshToken;
            try {
              await withDirLock(slotLock, () => persistRefresh(account, consumed, updated));
            } catch (err) {
              stashSuccessor(account.name, 'agy', `rt:${sha256Hex(consumed)}`, updated, 'persist-failed');
              throw err;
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
