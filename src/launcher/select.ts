import { accountHarness, loadAccountsFile, normalizeProvider, type AccountRecord } from '../store/accounts.js';
import { StatsDb, type QuotaWindowRow } from '../store/sqlite.js';
import { elapsedFromRange, formatReset, toMs } from '../ui/usage-bar.js';

/** Cached quota window fields used for launch ranking and the account picker. */
export type QuotaWindow = Pick<QuotaWindowRow, 'windowLabel' | 'usedPct' | 'resetsAt' | 'windowStart'>;

export interface LaunchCandidate {
  account: AccountRecord;
  windows: QuotaWindow[];
}

function resetPassed(w: QuotaWindow, nowMs: number): boolean {
  const end = toMs(w.resetsAt);
  return end != null && end <= nowMs;
}

/** Windows that carry a reset time; rows without one (credits, extra usage) only count when nothing else is cached. */
function rankableWindows(windows: QuotaWindow[]): QuotaWindow[] {
  const timed = windows.filter((w) => w.resetsAt);
  return timed.length ? timed : windows;
}

/**
 * remaining² / time-left (both as fractions of the window): remaining quota weighted by how far
 * ahead of pace it is. A fresh window scores 1; lots left close to reset scores higher (spend it
 * before it resets); little left scores near 0 however close the reset is.
 * Windows without a known range count as half elapsed.
 */
function windowHeadroom(w: QuotaWindow, nowMs: number): number {
  if (resetPassed(w, nowMs)) return 1;
  const remaining = Math.max(0, 100 - w.usedPct) / 100;
  const elapsed = elapsedFromRange(nowMs, w.windowStart, w.resetsAt) ?? 0.5;
  const score = Math.min(10, (remaining * remaining) / Math.max(0.02, 1 - elapsed));
  return Number.isFinite(score) ? score : 1;
}

/** Headroom of the tightest window; 1 when no quota is cached. */
export function quotaHeadroom(windows: QuotaWindow[], nowMs = Date.now()): number {
  const scores = rankableWindows(windows).map((w) => windowHeadroom(w, nowMs));
  return scores.length ? Math.min(...scores) : 1;
}

/**
 * Rank accounts for launch:
 * 1) accounts with an exhausted window (>= 98% used, not yet reset) last
 * 2) explicit priority (lower number first)
 * 3) quota headroom (remaining quota vs. time left until reset), highest first
 * 4) active account, then addition order
 */
function rankAccounts(accounts: AccountRecord[], active: Record<string, string>, db?: StatsDb, provider?: string): LaunchCandidate[] {
  let ownedDb: StatsDb | null = null;
  const stats = db ?? (ownedDb = new StatsDb());
  try {
    const nowMs = Date.now();
    const byAccount = new Map<string, QuotaWindow[]>();
    for (const q of stats.getQuotas()) {
      const list = byAccount.get(q.accountName);
      if (list) list.push(q);
      else byAccount.set(q.accountName, [q]);
    }

    const scored = accounts.map((account, index) => {
      const windows = byAccount.get(account.name) ?? [];
      return {
        candidate: { account, windows },
        exhausted: rankableWindows(windows).some((w) => w.usedPct >= 98 && !resetPassed(w, nowMs)) ? 1 : 0,
        priority: account.priority ?? 100,
        // Quantize into buckets for strict weak ordering (transitivity)
        headroom: Math.round(quotaHeadroom(windows, nowMs) * 10),
        activeRank: account.name === active[provider ?? accountHarness(account)] ? 0 : 1,
        index,
      };
    });

    scored.sort((a, b) => {
      if (a.exhausted !== b.exhausted) return a.exhausted - b.exhausted;
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.headroom !== b.headroom) return b.headroom - a.headroom;
      if (a.activeRank !== b.activeRank) return a.activeRank - b.activeRank;
      return a.index - b.index;
    });
    return scored.map((s) => s.candidate);
  } finally {
    ownedDb?.close();
  }
}

/** Launch-time account selection when no explicit account name is passed (see rankAccounts). */
export function selectBestAccount(provider: string, db?: StatsDb): AccountRecord | null {
  const norm = normalizeProvider(provider);
  const { accounts, active } = loadAccountsFile(norm);
  const candidates = accounts.filter((a) => !a.disabled);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  return rankAccounts(candidates, active, db, norm)[0]!.account;
}

/**
 * Accounts launchable with a harness, best first: its native accounts plus env_key accounts
 * targeting it. Disabled accounts are excluded.
 */
export function listLaunchCandidates(harness?: string, db?: StatsDb): LaunchCandidate[] {
  const norm = harness && normalizeProvider(harness);
  const { accounts, active } = loadAccountsFile();
  const candidates = accounts.filter((a) => !a.disabled && (!norm || accountHarness(a) === norm));
  return rankAccounts(candidates, active, db);
}

export interface PrimaryQuota {
  label: string;
  leftPct: number;
  /** Time until reset, e.g. "5d 22h"; empty when unknown. */
  reset: string;
}

/**
 * The one headline window shown in the account picker: an exhausted window if any (it is what
 * blocks the account), else "7d" when cached, else the provider's first window.
 */
export function primaryQuota(windows: QuotaWindow[], nowMs = Date.now()): PrimaryQuota | null {
  const rankable = rankableWindows(windows);
  const w =
    rankable.find((x) => x.usedPct >= 98 && !resetPassed(x, nowMs)) ??
    rankable.find((x) => x.windowLabel === '7d') ??
    rankable[0];
  if (!w) return null;
  if (resetPassed(w, nowMs)) return { label: w.windowLabel, leftPct: 100, reset: '' };
  return {
    label: w.windowLabel,
    leftPct: Math.round(Math.max(0, 100 - w.usedPct)),
    reset: formatReset(w.resetsAt, nowMs).replace(/ left$/, ''),
  };
}
