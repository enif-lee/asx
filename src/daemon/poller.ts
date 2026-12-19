import path from 'node:path';
import { withDirLock } from '../store/lock.js';
import { getLocksDir } from '../store/paths.js';
import { getAdapterForAccount } from '../providers/index.js';
import { getAccount, listAccounts, normalizeProvider, registrationInProgress, type AccountRecord } from '../store/accounts.js';
import { loadSettings } from '../store/settings.js';
import type { RefreshResult, UsageResult } from '../providers/types.js';
import type { StatsDb } from '../store/sqlite.js';

const RELOGIN_BACKOFF_SEC = 6 * 3600;

export interface PollOutcome {
  accountName: string;
  ok: boolean;
  refreshed?: boolean;
  error?: string;
}

export interface UsageScope {
  provider?: string;
  account?: string;
  providers?: string[];
  accounts?: string[];
}

export function scopeLists(scope: UsageScope): { providers: string[]; accounts: string[] } {
  const providers = [
    ...new Set(
      [...(scope.providers ?? []), ...(scope.provider ? [scope.provider] : [])]
        .map((p) => p.trim())
        .filter(Boolean)
        .map(normalizeProvider),
    ),
  ];
  const accounts = [
    ...new Set(
      [...(scope.accounts ?? []), ...(scope.account ? [scope.account] : [])]
        .map((a) => a.trim())
        .filter(Boolean),
    ),
  ];
  return { providers, accounts };
}

export function scopedAccounts(scope: UsageScope) {
  const { providers, accounts } = scopeLists(scope);
  const providerSet = providers.length ? new Set(providers) : null;
  const accountSet = accounts.length ? new Set(accounts) : null;
  return listAccounts().filter(
    (a) => !a.disabled && (!providerSet || providerSet.has(normalizeProvider(a.provider))) && (!accountSet || accountSet.has(a.name)),
  );
}

export function nextRefreshAt(db: StatsDb, scope: UsageScope = {}, now = Date.now()): number | null {
  const dates = scopedAccounts(scope).map((a) => {
    const state = db.getPollState(a.name);
    return state ? Math.max(state.nextPollAt, state.backoffUntil) : now;
  });
  return dates.length ? Math.min(...dates) : null;
}

export class UsagePoller {
  private timer?: ReturnType<typeof setTimeout>;
  private pending = new Map<string, Promise<PollOutcome | null>>();
  private onQuotasUpdated?: (accountName: string) => void;

  constructor(private readonly db: StatsDb) {}

  setOnQuotasUpdated(cb: ((accountName: string) => void) | undefined): void {
    this.onQuotasUpdated = cb;
  }

  isPending(accountName: string): boolean {
    return this.pending.has(accountName);
  }

  start(): void {
    if (!this.timer) this.schedule(1500);
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.pollAll().catch((err) => console.error('Usage poll failed', err));
    }, delay);
    this.timer.unref?.();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  async pollAll(force = false, scope: UsageScope = {}, signal?: AbortSignal): Promise<PollOutcome[]> {
    try {
      const results = await Promise.all(scopedAccounts(scope).map((a) => this.pollAccount(a, force, signal)));
      return results.filter((r): r is PollOutcome => r != null);
    } finally {
      if (this.timer) {
        const next = nextRefreshAt(this.db);
        // Cap timer sleep at 60s so CLI logins/imports in a separate process wake polling promptly
        this.schedule(next == null ? 30000 : Math.min(60000, Math.max(1500, next - Date.now())));
      }
    }
  }

  private pollAccount(account: AccountRecord, force: boolean, signal?: AbortSignal): Promise<PollOutcome | null> {
    if (registrationInProgress(account.name)) return Promise.resolve(null);
    const current = this.pending.get(account.name);
    if (current) return current;
    const before = this.db.getPollState(account.name);
    if (!force && before && Math.max(before.nextPollAt, before.backoffUntil) > Date.now()) {
      return Promise.resolve(null);
    }
    const lock = path.join(getLocksDir(), 'usage-' + encodeURIComponent(account.name) + '.lock');
    const task = withDirLock(lock, async () => {
      // Another standalone CLI may have refreshed this account while we waited.
      const state = this.db.getPollState(account.name);
      if (signal?.aborted || state?.nextPollAt !== before?.nextPollAt ||
          getAccount(account.name)?.credentialId !== account.credentialId) return null;
      const { result, refreshed, deferred, needsRelogin } = await this.fetchAccount(account, signal);
      if (signal?.aborted) return null;
      // Serialize the identity check and writes against rename/delete transactions.
      const outcome = this.db.db.transaction(() => {
        const current = getAccount(account.name, account.provider);
        if (!current || current.disabled || current.addedAt !== account.addedAt || current.credentialId !== account.credentialId) return null;
        if (!result.ok) {
          const error = result.error ?? 'Unknown usage error';
          this.recordFailure(
            account.name,
            error,
            (state?.consecutiveFailures ?? 0) + (deferred ? 0 : 1),
            needsRelogin,
          );
          return { accountName: account.name, ok: false, error };
        }
        const fetchedAt = Date.now();
        this.db.replaceQuotas(account.name, account.provider, result.windows.map((w) => ({ ...w, fetchedAt })));
        this.db.upsertPollState({
          accountName: account.name,
          nextPollAt: fetchedAt + loadSettings().pollIntervalSec * 1000,
          backoffUntil: 0,
          lastError: null,
          consecutiveFailures: 0,
          resets: result.resets,
        });
        return { accountName: account.name, ok: true, refreshed };
      }).immediate();
      if (outcome?.ok) {
        try {
          this.onQuotasUpdated?.(account.name);
        } catch {
          // ignore downstream listener errors
        }
      }
      return outcome;
    }, { timeoutMs: 60000, signal }).catch((error) => {
      if (signal?.aborted) return null;
      throw error;
    }).finally(() => this.pending.delete(account.name));
    this.pending.set(account.name, task);
    return task;
  }

  private async fetchAccount(account: AccountRecord, signal?: AbortSignal): Promise<{
    result: UsageResult; refreshed?: boolean; deferred?: boolean; needsRelogin?: boolean;
  }> {
    const failure = (error: string, opts: { deferred?: boolean; needsRelogin?: boolean } = {}) => ({
      result: { ok: false, windows: [], error },
      ...opts,
    });
    try {
      const adapter = getAdapterForAccount(account);
      if (!adapter.hasCredential(account)) return failure('No credential stored', { deferred: true });

      // Proactive refresh for idle (non-run) accounts whose access token is expiring/expired.
      let refreshed = false;
      let preReloginError: string | null = null;
      let preTransientError: string | null = null;
      if (!signal?.aborted) {
        const pre = await adapter.refreshIfIdle(account, { force: false, signal }).catch((err): RefreshResult => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (pre.ok && pre.refreshed) refreshed = true;
        else if (pre.needsRelogin) preReloginError = pre.error ?? 'invalid_grant';
        else if (!pre.ok && !pre.skippedBusy) preTransientError = pre.error ?? 'Refresh failed';
      }
      if (signal?.aborted) return failure('Aborted', { deferred: true });

      const result = await adapter.fetchUsage(account, signal);
      if (result.ok) return { result, refreshed };

      if (!signal?.aborted && result.unauthorized) {
        if (preReloginError) {
          return failure('Re-login required: ' + preReloginError, { needsRelogin: true });
        }
        if (preTransientError) {
          // Do not double-POST to a failing/rate-limited refresh endpoint within the same poll cycle
          return failure(preTransientError);
        }
        if (!refreshed) {
          // A different CLI may have completed login while the usage request was in flight.
          if (getAccount(account.name)?.credentialId !== account.credentialId ||
              registrationInProgress(account.name)) return failure('Login changed', { deferred: true });
          const ref = await adapter.refreshIfIdle(account, { force: true, signal }).catch((err): RefreshResult => ({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }));
          if (!signal?.aborted && ref.ok && ref.refreshed) {
            return { result: await adapter.fetchUsage(account, signal), refreshed: true };
          }
          if (ref.skippedBusy) {
            return failure('Token expired (session active; refresh deferred)', { deferred: true });
          }
          if (ref.needsRelogin) {
            return failure('Re-login required: ' + (ref.error ?? 'invalid_grant'), { needsRelogin: true });
          }
          if (!ref.ok && ref.error) {
            return failure(ref.error);
          }
        }
      }
      return { result, refreshed };
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
  }

  private recordFailure(accountName: string, error: string, failures: number, needsRelogin = false): void {
    const now = Date.now();
    const backoffSec = needsRelogin
      ? RELOGIN_BACKOFF_SEC
      : Math.min(900, 30 * Math.pow(2, Math.min(failures, 5)));
    this.db.upsertPollState({
      accountName,
      nextPollAt: now + backoffSec * 1000,
      backoffUntil: now + backoffSec * 1000,
      lastError: error,
      consecutiveFailures: failures,
    });
  }
}
