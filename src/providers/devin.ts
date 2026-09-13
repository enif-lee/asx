// Devin CLI provider (https://devin.ai).
//
// The Devin CLI (v3000+) runs on Codeium/Windsurf infrastructure ("chisel"):
// auth is a `windsurf_api_key` session token in
// $XDG_DATA_HOME/devin/credentials.toml (default
// ~/.local/share/devin/credentials.toml), and quota comes from the Connect-RPC
// SeatManagementService/GetUserStatus method on server.codeium.com with a
// metadata wrapper (apiKey + ide/extension identity). Reverse-engineered from
// the installed binary plus community Windsurf API docs; verified live.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { addAccount, setActive } from '../storage/account-store.js';
import { getSecret, setSecret } from '../storage/secure-store.js';
import { ensureDirFor, getDevinCredentialsPath } from '../utils/platform.js';
import { elapsedFromEndAndWindow, formatReset, renderUsageBar } from '../utils/bar.js';
import type { ProviderAdapter } from './base.js';

const P = 'devin';

export const DEVIN_STATUS_PATH = '/exa.seat_management_pb.SeatManagementService/GetUserStatus';
export const DEVIN_DEFAULT_SERVER = 'https://server.codeium.com';

const DAY_SECS = 86400;
const WEEK_SECS = 7 * 86400;

/** Flat `key = "value"` subset of TOML (credentials.toml has no tables). */
export function parseDevinCredentialsToml(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (raw || '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('[')) continue;
    const m = t.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

/** Pull the session key out of a stored secret (whole file, or a bare key). */
export function devinApiKeyFromCred(cred?: string | null): string {
  const raw = (cred || '').trim();
  if (!raw) return '';
  if (!raw.includes('=') && !raw.includes('\n')) return raw;
  return (parseDevinCredentialsToml(raw).windsurf_api_key || '').trim();
}

/** API server pinned by the credential file (enterprise may differ). */
export function devinServerUrlFromCred(cred?: string | null): string {
  const raw = (cred || '').trim();
  const url = raw.includes('=') ? (parseDevinCredentialsToml(raw).api_server_url || '').trim() : '';
  return (url || DEVIN_DEFAULT_SERVER).replace(/\/+$/, '');
}

function readNativeCredentialsFile(filePath = getDevinCredentialsPath()): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

export interface DevinQuotaWindow {
  usedPct: number;
  resetAtMs: number | null;
}

export interface DevinQuotaSnapshot {
  planName?: string;
  teamsTier?: string;
  email?: string;
  name?: string;
  daily: DevinQuotaWindow | null;
  weekly: DevinQuotaWindow | null;
  promptCredits: number | null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function shortTier(tier?: string): string | undefined {
  if (!tier) return undefined;
  return tier.replace(/^TEAMS_TIER_/, '') || undefined;
}

/** Pure mapper for a GetUserStatus response body. Percents are REMAINING. */
export function parseDevinUserStatus(body: any): DevinQuotaSnapshot {
  const us = body?.userStatus || {};
  const ps = us?.planStatus || {};
  const pi = ps?.planInfo || {};
  const win = (remaining: unknown, resetAt: unknown): DevinQuotaWindow | null => {
    const rem = num(remaining);
    if (rem == null) return null;
    const resetSecs = num(resetAt);
    return {
      usedPct: Math.max(0, Math.min(100, 100 - rem)),
      resetAtMs: resetSecs != null && resetSecs > 0 ? resetSecs * 1000 : null,
    };
  };
  const credits = num(ps?.availablePromptCredits);
  return {
    planName: typeof pi?.planName === 'string' && pi.planName ? pi.planName : undefined,
    teamsTier: shortTier(typeof pi?.teamsTier === 'string' ? pi.teamsTier : undefined),
    email: typeof us?.email === 'string' && us.email ? us.email : undefined,
    name: typeof us?.name === 'string' && us.name ? us.name : undefined,
    daily: win(ps?.dailyQuotaRemainingPercent, ps?.dailyQuotaResetAtUnix),
    weekly: win(ps?.weeklyQuotaRemainingPercent, ps?.weeklyQuotaResetAtUnix),
    promptCredits: credits != null && credits >= 0 ? credits : null,
  };
}

export async function fetchDevinUserStatus(
  apiKey: string,
  serverUrl = DEVIN_DEFAULT_SERVER,
): Promise<{ status: number; body: any | null }> {
  const res = await fetch(`${serverUrl.replace(/\/+$/, '')}${DEVIN_STATUS_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'User-Agent': 'asx-devin/0.3.0',
    },
    body: JSON.stringify({
      metadata: {
        apiKey,
        ideName: 'devin',
        ideVersion: '0.0.0',
        extensionName: 'devin',
        extensionVersion: '0.0.0',
        locale: 'en',
      },
    }),
  });
  if (!res.ok) return { status: res.status, body: null };
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Render a snapshot in asx's `used X%` bar style (daily, then weekly). */
export function formatDevinUsageSummary(snap: DevinQuotaSnapshot, nowMs = Date.now()): string {
  const tier = snap.teamsTier ? ` tier=${snap.teamsTier}` : '';
  const lines: string[] = [`plan=${snap.planName || 'unknown'}${tier}`];
  const row = (label: string, w: DevinQuotaWindow | null, windowSecs: number) => {
    if (!w) return;
    const elapsed = w.resetAtMs != null ? elapsedFromEndAndWindow(nowMs, w.resetAtMs, windowSecs) : null;
    const r = w.resetAtMs != null ? formatReset(w.resetAtMs) : '';
    lines.push(`${label}: ${renderUsageBar(w.usedPct, elapsed)} used ${w.usedPct.toFixed(1)}%${r ? ` - ${r}` : ''}`);
  };
  row('daily', snap.daily, DAY_SECS);
  row('weekly', snap.weekly, WEEK_SECS);
  if (snap.promptCredits != null) {
    lines.push(`prompt credits: ${snap.promptCredits}`);
  }
  return lines.join('\n');
}

async function loadDevinSnapshot(accountName?: string): Promise<DevinQuotaSnapshot | null> {
  const cred = accountName
    ? await getSecret(P, accountName).catch(() => null)
    : readNativeCredentialsFile();
  const key = devinApiKeyFromCred(cred);
  if (!key) return null;
  try {
    const { body } = await fetchDevinUserStatus(key, devinServerUrlFromCred(cred));
    if (!body) return null;
    return parseDevinUserStatus(body);
  } catch {
    return null;
  }
}

async function storeDevinAccount(name: string, fileRaw: string, label?: string): Promise<void> {
  await setSecret(P, name, fileRaw);
  let email: string | undefined;
  try {
    const key = devinApiKeyFromCred(fileRaw);
    if (key) {
      const { body } = await fetchDevinUserStatus(key, devinServerUrlFromCred(fileRaw));
      email = body ? parseDevinUserStatus(body).email : undefined;
    }
  } catch {}
  addAccount({ provider: P, name, label: label || name, email });
  setActive(P, name);
}

export const devinAdapter: ProviderAdapter = {
  name: P,

  async loadCurrent(name: string, label?: string) {
    const raw = readNativeCredentialsFile();
    if (!raw || !devinApiKeyFromCred(raw)) {
      throw new Error('No active Devin credential found. Run `devin auth login` first, then `asx load devin <name>`.');
    }
    await storeDevinAccount(name, raw, label);
  },

  async switchTo(name: string) {
    const s = await getSecret(P, name);
    if (!s || !devinApiKeyFromCred(s)) throw new Error('No account stored for devin');
    const p = getDevinCredentialsPath();
    ensureDirFor(p);
    fs.writeFileSync(p, s.endsWith('\n') ? s : s + '\n', { mode: 0o600 });
    try { fs.chmodSync(p, 0o600); } catch {}
    setActive(P, name);
  },

  async getCurrentEmail() {
    try {
      const raw = readNativeCredentialsFile();
      const key = devinApiKeyFromCred(raw);
      if (!key) return undefined;
      const { body } = await fetchDevinUserStatus(key, devinServerUrlFromCred(raw));
      return body ? parseDevinUserStatus(body).email : undefined;
    } catch {
      return undefined;
    }
  },

  async getUsage(accountName?: string) {
    const cred = accountName
      ? await getSecret(P, accountName).catch(() => null)
      : readNativeCredentialsFile();
    const key = devinApiKeyFromCred(cred);
    if (!key) {
      return accountName
        ? 'No stored credential for this account.'
        : 'No active Devin credential. Run `devin auth login` (or `asx login devin`).';
    }
    let status = 0;
    let body: any = null;
    try {
      const res = await fetchDevinUserStatus(key, devinServerUrlFromCred(cred));
      status = res.status;
      body = res.body;
    } catch (e: any) {
      return `Devin usage fetch error: ${e?.message || e}`;
    }
    if (status === 401 || status === 403) {
      return `Devin session rejected (HTTP ${status}) — run \`devin auth login\` then \`asx load devin\``;
    }
    if (!body) {
      return `Devin usage fetch failed: ${status || 'network error'}`;
    }
    const snap = parseDevinUserStatus(body);
    if (!snap.daily && !snap.weekly) {
      return `plan=${snap.planName || 'unknown'} (no quota data returned)`;
    }
    return formatDevinUsageSummary(snap);
  },

  async getQuotas(accountName: string) {
    const snap = await loadDevinSnapshot(accountName);
    if (!snap) return [];
    const out: Array<{ label?: string; used: number; limit: number; resetsAt?: string; windowStart?: string }> = [];
    const push = (label: string, w: DevinQuotaWindow | null, windowSecs: number) => {
      if (!w) return;
      out.push({
        label,
        used: w.usedPct,
        limit: 100,
        resetsAt: w.resetAtMs ? new Date(w.resetAtMs).toISOString() : undefined,
        windowStart: w.resetAtMs ? new Date(w.resetAtMs - windowSecs * 1000).toISOString() : undefined,
      });
    };
    push('daily', snap.daily, DAY_SECS);
    push('weekly', snap.weekly, WEEK_SECS);
    return out;
  },

  async getCurrentCredential() {
    return readNativeCredentialsFile();
  },

  async clearCurrent() {
    try {
      fs.rmSync(getDevinCredentialsPath(), { force: true });
    } catch {}
  },

  getLoginCommand() {
    return ['devin', 'auth', 'login'];
  },

  async isExpired(accountName?: string) {
    // Opaque session keys carry no readable expiry — probe liveness instead.
    // Only 401/403 means expired; network/other errors must not trigger refresh.
    const cred = await getSecret(P, accountName || '').catch(() => null);
    const key = devinApiKeyFromCred(cred);
    if (!key) return false;
    try {
      const { status } = await fetchDevinUserStatus(key, devinServerUrlFromCred(cred));
      return status === 401 || status === 403;
    } catch {
      return false;
    }
  },

  async refresh(accountName?: string) {
    const name = accountName || '';
    const rawCred = (await getSecret(P, name).catch(() => null)) || '';
    const key = devinApiKeyFromCred(rawCred);
    if (!key) return { ok: false, message: 'no stored credential' };
    const serverUrl = devinServerUrlFromCred(rawCred);
    // Stage the stored credential into an isolated XDG home so the CLI trigger
    // validates THIS account (never the host-live session).
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-devin-refresh-'));
    try {
      const stagedDir = path.join(tmpHome, 'devin');
      fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
      const stagedFile = path.join(stagedDir, 'credentials.toml');
      fs.writeFileSync(stagedFile, rawCred.endsWith('\n') ? rawCred : rawCred + '\n', { mode: 0o600 });
      // CLI-native trigger: `devin auth status` validates (and would surface)
      // the staged session. Exit code is advisory — the direct probe below decides.
      try {
        execFileSync('devin', ['auth', 'status'], {
          env: { ...process.env, XDG_DATA_HOME: tmpHome, XDG_CONFIG_HOME: tmpHome },
          stdio: 'ignore',
          timeout: 20000,
        });
      } catch {}
      // Adopt a rotated key if the CLI wrote one back.
      let effectiveKey = key;
      try {
        const rotated = devinApiKeyFromCred(fs.readFileSync(stagedFile, 'utf8'));
        if (rotated && rotated !== key) {
          await setSecret(P, name, fs.readFileSync(stagedFile, 'utf8'));
          effectiveKey = rotated;
        }
      } catch {}
      // Ground truth: direct status probe.
      try {
        const { status } = await fetchDevinUserStatus(effectiveKey, serverUrl);
        if (status >= 200 && status < 300) {
          return {
            ok: true,
            message: effectiveKey !== key ? 'adopted rotated devin session' : 'devin session alive (no rotation needed)',
          };
        }
        if (status === 401 || status === 403) {
          return { ok: false, message: 'devin session disconnected — run `devin auth login` then `asx load devin`', needsRelogin: true };
        }
        return { ok: false, message: `devin session check failed (HTTP ${status})` };
      } catch (e: any) {
        return { ok: false, message: `devin session check error: ${e?.message || e}` };
      }
    } finally {
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    }
  },
};
