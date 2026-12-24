import path from 'node:path';
import { z } from 'zod';
import { aliasSchema } from './accounts.js';
import { atomicWriteJson, readJsonSafe } from './fsutil.js';
import { withDirLockSync } from './lock.js';
import { getLocksDir, getSettingsPath } from './paths.js';

export const DEFAULT_CALENDAR_TITLE_TEMPLATE = '{{identity}} {{label}} (x{{remaining}}) expires';

export const CalendarWindowKindSchema = z.enum(['5h', 'weekly']);
export type CalendarWindowKind = z.infer<typeof CalendarWindowKindSchema>;

export const CalendarRuleSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  asxAccount: z.string().min(1),
  googleAccountId: z.string().min(1),
  calendarId: z.string().min(1).default('primary'),
  calendarSummary: z.string().optional(),
  windows: z.array(CalendarWindowKindSchema).default(['5h', 'weekly']),
});
export type CalendarRule = z.infer<typeof CalendarRuleSchema>;

export const CalendarSyncSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  durationMinutes: z.number().int().min(5).max(120).default(15),
  titleTemplate: z.string().trim().min(1).max(200).default(DEFAULT_CALENDAR_TITLE_TEMPLATE),
  rules: z.array(CalendarRuleSchema).default([]),
});
export type CalendarSyncSettings = z.infer<typeof CalendarSyncSettingsSchema>;

export const SlackChartEstimateSchema = z.enum(['none', 'linear', 'work', 'simple', 'text']);
export type SlackChartEstimate = z.infer<typeof SlackChartEstimateSchema>;

const OptionalHttpsUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((v) => {
    if (!v) return true;
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && Boolean(u.host);
    } catch {
      return false;
    }
  }, 'Icon URL must be a valid https:// URL');

const OptionalEmojiShortcodeSchema = z
  .string()
  .trim()
  .max(80)
  .refine((v) => !v || /^:?[a-zA-Z0-9_+-]+:?$/.test(v), 'Icon emoji must be a Slack shortcode like :asx:');

export const DEFAULT_SLACK_TITLE_TEMPLATE = 'ASX Usage Report · {{datetime}}';

export const SlackReportSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  channelId: z.string().default(''),
  sendTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM (00:00–23:59)').default('09:00'),
  attachImage: z.boolean().default(true),
  accounts: z.array(z.string()).nullable().default(null),
  chartRangeHours: z.number().int().min(1).max(168).default(24),
  chartEstimate: SlackChartEstimateSchema.default('none'),
  weekdaysOnly: z.boolean().default(false),
  scheduleUpdatedAt: z.number().int().nonnegative().default(0),
  botUsername: z.string().trim().max(80).default('ASX'),
  botIconUrl: OptionalHttpsUrlSchema.default(''),
  botIconEmoji: OptionalEmojiShortcodeSchema.default(':asx:'),
  titleTemplate: z.string().trim().max(150).default(DEFAULT_SLACK_TITLE_TEMPLATE),
  showSummaryStats: z.boolean().default(false),
  showTokenStats: z.boolean().default(false),
  showPace: z.boolean().default(true),
  showWindowReset: z.boolean().default(true),
  showResetCouponExpiry: z.boolean().default(true),
  showErrors: z.boolean().default(true),
});
export type SlackReportSettings = z.infer<typeof SlackReportSettingsSchema>;

const DEFAULT_SLACK_REPORT: SlackReportSettings = SlackReportSettingsSchema.parse({});

export const AutomationsSettingsSchema = z.object({
  calendarSync: CalendarSyncSettingsSchema.default({
    enabled: false,
    durationMinutes: 15,
    titleTemplate: DEFAULT_CALENDAR_TITLE_TEMPLATE,
    rules: [],
  }),
  slackReport: SlackReportSettingsSchema.default(DEFAULT_SLACK_REPORT),
});
export type AutomationsSettings = z.infer<typeof AutomationsSettingsSchema>;

export const permitModes = ['default', 'auto', 'bypass'] as const;

export const sessionModes = ['isolated', 'shared'] as const;

export const SettingsSchema = z.object({
  sessions: z.enum(sessionModes).default('isolated'),
  systemSessions: z.boolean().default(true),
  statusline: z.boolean().default(true),
  permit: z.enum(permitModes).default('default'),
  providerAliases: z.record(z.string(), aliasSchema).default({}),
  daemonPort: z.number().int().min(1024).max(65535).default(8080),
  pollIntervalSec: z.number().int().min(30).max(3600).default(180),
  indexIntervalSec: z.number().int().min(10).max(600).default(20),
  shareSettings: z.boolean().default(true),
  menubar: z
    .object({
      accounts: z.array(z.string()).nullable().default(null),
    })
    .default({ accounts: null }),
  dashboard: z
    .object({
      accountOrder: z.array(z.string()).default([]),
    })
    .default({ accountOrder: [] }),
  automations: AutomationsSettingsSchema.default({
    calendarSync: { enabled: false, durationMinutes: 15, titleTemplate: DEFAULT_CALENDAR_TITLE_TEMPLATE, rules: [] },
    slackReport: DEFAULT_SLACK_REPORT,
  }),
});

export type AsxSettings = z.infer<typeof SettingsSchema>;

export type SettingsPatch = Partial<Omit<AsxSettings, 'menubar' | 'dashboard' | 'automations'>> & {
  menubar?: Partial<AsxSettings['menubar']>;
  dashboard?: Partial<AsxSettings['dashboard']>;
  automations?: {
    calendarSync?: Partial<CalendarSyncSettings>;
    slackReport?: Partial<SlackReportSettings>;
  };
};

export function loadSettings(): AsxSettings {
  const raw = readJsonSafe<unknown>(getSettingsPath());
  const parsed = SettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : SettingsSchema.parse({});
}

export function updateSettings(patch: SettingsPatch): AsxSettings {
  const lockDir = path.join(getLocksDir(), 'settings.lock');
  return withDirLockSync(lockDir, () => {
    const current = loadSettings();
    const incomingSlack = patch.automations?.slackReport;
    const prevSlack = current.automations.slackReport;
    let scheduleUpdatedAt = prevSlack.scheduleUpdatedAt;
    if (incomingSlack) {
      if (typeof incomingSlack.scheduleUpdatedAt === 'number') {
        scheduleUpdatedAt = incomingSlack.scheduleUpdatedAt;
      } else {
        const enabledChanged =
          typeof incomingSlack.enabled === 'boolean' && incomingSlack.enabled !== prevSlack.enabled;
        const timeChanged =
          typeof incomingSlack.sendTime === 'string' && incomingSlack.sendTime !== prevSlack.sendTime;
        const channelActivated =
          typeof incomingSlack.channelId === 'string' &&
          !prevSlack.channelId.trim() &&
          Boolean(incomingSlack.channelId.trim());
        const weekdaysRelaxed =
          incomingSlack.weekdaysOnly === false && prevSlack.weekdaysOnly === true;
        if (enabledChanged || timeChanged || channelActivated || weekdaysRelaxed) {
          scheduleUpdatedAt = Date.now();
        }
      }
    }

    const next = SettingsSchema.parse({
      ...current,
      ...patch,
      menubar: {
        ...current.menubar,
        ...(patch.menubar ?? {}),
      },
      dashboard: {
        ...current.dashboard,
        ...(patch.dashboard ?? {}),
      },
      automations: {
        calendarSync: {
          ...current.automations.calendarSync,
          ...(patch.automations?.calendarSync ?? {}),
        },
        slackReport: {
          ...prevSlack,
          ...(incomingSlack ?? {}),
          scheduleUpdatedAt,
        },
      },
    });
    atomicWriteJson(getSettingsPath(), next, 0o600);
    return next;
  });
}

export function renameAccountInSettings(oldName: string, newName: string): void {
  const lockDir = path.join(getLocksDir(), 'settings.lock');
  withDirLockSync(lockDir, () => {
    const current = loadSettings();
    let changed = false;

    const rules = current.automations.calendarSync.rules.map((r) => {
      if (r.asxAccount === oldName) {
        changed = true;
        return { ...r, asxAccount: newName };
      }
      return r;
    });

    let slackAccounts = current.automations.slackReport.accounts;
    if (slackAccounts && slackAccounts.includes(oldName)) {
      changed = true;
      slackAccounts = [...new Set(slackAccounts.map((a) => (a === oldName ? newName : a)))];
    }

    let menubarAccounts = current.menubar.accounts;
    if (menubarAccounts && menubarAccounts.includes(oldName)) {
      changed = true;
      menubarAccounts = [...new Set(menubarAccounts.map((a) => (a === oldName ? newName : a)))];
    }

    let accountOrder = current.dashboard.accountOrder;
    if (accountOrder.includes(oldName)) {
      changed = true;
      accountOrder = [...new Set(accountOrder.map((a) => (a === oldName ? newName : a)))];
    }

    if (!changed) return;
    const next = SettingsSchema.parse({
      ...current,
      menubar: { ...current.menubar, accounts: menubarAccounts },
      dashboard: { ...current.dashboard, accountOrder },
      automations: {
        calendarSync: { ...current.automations.calendarSync, rules },
        slackReport: { ...current.automations.slackReport, accounts: slackAccounts },
      },
    });
    atomicWriteJson(getSettingsPath(), next, 0o600);
  });
}

export function deleteAccountFromSettings(accountName: string): void {
  const lockDir = path.join(getLocksDir(), 'settings.lock');
  withDirLockSync(lockDir, () => {
    const current = loadSettings();
    let changed = false;

    const rules = current.automations.calendarSync.rules.filter((r) => {
      if (r.asxAccount === accountName) {
        changed = true;
        return false;
      }
      return true;
    });

    let slackAccounts = current.automations.slackReport.accounts;
    if (slackAccounts && slackAccounts.includes(accountName)) {
      changed = true;
      const filtered = slackAccounts.filter((a) => a !== accountName);
      slackAccounts = filtered.length > 0 ? filtered : null;
    }

    let menubarAccounts = current.menubar.accounts;
    if (menubarAccounts && menubarAccounts.includes(accountName)) {
      changed = true;
      const filtered = menubarAccounts.filter((a) => a !== accountName);
      menubarAccounts = filtered.length > 0 ? filtered : null;
    }

    let accountOrder = current.dashboard.accountOrder;
    if (accountOrder.includes(accountName)) {
      changed = true;
      accountOrder = accountOrder.filter((a) => a !== accountName);
    }

    if (!changed) return;
    const next = SettingsSchema.parse({
      ...current,
      menubar: { ...current.menubar, accounts: menubarAccounts },
      dashboard: { ...current.dashboard, accountOrder },
      automations: {
        calendarSync: { ...current.automations.calendarSync, rules },
        slackReport: { ...current.automations.slackReport, accounts: slackAccounts },
      },
    });
    atomicWriteJson(getSettingsPath(), next, 0o600);
  });
}
