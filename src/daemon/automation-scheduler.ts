import { syncCalendarResetEvents } from '../integrations/google-calendar.js';
import { localDateKey, sendSlackDailyReport } from '../integrations/slack-report.js';
import { listAccounts } from '../store/accounts.js';
import { loadIntegrations } from '../store/integrations.js';
import { loadSettings } from '../store/settings.js';
import type { StatsDb } from '../store/sqlite.js';
import type { PollOutcome, UsagePoller } from './poller.js';

const TICK_INTERVAL_MS = 30_000;
const DEFAULT_WAKEUP_GAP_MS = 60_000;
const DEFAULT_WAKEUP_SETTLE_MS = 10_000;
const DEFAULT_SLACK_RETRY_BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000];

export interface AutomationSchedulerOptions {
  wakeupGapMs?: number;
  wakeupSettleMs?: number;
  retryBackoffMs?: readonly number[];
}

export function parseSendTimeMs(sendTime: string, now = Date.now()): number | null {
  const m = sendTime.match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  const d = new Date(now);
  d.setHours(hours, minutes, 0, 0);
  return d.getTime();
}

export class AutomationScheduler {
  private timer?: ReturnType<typeof setInterval>;
  private initTimer?: ReturnType<typeof setTimeout>;
  private wakeupTimer?: ReturnType<typeof setTimeout>;
  private calDebounce?: ReturnType<typeof setTimeout>;
  private slackInFlight = false;
  private stopped = false;
  private lastWallTickAt = 0;
  private slackErrorByKey = new Map<string, { attempts: number; lastErrorAt: number; configKey: string }>();
  private readonly wakeupGapMs: number;
  private readonly wakeupSettleMs: number;
  private readonly retryBackoffMs: readonly number[];

  constructor(
    private readonly db: StatsDb,
    private readonly poller: UsagePoller,
    options: AutomationSchedulerOptions = {},
  ) {
    this.wakeupGapMs = options.wakeupGapMs ?? DEFAULT_WAKEUP_GAP_MS;
    this.wakeupSettleMs = options.wakeupSettleMs ?? DEFAULT_WAKEUP_SETTLE_MS;
    this.retryBackoffMs = options.retryBackoffMs?.length ? options.retryBackoffMs : DEFAULT_SLACK_RETRY_BACKOFF_MS;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.lastWallTickAt = Date.now();
    this.timer = setInterval(() => {
      void this.handleScheduledTick().catch((err) => console.error('[automation-scheduler] tick error:', err));
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
    // Run an initial check shortly after startup so missed reports catch up promptly
    this.initTimer = setTimeout(() => {
      this.initTimer = undefined;
      void this.handleScheduledTick().catch((err) => console.error('[automation-scheduler] init tick error:', err));
    }, 5_000);
    this.initTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.initTimer) {
      clearTimeout(this.initTimer);
      this.initTimer = undefined;
    }
    if (this.wakeupTimer) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = undefined;
    }
    if (this.calDebounce) {
      clearTimeout(this.calDebounce);
      this.calDebounce = undefined;
    }
  }

  /**
   * Detect a wall-clock sleep/wake gap on scheduled ticks and wait briefly for
   * Wi-Fi/DNS to reconnect before running forced usage refresh & Slack catch-up.
   */
  async handleScheduledTick(
    explicitNow?: number,
    fetchImpl?: typeof fetch,
  ): Promise<{ slackSent: boolean; deferredForWakeup?: boolean }> {
    if (this.stopped) return { slackSent: false };
    const now = explicitNow ?? Date.now();
    const gap = this.lastWallTickAt > 0 ? now - this.lastWallTickAt : 0;
    this.lastWallTickAt = now;
    if (gap > this.wakeupGapMs && this.wakeupSettleMs > 0) {
      this.armWakeupTimer(now, explicitNow, fetchImpl);
      return { slackSent: false, deferredForWakeup: true };
    }
    if (this.wakeupTimer) {
      return { slackSent: false, deferredForWakeup: true };
    }
    return this.tick(explicitNow, fetchImpl);
  }

  private armWakeupTimer(scheduledAt: number, explicitNow?: number, fetchImpl?: typeof fetch): void {
    if (this.wakeupTimer) clearTimeout(this.wakeupTimer);
    const deferredNow = explicitNow !== undefined ? explicitNow + this.wakeupSettleMs : undefined;
    this.wakeupTimer = setTimeout(() => {
      this.wakeupTimer = undefined;
      if (this.stopped) return;
      const fireNow = deferredNow ?? Date.now();
      // If the system slept again during the settle window, defer once more.
      if (explicitNow === undefined && fireNow - scheduledAt > this.wakeupSettleMs + this.wakeupGapMs) {
        this.lastWallTickAt = fireNow;
        this.armWakeupTimer(fireNow, undefined, fetchImpl);
        return;
      }
      this.lastWallTickAt = fireNow;
      void this.tick(deferredNow, fetchImpl).catch((err) =>
        console.error('[automation-scheduler] wakeup tick error:', err),
      );
    }, this.wakeupSettleMs);
    this.wakeupTimer.unref?.();
  }

  /**
   * Called after UsagePoller refreshes quotas so Google Calendar reset events
   * stay in sync without blocking the usage poll response.
   */
  scheduleCalendarSync(): void {
    const cfg = loadSettings().automations.calendarSync;
    if (!cfg.enabled || cfg.rules.every((r) => !r.enabled)) return;
    if (this.calDebounce) clearTimeout(this.calDebounce);
    this.calDebounce = setTimeout(() => {
      this.calDebounce = undefined;
      void syncCalendarResetEvents(this.db).catch((err) =>
        console.error('[automation-scheduler] calendar sync error:', err),
      );
    }, 2_000);
    this.calDebounce.unref?.();
  }

  async tick(explicitNow?: number, fetchImpl?: typeof fetch): Promise<{ slackSent: boolean }> {
    const slackSent = await this.checkSlackReport(explicitNow, fetchImpl);
    return { slackSent };
  }

  private retryCooldownMs(attempts: number): number {
    const idx = Math.min(Math.max(0, attempts - 1), this.retryBackoffMs.length - 1);
    return this.retryBackoffMs[idx]!;
  }

  private async checkSlackReport(explicitNow?: number, fetchImpl?: typeof fetch): Promise<boolean> {
    if (this.stopped || this.slackInFlight) return false;
    const now = explicitNow ?? Date.now();
    const cfg = loadSettings().automations.slackReport;
    if (!cfg.enabled || !cfg.channelId.trim()) return false;

    const integrations = loadIntegrations();
    const botToken = integrations.slack.botToken?.trim();
    if (!botToken) return false;

    const d = new Date(now);
    const dow = d.getDay();
    if (cfg.weekdaysOnly && (dow === 0 || dow === 6)) return false;

    const scheduledMs = parseSendTimeMs(cfg.sendTime, now);
    if (scheduledMs == null || now < scheduledMs) return false;

    // Avoid firing immediately when the user enables/edits the schedule after today's sendTime
    if (cfg.scheduleUpdatedAt > scheduledMs) return false;

    const runKey = localDateKey(now);
    for (const k of this.slackErrorByKey.keys()) {
      if (k !== runKey) this.slackErrorByKey.delete(k);
    }
    if (this.db.hasSuccessfulRun('slack', runKey)) return false;

    const configKey = `${cfg.scheduleUpdatedAt}|${cfg.channelId.trim()}|${cfg.sendTime}|${botToken.length}:${botToken.slice(-4)}`;
    const prevErr = this.slackErrorByKey.get(runKey);
    const errState = prevErr && prevErr.configKey === configKey ? prevErr : undefined;
    if (errState && now >= errState.lastErrorAt && now - errState.lastErrorAt < this.retryCooldownMs(errState.attempts)) {
      return false;
    }

    this.slackInFlight = true;
    try {
      // Force-refresh report target accounts so wakeup/transient poller backoff doesn't send stale quotas,
      // while skipping accounts paused in terminal relogin backoff. Match slack-report.ts account filtering
      // exactly so `accounts: []` refreshes 0 accounts (never all accounts).
      const enabledAccounts = listAccounts().filter((a) => !a.disabled);
      const targetAccounts =
        cfg.accounts === null
          ? enabledAccounts
          : (() => {
              const allowed = new Set(cfg.accounts);
              return enabledAccounts.filter((a) => allowed.has(a.name));
            })();
      const refreshNames = targetAccounts
        .filter((a) => {
          const st = this.db.getPollState(a.name);
          return !(st && st.backoffUntil > now && st.lastError?.startsWith('Re-login required:'));
        })
        .map((a) => a.name);
      if (refreshNames.length > 0) {
        // Track accounts already in-flight (e.g. a pre-wake offline background poll).
        // If joining that in-flight poll fails, retry once freshly now that it has settled.
        const joinedPending = new Set(
          refreshNames.filter((name) => typeof this.poller.isPending === 'function' && this.poller.isPending(name)),
        );
        const firstOutcomes = await this.poller.pollAll(true, { accounts: refreshNames }).catch((): PollOutcome[] => []);
        if (this.stopped) return false;
        if (joinedPending.size > 0) {
          const succeeded = new Set(firstOutcomes.filter((o) => o.ok).map((o) => o.accountName));
          const retryNow = explicitNow ?? Date.now();
          const retryNames = [...joinedPending].filter((name) => {
            if (succeeded.has(name)) return false;
            const st = this.db.getPollState(name);
            return !(st && st.backoffUntil > retryNow && st.lastError?.startsWith('Re-login required:'));
          });
          if (retryNames.length > 0) {
            await this.poller.pollAll(true, { accounts: retryNames }).catch(() => {});
          }
        }
      }
      if (this.stopped) return false;
      // Re-sample timestamp after pollAll so newly fetched quotas/history fall within [from, to]
      const sendNow = explicitNow ?? Date.now();
      const result = await sendSlackDailyReport(this.db, { runKey, now: sendNow, fetchImpl });
      if (!result.ok) {
        this.slackErrorByKey.set(runKey, {
          attempts: (errState?.attempts ?? 0) + 1,
          lastErrorAt: sendNow,
          configKey,
        });
        return false;
      }
      this.slackErrorByKey.delete(runKey);
      return true;
    } finally {
      this.slackInFlight = false;
    }
  }
}
