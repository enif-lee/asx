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
import { ensureDirFor, getAsxConfigDir, getDevinCredentialsPath } from '../utils/platform.js';
import { elapsedFromEndAndWindow, formatReset, renderUsageBar } from '../utils/bar.js';
import type { ProviderAdapter } from './base.js';
import { stripEffortRouting } from '../proxy/model-id.js';


const P = 'devin';

export const DEVIN_STATUS_PATH = '/exa.seat_management_pb.SeatManagementService/GetUserStatus';
export const DEVIN_MODELS_PATH = '/exa.api_server_pb.ApiServerService/GetCliModelConfigs';
export const DEVIN_CHAT_PATH = '/exa.api_server_pb.ApiServerService/GetChatMessage';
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

export interface DevinClientModel {
  id: string;
  label?: string;
}

export function devinMetadata(apiKey: string) {
  return {
    apiKey,
    ideName: 'devin',
    ideVersion: '0.0.0',
    extensionName: 'devin',
    extensionVersion: '0.0.0',
    locale: 'en',
  };
}

export async function fetchDevinLegacyModelConfigs(
  apiKey: string,
  serverUrl = DEVIN_DEFAULT_SERVER,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; models: DevinClientModel[] }> {
  const res = await fetchImpl(`${serverUrl.replace(/\/+$/, '')}${DEVIN_MODELS_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'User-Agent': 'asx-devin/0.3.0',
    },
    body: JSON.stringify({ metadata: devinMetadata(apiKey) }),
  });
  if (!res.ok) return { status: res.status, models: [] };
  const body: any = await res.json().catch(() => null);
  const list = Array.isArray(body?.clientModelConfigs) ? body.clientModelConfigs : [];
  const models: DevinClientModel[] = [];
  for (const item of list) {
    const id = item?.modelOrAlias?.model || item?.modelUid || item?.modelUid || item?.model;
    if (typeof id !== 'string' || !id) continue;
    if (id.startsWith('MODEL_')) continue;
    models.push({ id, label: typeof item?.label === 'string' && item.label ? item.label : undefined });
  }
  return { status: res.status, models };
}

/** Fetch the rich model catalog Devin CLI shows.
 *
 * `GetCliModelConfigs` only returns one legacy account model, while the CLI's
 * full 48-family list comes from the cached team settings fetched during login.
 * Parse that cache's base64 protobuf payload: field 7 is the repeated allowed
 * model id list. Internal router paths and MODEL_* enum ids are filtered.
 */
export function uniqueDevinBaseModels(models: DevinClientModel[]): DevinClientModel[] {
  const byBase = new Map<string, DevinClientModel>();
  for (const m of models) {
    const id = stripEffortRouting(m.id);
    if (id.includes('sidekick-') || id.startsWith('fusion-') || id.startsWith('subagent-') || id.startsWith('memory-')) continue;
    if (!byBase.has(id)) byBase.set(id, { id, label: m.label && m.label !== m.id && m.label !== id ? m.label : undefined });
  }
  return [...byBase.values()];
}

export function readDevinTeamSettings(): any | null {
  // Gateway/root reads vault account caches by account name; native Devin use
  // falls through to its own XDG/home cache. Prefer the newest cache present.
  const roots: string[] = [];
  const home = os.homedir();
  if (process.env.XDG_CACHE_HOME) roots.push(path.join(process.env.XDG_CACHE_HOME, 'devin', 'cli'));
  roots.push(path.join(home, '.cache', 'devin', 'cli'));
  if (process.env.ASX_CONFIG_DIR) roots.push(path.join(process.env.ASX_CONFIG_DIR, 'devin-model-caches'));
  else roots.push(path.join(home, 'Library', 'Application Support', 'asx', 'devin-model-caches'));

  let newest: { file: string; mtime: number } | null = null;
  for (const root of roots) {
    try {
      for (const file of fs.readdirSync(root)) {
        if (!file.startsWith('team_settings.') || !file.endsWith('.bin')) continue;
        const full = path.join(root, file);
        const mtime = fs.statSync(full).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { file: full, mtime };
      }
    } catch {}
  }
  if (!newest) return null;
  try { return JSON.parse(fs.readFileSync(newest.file, 'utf8')); } catch { return null; }
}

/** Decode protobuf wire just enough to collect repeated length-delimited field 7. */
function decodeProtobufStrings(payload: Uint8Array, wantedField: number): string[] {
  const out: string[] = [];
  let i = 0;
  const varint = (): number | null => {
    let value = 0, shift = 0;
    while (i < payload.length) {
      const byte = payload[i++];
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
      if (shift > 63) return null;
    }
    return null;
  };
  while (i < payload.length) {
    const key = varint();
    if (key == null) break;
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      if (varint() == null) break;
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else if (wire === 2) {
      const len = varint();
      if (len == null || len > payload.length - i) break;
      const start = i;
      i += len;
      if (field === wantedField) out.push(new TextDecoder().decode(payload.slice(start, i)));
    } else break;
  }
  return out;
}

export async function fetchDevinModels(
  apiKey: string,
  serverUrl = DEVIN_DEFAULT_SERVER,
  fetchImpl: typeof fetch = fetch,
  readTeamSettings: () => any | null = readDevinTeamSettings,
): Promise<DevinClientModel[]> {
  const configured = await fetchDevinLegacyModelConfigs(apiKey, serverUrl, fetchImpl)
    .then((r) => r.models)
    .catch(() => []);
  const cached = devinModelsFromTeamSettings(readTeamSettings());
  const merged = [...cached, ...configured];
  return uniqueDevinBaseModels(merged);
}

export function devinModelsFromTeamSettings(doc: any | null | undefined): DevinClientModel[] {
  if (!doc || typeof doc.payload !== 'string') return [];
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Buffer.from(doc.payload, 'base64'));
  } catch {
    return [];
  }
  const ids = decodeProtobufStrings(bytes, 7)
    .filter((id) => /^[a-z0-9][a-z0-9._-]*$/i.test(id))
    .filter((id) => !id.startsWith('MODEL_'))
    .filter((id) => !id.startsWith('accounts/'))
    .filter((id) => !id.startsWith('subagent-'))
    .filter((id) => !id.startsWith('memory-'));
  return uniqueDevinBaseModels([...new Set(ids)].map((id) => ({ id })));
}

export type DevinVaultExec = (
  command: string[],
  opts?: { user?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Copy a vault user's Devin team-settings cache into shared ASX config.
 *
 * The gateway runs as root and its home differs from each vault Linux user, so
 * without this snapshot it cannot see the rich per-account model catalog.
 * The file lives inside the container: read it via exec stdout (never a host
 * path) and store it as `team_settings.<user>.bin` so readDevinTeamSettings
 * will pick it up.
 */
export async function snapshotDevinModelCache(
  vaultUser: string,
  exec?: DevinVaultExec,
): Promise<void> {
  const run = exec ?? (await import('../docker/container.js')).execInVault;
  const source = `/home/${vaultUser}/.cache/devin/cli`;
  const found = await run(
    ['bash', '-c', `find ${JSON.stringify(source)} -maxdepth 1 -name 'team_settings.*.bin' -print 2>/dev/null | head -1`],
    { user: vaultUser },
  );
  const file = (found.stdout || '').trim();
  if (!file) return;
  const cat = await run(['cat', file], { user: vaultUser });
  if (cat.code !== 0) return;
  const raw = cat.stdout || '';
  if (!raw.trim()) return;
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { return; }
  if (!devinModelsFromTeamSettings(parsed).length) return;
  const destRoot = process.env.ASX_CONFIG_DIR
    ? path.join(process.env.ASX_CONFIG_DIR, 'devin-model-caches')
    : path.join(getAsxConfigDir(), 'devin-model-caches');
  fs.mkdirSync(destRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(destRoot, `team_settings.${vaultUser}.bin`), raw, { mode: 0o600 });
}

/** Render a snapshot in asx's `used X%` bar style (daily, then weekly). */
export function formatDevinUsageSummary(snap: DevinQuotaSnapshot, nowMs = Date.now()): string {
  const tier = snap.teamsTier ? ` tier=${snap.teamsTier}` : '';
  const lines: string[] = [`plan=${snap.planName || 'unknown'}${tier}`];
  const row = (label: string, w: DevinQuotaWindow | null, windowSecs: number) => {
    if (!w) return;
    const elapsed = w.resetAtMs != null ? elapsedFromEndAndWindow(nowMs, w.resetAtMs, windowSecs) : null;
    const r = w.resetAtMs != null ? formatReset(w.resetAtMs, nowMs) : '';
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
      throw new Error('No active Devin credential found. Run `devin auth login` first, then `asx login devin <name>`.');
    }
    await storeDevinAccount(name, raw, label);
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
      return `Devin session rejected (HTTP ${status}) — run \`devin auth login\` then \`asx login devin\``;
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
          return { ok: false, message: 'devin session disconnected — run `devin auth login` then `asx login devin`', needsRelogin: true };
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
