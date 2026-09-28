import readline from 'node:readline';
import type { ProviderAdapter } from './base.js';
import { writeVaultCredential, writeVaultHomeFile } from '../docker/credentials.js';
import { addAccount, setActive } from '../storage/account-store.js';
import { readVaultAccountCredential } from './vault-credential.js';
import { QuotaFetchError } from '../gateway/quota-cache.js';
import { renderUsageBar, formatReset } from '../utils/bar.js';
import {
  agyOAuthFromCred,
  resolveAgyProject,
  retrieveAgyUserQuota,
  retrieveAgyUserQuotaSummary,
} from '../proxy/agy-codeassist.js';
import type { AgyQuotaBucket, AgyQuotaSummaryResponse } from '../proxy/agy-codeassist.js';

const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

// Antigravity's public OAuth client (embedded in the agy binary) — used only
// for the refresh_token grant, mirroring Claude Code's public client id.
const AGY_OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const AGY_OAUTH_CLIENT_SECRET = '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';
const AGY_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
// File-token-storage location inside the vault home — NOT the canonical
// oauth_creds.json (that path holds API-key credentials only).
const AGY_OAUTH_TOKEN_REL_PATH = '.gemini/antigravity-cli/antigravity-oauth-token';

async function verifyApiKey(key: string): Promise<boolean> {
  try {
    const res = await fetch(`${GEMINI_MODELS_URL}?key=${encodeURIComponent(key)}`);
    return res.ok;
  } catch {
    return false;
  }
}

async function promptInput(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

interface AgyQuotaRow {
  label: string;
  used: number;
  limit: number;
  resetsAt?: string;
}

/**
 * retrieveUserQuota buckets → pooled quota rows.
 *
 * The API returns one bucket per selectable model, but the buckets are views
 * over two shared pools (same shape OpenUsage reports): every `gemini-*`
 * model drains the Gemini pool and every non-Gemini model (claude-*, gpt-oss,
 * …) drains the second pool. Per-model rows would be 23 copies of two meters,
 * so buckets collapse into `gemini` and `claude` (non-Gemini) rows.
 * `used` is the consumed fraction (1 - remainingFraction) in percent — the
 * pool row takes the worst member and the earliest reset, and a distinct
 * `tokenType` splits a pool row further (e.g. a future weekly window).
 */

export function agyQuotaSummaryRows(summary: AgyQuotaSummaryResponse | null | undefined): AgyQuotaRow[] {
  if (!summary) return [];
  const out: AgyQuotaRow[] = [];
  const groups = summary.groups || [];
  for (const g of groups) {
    const groupName = g.displayName || "";
    const isGemini = /gemini/i.test(groupName) || !/claude|gpt/i.test(groupName);
    const pool = isGemini ? "gemini" : "claude";
    for (const b of g.buckets || []) {
      const frac = typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)
        ? b.remainingFraction
        : typeof (b as any).remaining_fraction === "number" && Number.isFinite((b as any).remaining_fraction)
          ? (b as any).remaining_fraction
          : undefined;
      if (frac == null) continue;
      const used = Math.max(0, Math.min(100, (1 - frac) * 100));
      const roundedUsed = Math.round(used * 10) / 10;
      const desc = (b.displayName || (b as any).display_name || b.window || "").toLowerCase();
      let winLabel = "5h";
      if (/week|7d/i.test(desc)) {
        winLabel = "7d";
      } else if (/five|5h|5-hour/i.test(desc)) {
        winLabel = "5h";
      } else if (b.window) {
        winLabel = b.window.toLowerCase();
      }
      const resetTime = b.resetTime || (b as any).reset_time;
      out.push({
        label: `${pool} (${winLabel})`,
        used: roundedUsed,
        limit: 100,
        ...(resetTime ? { resetsAt: resetTime } : {}),
      });
    }
  }
  const rank = (label: string) => {
    const l = label.toLowerCase();
    if (l.startsWith("gemini (5h)")) return 0;
    if (l.startsWith("gemini (7d)")) return 1;
    if (l.startsWith("gemini")) return 2;
    if (l.startsWith("claude (5h)")) return 3;
    if (l.startsWith("claude (7d)")) return 4;
    return 5;
  };
  return out.sort((a, b) => rank(a.label) - rank(b.label) || a.label.localeCompare(b.label));
}

export function agyQuotaRows(buckets: AgyQuotaBucket[] | null | undefined): AgyQuotaRow[] {
  const pools = new Map<string, { used: number; resetsAt?: string; types: Set<string> }>();
  for (const b of buckets || []) {
    const id = b?.modelId;
    if (typeof id !== 'string' || !id || /^(chat_|tab_)/.test(id)) continue;
    const frac = b.remainingFraction;
    if (typeof frac !== 'number' || !Number.isFinite(frac)) continue;
    const pool = /^gemini/i.test(id) ? 'gemini' : 'claude';
    const used = Math.max(0, Math.min(100, (1 - frac) * 100));
    const key = `${pool}${b.tokenType ? `|${b.tokenType}` : ''}`;
    const e = pools.get(key) ?? { used: 0, types: new Set<string>() };
    e.used = Math.max(e.used, Math.round(used * 10) / 10);
    if (typeof b.resetTime === 'string' && b.resetTime && (!e.resetsAt || b.resetTime < e.resetsAt)) {
      e.resetsAt = b.resetTime;
    }
    if (b.tokenType) e.types.add(b.tokenType);
    pools.set(key, e);
  }
  const typesPerPool = new Map<string, number>();
  for (const [key, e] of pools) typesPerPool.set(key.split('|')[0], (typesPerPool.get(key.split('|')[0]) ?? 0) + e.types.size);
  const out: AgyQuotaRow[] = [];
  for (const [key, e] of pools) {
    const [pool, tokenType] = key.split('|');
    const label = (typesPerPool.get(pool) ?? 0) > 1 && tokenType ? `${pool} (${tokenType})` : pool;
    out.push({ label, used: e.used, limit: 100, ...(e.resetsAt ? { resetsAt: e.resetsAt } : {}) });
  }
  // gemini leads — it is the pool most requests drain.
  const rank = (label: string) => (label.startsWith('gemini') || label.startsWith('Session') ? 0 : label.toLowerCase().startsWith('claude') ? 1 : 2);
  return out.sort((a, b) => rank(a.label) - rank(b.label) || a.label.localeCompare(b.label));
}

/** `expiry` arrives as RFC3339 (nanosecond fraction), epoch seconds, or epoch ms. */
function agyExpiryMs(v: string | undefined): number | null {
  if (!v) return null;
  const iso = Date.parse(v.replace(/(\.\d{3})\d+/, '$1'));
  if (Number.isFinite(iso)) return iso;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return n < 1e12 ? n * 1000 : n;
}

async function fetchAgyQuotaRows(accessToken: string): Promise<AgyQuotaRow[]> {
  const project = await resolveAgyProject(accessToken);
  const summary = await retrieveAgyUserQuotaSummary(accessToken, project);
  if (summary?.groups?.length) {
    const summaryRows = agyQuotaSummaryRows(summary);
    if (summaryRows.length) return summaryRows;
  }
  const buckets = await retrieveAgyUserQuota(accessToken, project);
  // The codeassist helpers swallow errors into null: neither answer means the
  // API failed (rate limit, outage), not that the account has no quota.
  if (summary == null && buckets == null) throw new QuotaFetchError('agy quota unavailable');
  return agyQuotaRows(buckets);
}

export const agyAdapter: ProviderAdapter = {
  name: 'agy',

  async login(accountName: string, label?: string, vaultUser?: string): Promise<void> {
    if (!vaultUser) throw new Error('agy login requires a vault user.');
    console.log(`Log in to Antigravity (agy - API key) for account: ${accountName}`);
    console.log('Get a free API key at: https://aistudio.google.com/app/apikey');
    const key = await promptInput('Enter your GEMINI_API_KEY: ');
    if (!key) throw new Error('API key cannot be empty');

    const ok = await verifyApiKey(key);
    if (!ok) {
      throw new Error('Failed to verify API key against Google Gemini API.');
    }

    // The key lives in the vault container only — never the host store.
    await writeVaultCredential(vaultUser, 'agy', key);
    addAccount({
      provider: 'agy',
      name: accountName,
      label: label || accountName,
      addedAt: new Date().toISOString(),
    });
    setActive('agy', accountName);
    console.log(`Saved agy/${accountName}`);
  },

  async isExpired(accountName?: string) {
    const { raw } = await readVaultAccountCredential('agy', accountName);
    const oauth = agyOAuthFromCred(raw ?? undefined);
    if (!oauth) return false; // API key — never expires
    const ms = agyExpiryMs(oauth.expiry);
    return ms != null && ms < Date.now() + 60_000;
  },

  async refresh(accountName?: string) {
    const { raw, vaultUser } = await readVaultAccountCredential('agy', accountName);
    if (!raw) return { ok: false, message: 'no stored credential' };
    const oauth = agyOAuthFromCred(raw);
    if (!oauth) return { ok: true, message: 'API key credential does not need refresh' };
    if (!oauth.refreshToken) return { ok: false, message: 'no refresh token stored', needsRelogin: true };

    let res: Response;
    try {
      res = await fetch(AGY_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: oauth.refreshToken,
          client_id: AGY_OAUTH_CLIENT_ID,
          client_secret: AGY_OAUTH_CLIENT_SECRET,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e: any) {
      return { ok: false, message: `network error: ${e?.message || e}` };
    }
    if (!res.ok) {
      const j: any = await res.json().catch(() => ({}));
      if (j?.error === 'invalid_grant') {
        return { ok: false, message: 'refresh token invalid/revoked', needsRelogin: true };
      }
      return {
        ok: false,
        message: `refresh failed (HTTP ${res.status}: ${j?.error || res.statusText})`,
        retryAfter: res.headers.get('retry-after'),
      };
    }

    const j: any = await res.json();
    // Merge the rotated token back into the file the agy CLI wrote —
    // {token: {...}, auth_method, id_token} — preserving untouched fields.
    let file: any = {};
    try { file = JSON.parse(raw); } catch {}
    if (!file.token || typeof file.token !== 'object') file.token = {};
    file.token.access_token = j.access_token;
    if (j.refresh_token) file.token.refresh_token = j.refresh_token;
    file.token.expiry = new Date(Date.now() + (j.expires_in || 0) * 1000).toISOString();

    if (!vaultUser) return { ok: false, message: 'no vault user for this account', needsRelogin: true };
    try {
      await writeVaultHomeFile(vaultUser, AGY_OAUTH_TOKEN_REL_PATH, JSON.stringify(file));
    } catch (e: any) {
      return { ok: false, message: `refreshed but could not write vault credential: ${e?.message || e}` };
    }
    return { ok: true, message: `refreshed (expires ${file.token.expiry}) [vault synced]` };
  },

  async getUsage(accountName?: string) {
    if (!accountName) return 'No credential';
    const { raw } = await readVaultAccountCredential('agy', accountName);
    if (!raw) return 'No credential';

    const oauth = agyOAuthFromCred(raw);
    if (!oauth) {
      const masked = raw.length > 8 ? `${raw.slice(0, 4)}...${raw.slice(-4)}` : 'key';
      return `API Key (${masked})`;
    }

    try {
      const rows = await fetchAgyQuotaRows(oauth.accessToken);
      if (!rows.length) return 'Antigravity OAuth\n  ⚠ Unable to fetch quota — no buckets returned.';
      const now = Date.now();
      let out = 'Antigravity OAuth';
      for (const r of rows) {
        const reset = r.resetsAt ? ` - ${formatReset(r.resetsAt, now)}` : '';
        out += `\n  ${r.label}: ${renderUsageBar(r.used)} used ${r.used.toFixed(1)}%${reset}`;
      }
      return out;
    } catch {
      return 'Antigravity OAuth\n  ⚠ Unable to fetch quota.';
    }
  },

  async getQuotas(accountName: string) {
    const { raw } = await readVaultAccountCredential('agy', accountName);
    const oauth = agyOAuthFromCred(raw ?? undefined);
    if (!oauth) return [];
    try {
      const rows = await fetchAgyQuotaRows(oauth.accessToken);
      return rows.map((r) => ({ label: r.label, used: r.used, limit: r.limit, resetsAt: r.resetsAt }));
    } catch (e: any) {
      // The credential is there, so a failed quota call is transient: keep the last quotas.
      throw new QuotaFetchError(`agy quota: ${e?.message || e}`);
    }
  },
};

// Backward-compatible alias
export const geminiAdapter = agyAdapter;
