import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CalendarClockIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  ImageIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  Trash2Icon,
  UploadIcon,
  AlertCircleIcon,
} from 'lucide-react';
import { ProviderIcon } from '@/components/ProviderIcon';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';

export type CalendarWindowKind = '5h' | 'weekly';

export interface CalendarRule {
  id: string;
  enabled: boolean;
  asxAccount: string;
  googleAccountId: string;
  calendarId: string;
  calendarSummary?: string;
  windows: CalendarWindowKind[];
}

export interface CalendarSyncSettings {
  enabled: boolean;
  durationMinutes: number;
  titleTemplate: string;
  rules: CalendarRule[];
}

export type SlackChartEstimate = 'none' | 'linear' | 'work' | 'simple' | 'text';

export interface SlackReportSettings {
  enabled: boolean;
  channelId: string;
  sendTime: string;
  attachImage: boolean;
  accounts: string[] | null;
  chartRangeHours: number;
  chartEstimate: SlackChartEstimate;
  weekdaysOnly: boolean;
  scheduleUpdatedAt: number;
  botUsername: string;
  botIconUrl: string;
  botIconEmoji: string;
  titleTemplate: string;
  showSummaryStats: boolean;
  showTokenStats: boolean;
  showPace: boolean;
  showWindowReset: boolean;
  showResetCouponExpiry: boolean;
  showErrors: boolean;
}

interface SlackPreviewData {
  botUsername: string;
  botIconUrl: string;
  botIconEmoji: string;
  title: string;
  summaryLine: string | null;
  lines: string[];
  hasChart: boolean;
}

export interface AutomationsSettings {
  calendarSync: CalendarSyncSettings;
  slackReport: SlackReportSettings;
}

interface GoogleConnectedAccountInfo {
  id: string;
  email: string;
  scope: string;
  connectedAt: number;
  hasRefreshToken: boolean;
}

interface AutomationRunInfo {
  id: number;
  kind: 'calendar' | 'slack';
  runKey: string;
  status: 'ok' | 'error';
  message: string;
  ts: number;
}

interface CalendarEventInfo {
  ruleId: string;
  accountName: string;
  windowLabel: string;
  resetsAtMs: number;
  googleAccountId: string;
  calendarId: string;
  eventId: string;
  syncedAt: number;
}

interface IntegrationsState {
  google: {
    hasClient: boolean;
    clientId: string | null;
    projectId: string | null;
    accounts: GoogleConnectedAccountInfo[];
  };
  slack: {
    hasBotToken: boolean;
    tokenHint: string | null;
    teamName: string | null;
    botName: string | null;
  };
  recentRuns: {
    calendar: AutomationRunInfo[];
    slack: AutomationRunInfo[];
  };
  calendarEvents: CalendarEventInfo[];
}

interface GoogleCalendarOption {
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
}

interface SlackChannelOption {
  id: string;
  name: string;
  isPrivate: boolean;
  isMember: boolean;
}

export interface AccountOption {
  accountName: string;
  provider: string;
}

interface AutomationsPanelProps {
  online?: boolean;
  compact?: boolean;
  accounts: AccountOption[];
  automations: AutomationsSettings;
  onUpdateAutomations: (patch: {
    calendarSync?: Partial<CalendarSyncSettings>;
    slackReport?: Partial<SlackReportSettings>;
  }) => Promise<void>;
  onOpenDashboard?: () => void;
}

function formatTsShort(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatChartRangeShort(hours: number): string {
  return hours === 168 ? '7d' : `${hours}h`;
}

function formatEstimateShort(est: SlackChartEstimate): string {
  switch (est) {
    case 'linear':
      return 'Linear';
    case 'work':
      return 'Work';
    case 'simple':
      return 'Simple';
    case 'text':
      return 'Text';
    default:
      return 'Off';
  }
}

function makeRuleId(): string {
  return `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

const DEFAULT_TITLE_TEMPLATE = '{{identity}} {{label}} (x{{remaining}}) expires';

function previewTitleTemplate(template: string): string {
  const vars: Record<string, string> = {
    identity: 'demo@example.com',
    email: 'demo@example.com',
    account: 'demo1.agy',
    provider: 'agy',
    label: 'Full reset',
    remaining: '2',
  };
  const raw = template.trim() || DEFAULT_TITLE_TEMPLATE;
  return raw
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, k: string) => vars[k.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

export function AutomationsPanel({
  online = true,
  compact = false,
  accounts,
  automations,
  onUpdateAutomations,
  onOpenDashboard,
}: AutomationsPanelProps) {
  const [integrations, setIntegrations] = useState<IntegrationsState | null>(null);
  const [loading, setLoading] = useState(true);

  // Google Calendar UI state
  const [clientJsonText, setClientJsonText] = useState('');
  const [showClientForm, setShowClientForm] = useState(false);
  const [googleMsg, setGoogleMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [manualAuthUrl, setManualAuthUrl] = useState<string | null>(null);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [syncingCal, setSyncingCal] = useState(false);
  const [durationDraft, setDurationDraft] = useState(String(automations.calendarSync.durationMinutes));
  const [titleTemplateDraft, setTitleTemplateDraft] = useState(
    automations.calendarSync.titleTemplate || DEFAULT_TITLE_TEMPLATE,
  );
  const [calendarsByAccount, setCalendarsByAccount] = useState<Record<string, GoogleCalendarOption[]>>({});
  const [loadingCals, setLoadingCals] = useState<Record<string, boolean>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Slack UI state
  const [slackTokenInput, setSlackTokenInput] = useState('');
  const [showSlackTokenForm, setShowSlackTokenForm] = useState(false);
  const [slackMsg, setSlackMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [slackBusy, setSlackBusy] = useState(false);
  const [sendingSlack, setSendingSlack] = useState(false);
  const [slackChannels, setSlackChannels] = useState<SlackChannelOption[]>([]);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [channelInput, setChannelInput] = useState(automations.slackReport.channelId);
  const [botUsernameDraft, setBotUsernameDraft] = useState(automations.slackReport.botUsername);
  const [botIconEmojiDraft, setBotIconEmojiDraft] = useState(automations.slackReport.botIconEmoji);
  const [botIconUrlDraft, setBotIconUrlDraft] = useState(automations.slackReport.botIconUrl);
  const [slackTitleDraft, setSlackTitleDraft] = useState(automations.slackReport.titleTemplate);
  const [slackPreviewData, setSlackPreviewData] = useState<SlackPreviewData | null>(null);
  const [botIconFailed, setBotIconFailed] = useState(false);
  const [slackPreviewRev, setSlackPreviewRev] = useState(0);
  const [slackPreviewStatus, setSlackPreviewStatus] = useState<'loading' | 'ready' | 'empty'>('loading');

  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

  useEffect(() => {
    setChannelInput(automations.slackReport.channelId);
  }, [automations.slackReport.channelId]);

  useEffect(() => {
    setBotUsernameDraft(automations.slackReport.botUsername);
  }, [automations.slackReport.botUsername]);

  useEffect(() => {
    setBotIconEmojiDraft(automations.slackReport.botIconEmoji);
  }, [automations.slackReport.botIconEmoji]);

  useEffect(() => {
    setBotIconUrlDraft(automations.slackReport.botIconUrl);
  }, [automations.slackReport.botIconUrl]);

  useEffect(() => {
    setSlackTitleDraft(automations.slackReport.titleTemplate);
  }, [automations.slackReport.titleTemplate]);

  const slackSettingsKey = JSON.stringify(automations.slackReport);

  useEffect(() => {
    if (!online || compact) return;
    let cancelled = false;
    void fetch('/api/automations/slack/preview')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.preview) setSlackPreviewData(data.preview as SlackPreviewData);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [slackSettingsKey, slackPreviewRev, online, compact]);

  useEffect(() => {
    setDurationDraft(String(automations.calendarSync.durationMinutes));
  }, [automations.calendarSync.durationMinutes]);

  useEffect(() => {
    setTitleTemplateDraft(automations.calendarSync.titleTemplate || DEFAULT_TITLE_TEMPLATE);
  }, [automations.calendarSync.titleTemplate]);

  const slackPreviewSrc = (() => {
    const params = new URLSearchParams({
      hours: String(automations.slackReport.chartRangeHours),
      estimate: automations.slackReport.chartEstimate,
      t: String(slackPreviewRev),
    });
    if (automations.slackReport.accounts !== null) {
      params.set('accounts', automations.slackReport.accounts.join(','));
    }
    return `/api/automations/slack/preview-chart?${params.toString()}`;
  })();

  useEffect(() => {
    if (!compact && automations.slackReport.attachImage && online) setSlackPreviewStatus('loading');
  }, [slackPreviewSrc, automations.slackReport.attachImage, online, compact]);

  useEffect(() => {
    if (!compact && online && slackPreviewStatus === 'empty') {
      setSlackPreviewRev((n) => n + 1);
    }
  }, [online, compact]);

  useEffect(() => {
    setBotIconFailed(false);
  }, [slackPreviewData?.botIconUrl]);

  const pendingPatchesRef = useRef<Set<Promise<boolean>>>(new Set());

  function applyAutomationsPatch(
    section: 'google' | 'slack',
    patch: { calendarSync?: Partial<CalendarSyncSettings>; slackReport?: Partial<SlackReportSettings> },
  ): Promise<boolean> {
    const p = (async () => {
      try {
        await onUpdateAutomations(patch);
        return true;
      } catch (err: any) {
        const msg = { ok: false, text: err?.message ?? 'Failed to save settings' };
        if (section === 'google') setGoogleMsg(msg);
        else setSlackMsg(msg);
        return false;
      }
    })();
    pendingPatchesRef.current.add(p);
    void p.finally(() => {
      pendingPatchesRef.current.delete(p);
    });
    return p;
  }

  async function waitForPendingPatches(): Promise<boolean> {
    if (pendingPatchesRef.current.size === 0) return true;
    const results = await Promise.all([...pendingPatchesRef.current]);
    return results.every(Boolean);
  }

  const fetchIntegrations = useCallback(async () => {
    try {
      const res = await fetch('/api/integrations');
      if (res.ok) {
        const data = (await res.json()) as IntegrationsState;
        setIntegrations(data);
        return data;
      }
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
    return null;
  }, []);

  const fetchCalendarsFor = useCallback(async (googleAccountId: string) => {
    if (!googleAccountId) return;
    setLoadingCals((prev) => ({ ...prev, [googleAccountId]: true }));
    try {
      const res = await fetch(`/api/integrations/google/calendars?account=${encodeURIComponent(googleAccountId)}`);
      const data = await res.json();
      if (res.ok && Array.isArray(data.calendars)) {
        setCalendarsByAccount((prev) => ({ ...prev, [googleAccountId]: data.calendars }));
      } else if (data?.error) {
        setGoogleMsg({ ok: false, text: data.error });
      }
    } catch (err: any) {
      setGoogleMsg({ ok: false, text: err?.message ?? 'Failed to load calendars' });
    } finally {
      setLoadingCals((prev) => ({ ...prev, [googleAccountId]: false }));
    }
  }, []);

  useEffect(() => {
    if (!online) return;
    void fetchIntegrations().then((data) => {
      if (!compact && data?.google.accounts.length) {
        for (const a of data.google.accounts) {
          void fetchCalendarsFor(a.id);
        }
      }
    });
  }, [fetchIntegrations, fetchCalendarsFor, compact, online]);

  // Listen for OAuth completion postMessage from the callback popup/tab
  useEffect(() => {
    const port = window.location.port ? `:${window.location.port}` : '';
    const allowedOrigins = new Set([
      window.location.origin,
      `${window.location.protocol}//localhost${port}`,
      `${window.location.protocol}//127.0.0.1${port}`,
    ]);
    const onMessage = (ev: MessageEvent) => {
      if (!allowedOrigins.has(ev.origin)) return;
      const msg = ev.data;
      if (msg && typeof msg === 'object' && msg.type === 'asx-google-oauth') {
        setManualAuthUrl(null);
        setGoogleMsg({ ok: Boolean(msg.ok), text: String(msg.message || '') });
        if (msg.ok) {
          void fetchIntegrations().then((data) => {
            if (compact) return;
            if (msg.email) void fetchCalendarsFor(String(msg.email));
            else if (data?.google.accounts.length) {
              for (const a of data.google.accounts) void fetchCalendarsFor(a.id);
            }
          });
        }
      }
    };
    window.addEventListener('message', onMessage);
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      void fetchIntegrations().then((data) => {
        if (!compact && data?.google.accounts.length) {
          for (const a of data.google.accounts) void fetchCalendarsFor(a.id);
        }
      });
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [fetchIntegrations, fetchCalendarsFor, compact]);

  // --- Google handlers ---

  async function saveGoogleClient(clientJson: string) {
    setGoogleBusy(true);
    setGoogleMsg(null);
    try {
      const res = await fetch('/api/integrations/google/client', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientJson }),
      });
      const data = await res.json();
      if (!res.ok) {
        setGoogleMsg({ ok: false, text: data?.error ?? 'Failed to save Google OAuth client' });
        return;
      }
      setClientJsonText('');
      setShowClientForm(false);
      setGoogleMsg({ ok: true, text: 'Google OAuth client saved.' });
      await fetchIntegrations();
    } finally {
      setGoogleBusy(false);
    }
  }

  function handleClientFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (text) void saveGoogleClient(text);
    };
    reader.readAsText(file);
    e.target.value = '';
  }

  async function startGoogleConnect() {
    setGoogleBusy(true);
    setGoogleMsg(null);
    setManualAuthUrl(null);
    try {
      const res = await fetch('/api/integrations/google/auth/start', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data?.authUrl) {
        setGoogleMsg({ ok: false, text: data?.error ?? 'Could not start Google OAuth' });
        return;
      }
      const bridge = (window as unknown as {
        webkit?: { messageHandlers?: { asxClient?: { postMessage: (msg: unknown) => Promise<unknown> | void } } };
      }).webkit?.messageHandlers?.asxClient;
      if (bridge) {
        try {
          await bridge.postMessage({ action: 'openUrl', url: data.authUrl });
          setGoogleMsg({ ok: true, text: 'Opened Google login in your browser. Complete consent there.' });
        } catch {
          setManualAuthUrl(String(data.authUrl));
          setGoogleMsg({
            ok: false,
            text: 'Could not open your browser automatically. Copy the Google login URL below.',
          });
        }
        return;
      }
      const popup = window.open(data.authUrl, '_blank', 'noopener=no,width=560,height=680');
      if (popup) {
        setGoogleMsg({ ok: true, text: 'Opened Google login in a new tab. Complete consent there.' });
      } else {
        setManualAuthUrl(String(data.authUrl));
        setGoogleMsg({
          ok: false,
          text: 'Could not open a browser tab from this view. Copy or open the Google login URL below in your browser.',
        });
      }
    } finally {
      setGoogleBusy(false);
    }
  }

  async function disconnectGoogleAccount(id: string) {
    setGoogleBusy(true);
    try {
      await fetch(`/api/integrations/google/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchIntegrations();
    } finally {
      setGoogleBusy(false);
    }
  }

  async function syncCalendarNow() {
    setSyncingCal(true);
    setGoogleMsg(null);
    try {
      if (!(await flushCalendarDrafts())) return;
      const res = await fetch('/api/automations/calendar/sync', { method: 'POST' });
      const data = await res.json();
      if (data?.ok) {
        const parts = [
          `${data.created ?? 0} created`,
          `${data.updated ?? 0} updated`,
          ...(data.deleted ? [`${data.deleted} removed`] : []),
          `${data.skipped ?? 0} unchanged`,
        ];
        setGoogleMsg({
          ok: true,
          text: `Synced: ${parts.join(', ')}.`,
        });
      } else {
        const errDetail = Array.isArray(data?.errors) && data.errors.length
          ? data.errors.join(' · ')
          : data?.error ?? 'Sync failed';
        setGoogleMsg({ ok: false, text: errDetail });
      }
      await fetchIntegrations();
    } catch (err: any) {
      setGoogleMsg({ ok: false, text: err?.message ?? 'Sync failed' });
    } finally {
      setSyncingCal(false);
    }
  }

  function addCalendarRule() {
    const firstGoogle = integrations?.google.accounts[0]?.id ?? '';
    const cals = firstGoogle ? calendarsByAccount[firstGoogle] ?? [] : [];
    const primary = cals.find((c) => c.primary) ?? cals[0];
    const nextRule: CalendarRule = {
      id: makeRuleId(),
      enabled: false,
      asxAccount: '*',
      googleAccountId: firstGoogle,
      calendarId: primary?.id ?? 'primary',
      calendarSummary: primary?.summary,
      windows: ['5h', 'weekly'],
    };
    void applyAutomationsPatch('google', {
      calendarSync: { rules: [...automations.calendarSync.rules, nextRule] },
    });
  }

  function updateCalendarRule(id: string, patch: Partial<CalendarRule>) {
    const nextRules = automations.calendarSync.rules.map((r) => (r.id === id ? { ...r, ...patch } : r));
    void applyAutomationsPatch('google', { calendarSync: { rules: nextRules } });
  }

  function deleteCalendarRule(id: string) {
    const nextRules = automations.calendarSync.rules.filter((r) => r.id !== id);
    void applyAutomationsPatch('google', { calendarSync: { rules: nextRules } });
  }

  async function flushCalendarDrafts(): Promise<boolean> {
    if (!(await waitForPendingPatches())) return false;
    if (compact) return true;
    const patch: Partial<CalendarSyncSettings> = {};
    const parsedDur = Number.parseInt(durationDraft, 10);
    const clampedDur = Number.isFinite(parsedDur)
      ? Math.max(5, Math.min(120, parsedDur))
      : automations.calendarSync.durationMinutes;
    setDurationDraft(String(clampedDur));
    if (clampedDur !== automations.calendarSync.durationMinutes) {
      patch.durationMinutes = clampedDur;
    }
    const trimmedTpl = (titleTemplateDraft.trim() || DEFAULT_TITLE_TEMPLATE).slice(0, 200);
    setTitleTemplateDraft(trimmedTpl);
    if (trimmedTpl !== automations.calendarSync.titleTemplate) {
      patch.titleTemplate = trimmedTpl;
    }
    if (Object.keys(patch).length > 0) {
      return applyAutomationsPatch('google', { calendarSync: patch });
    }
    return true;
  }

  function commitDurationMinutes() {
    const parsed = Number.parseInt(durationDraft, 10);
    const clamped = Number.isFinite(parsed) ? Math.max(5, Math.min(120, parsed)) : automations.calendarSync.durationMinutes;
    setDurationDraft(String(clamped));
    if (clamped !== automations.calendarSync.durationMinutes) {
      void applyAutomationsPatch('google', { calendarSync: { durationMinutes: clamped } });
    }
  }

  function commitTitleTemplate() {
    const trimmed = (titleTemplateDraft.trim() || DEFAULT_TITLE_TEMPLATE).slice(0, 200);
    setTitleTemplateDraft(trimmed);
    if (trimmed !== automations.calendarSync.titleTemplate) {
      void applyAutomationsPatch('google', { calendarSync: { titleTemplate: trimmed } });
    }
  }

  // --- Slack handlers ---

  async function saveSlackToken(token: string | null) {
    setSlackBusy(true);
    setSlackMsg(null);
    try {
      const res = await fetch('/api/integrations/slack/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ botToken: token }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSlackMsg({ ok: false, text: data?.error ?? 'Failed to save Slack token' });
        return;
      }
      setSlackTokenInput('');
      setShowSlackTokenForm(false);
      if (token) {
        if (data?.auth?.ok) {
          setSlackMsg({ ok: true, text: `Connected to ${data.auth.team ?? 'Slack'} (@${data.auth.user ?? 'bot'}).` });
        } else {
          setSlackMsg({ ok: false, text: `Token saved, but auth.test failed: ${data?.auth?.error ?? 'unknown error'}` });
        }
      } else {
        setSlackMsg({ ok: true, text: 'Slack token removed.' });
        setSlackChannels([]);
      }
      await fetchIntegrations();
    } finally {
      setSlackBusy(false);
    }
  }

  async function testSlackConnection() {
    setSlackBusy(true);
    setSlackMsg(null);
    try {
      const res = await fetch('/api/integrations/slack/test', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data?.auth?.ok) {
        setSlackMsg({ ok: true, text: `Connected to ${data.auth.team ?? 'Slack'} (@${data.auth.user ?? 'bot'}).` });
      } else {
        setSlackMsg({ ok: false, text: data?.auth?.error ?? data?.error ?? 'Auth test failed' });
      }
      await fetchIntegrations();
    } finally {
      setSlackBusy(false);
    }
  }

  async function loadSlackChannels() {
    setLoadingChannels(true);
    setSlackMsg(null);
    try {
      const res = await fetch('/api/integrations/slack/channels');
      const data = await res.json();
      if (res.ok && Array.isArray(data.channels)) {
        setSlackChannels(data.channels);
        if (data.channels.length === 0) {
          setSlackMsg({ ok: true, text: 'No channels returned. Invite the bot to a channel or enter a Channel ID manually.' });
        }
      } else {
        setSlackMsg({ ok: false, text: data?.error ?? 'Failed to list channels' });
      }
    } finally {
      setLoadingChannels(false);
    }
  }

  async function flushSlackDrafts(): Promise<boolean> {
    if (!(await waitForPendingPatches())) return false;
    if (compact) return true;
    const s = automations.slackReport;
    const patch: Partial<SlackReportSettings> = {};
    const ch = channelInput.trim();
    if (ch !== s.channelId) patch.channelId = ch;
    const uname = botUsernameDraft.trim();
    if (uname !== s.botUsername) patch.botUsername = uname;
    const emoji = botIconEmojiDraft.trim();
    if (emoji !== s.botIconEmoji) patch.botIconEmoji = emoji;
    const iconUrl = botIconUrlDraft.trim();
    if (iconUrl !== s.botIconUrl) patch.botIconUrl = iconUrl;
    const title = slackTitleDraft.trim();
    if (title !== s.titleTemplate) patch.titleTemplate = title;
    if (Object.keys(patch).length > 0) {
      return applyAutomationsPatch('slack', { slackReport: patch });
    }
    return true;
  }

  async function sendSlackNow() {
    setSendingSlack(true);
    setSlackMsg(null);
    try {
      if (!(await flushSlackDrafts())) return;
      const bodyPayload = compact ? {} : { channelId: channelInput.trim() };
      const res = await fetch('/api/automations/slack/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
      const data = await res.json();
      if (res.ok && data?.ok) {
        const extra = data.warning ? ` (${data.warning})` : data.imageAttached ? ' with chart PNG' : '';
        setSlackMsg({ ok: true, text: `Report sent to ${data.channelId} (${data.accountCount} accounts)${extra}.` });
      } else {
        setSlackMsg({ ok: false, text: data?.error ?? 'Failed to send report' });
      }
      await fetchIntegrations();
    } catch (err: any) {
      setSlackMsg({ ok: false, text: err?.message ?? 'Failed to send report' });
    } finally {
      setSendingSlack(false);
    }
  }

  function toggleSlackAccount(name: string) {
    const allNames = accounts.map((a) => a.accountName);
    const liveSet = new Set(allNames);
    const current =
      automations.slackReport.accounts === null
        ? allNames
        : automations.slackReport.accounts.filter((n) => liveSet.has(n));
    const has = current.includes(name);
    const next = has ? current.filter((n) => n !== name) : [...current, name];
    if (next.length === 0) return; // keep at least one live account selected
    const normalized = next.length === allNames.length && allNames.every((n) => next.includes(n)) ? null : next;
    void applyAutomationsPatch('slack', { slackReport: { accounts: normalized } });
  }

  if (loading && !integrations) {
    return <p role="status" className="py-4 text-center text-[12px] text-muted-foreground">Loading automations…</p>;
  }

  const cal = automations.calendarSync;
  const slack = automations.slackReport;
  const connectedGoogle = integrations?.google.accounts ?? [];
  const activeCalRules = cal.rules.filter((r) => r.enabled).length;
  const lastCalRun = integrations?.recentRuns.calendar[0];
  const lastSlackRun = integrations?.recentRuns.slack[0];

  if (compact) {
    const nowMs = Date.now();
    const syncedEventsCount = (integrations?.calendarEvents ?? []).filter((e) => e.resetsAtMs > nowMs).length;
    const calConfigured = connectedGoogle.length > 0 && cal.rules.length > 0;
    const calCanSync = connectedGoogle.length > 0 && activeCalRules > 0;
    const slackChannel = slack.channelId.trim();
    const slackReady = Boolean(integrations?.slack.hasBotToken && slackChannel);
    const slackBotLabel = integrations?.slack.hasBotToken
      ? `${slack.botUsername || integrations.slack.botName || 'ASX'}${integrations.slack.teamName ? ` · ${integrations.slack.teamName}` : ''}`
      : 'Not connected';
    const liveAccountNames = new Set(accounts.map((a) => a.accountName));
    const selectedSlackCount =
      slack.accounts === null ? accounts.length : slack.accounts.filter((n) => liveAccountNames.has(n)).length;

    return (
      <div className="flex flex-col gap-2 pb-1">
        {/* Compact Card 1: Google Calendar */}
        <section className="compact-row flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <CalendarClockIcon className="size-3.5 shrink-0 text-primary" />
              <div className="min-w-0">
                <h2 className="truncate text-[12px] font-semibold leading-tight text-foreground">Google Calendar</h2>
                <div className="truncate text-[10px] leading-tight text-muted-foreground">Reset coupon expiry</div>
              </div>
            </div>
            <Switch
              aria-label="Enable Google Calendar reset sync"
              disabled={!online}
              checked={cal.enabled}
              onCheckedChange={(checked) => void applyAutomationsPatch('google', { calendarSync: { enabled: checked } })}
            />
          </div>

          <div className="grid grid-cols-[58px_1fr] items-baseline gap-x-2 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
            <span className="text-[10px] text-muted-foreground">Account</span>
            <span
              className={`truncate text-right ${connectedGoogle.length > 0 ? 'text-foreground' : 'text-faint'}`}
              title={connectedGoogle.map((g) => g.email).join(', ')}
            >
              {connectedGoogle.length > 0
                ? `${connectedGoogle[0]!.email}${connectedGoogle.length > 1 ? ` +${connectedGoogle.length - 1}` : ''}`
                : 'Not connected'}
            </span>

            <span className="text-[10px] text-muted-foreground">Rules</span>
            <span className={`truncate text-right tabular-nums ${activeCalRules > 0 ? 'text-foreground' : 'text-faint'}`}>
              {cal.rules.length > 0
                ? `${activeCalRules} active${syncedEventsCount > 0 ? ` · ${syncedEventsCount} synced` : ''}`
                : 'No rules'}
            </span>

            {lastCalRun ? (
              <>
                <span className="text-[10px] text-muted-foreground">Last sync</span>
                <span
                  className={`truncate text-right text-[10px] tabular-nums ${lastCalRun.status === 'ok' ? 'text-ok' : 'text-danger'}`}
                  title={lastCalRun.message}
                >
                  {formatTsShort(lastCalRun.ts)} · {lastCalRun.status === 'ok' ? 'OK' : lastCalRun.message}
                </span>
              </>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={syncingCal || !online || !calCanSync}
              onClick={() => void syncCalendarNow()}
            >
              <RefreshCwIcon className={syncingCal ? 'animate-spin' : ''} />
              {syncingCal ? 'Syncing…' : 'Sync Now'}
            </Button>
            {onOpenDashboard ? (
              <button
                type="button"
                aria-label={calConfigured ? 'Configure Google Calendar sync' : 'Set up Google Calendar sync'}
                className={`inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  calConfigured ? 'text-muted-foreground hover:text-foreground' : 'text-primary hover:underline'
                }`}
                onClick={onOpenDashboard}
              >
                {calConfigured ? 'Configure' : 'Set up'}
                <ExternalLinkIcon className="size-2.5" />
              </button>
            ) : null}
          </div>

          {googleMsg ? <StatusBanner ok={googleMsg.ok} text={googleMsg.text} /> : null}
        </section>

        {/* Compact Card 2: Slack Daily Report */}
        <section className="compact-row flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <SendIcon className="size-3.5 shrink-0 text-primary" />
              <div className="min-w-0">
                <h2 className="truncate text-[12px] font-semibold leading-tight text-foreground">Slack Daily Report</h2>
                <div className="truncate text-[10px] leading-tight text-muted-foreground" title={slackBotLabel}>
                  {slackBotLabel}
                </div>
              </div>
            </div>
            <Switch
              aria-label="Enable daily Slack usage report"
              disabled={!online}
              checked={slack.enabled}
              onCheckedChange={(checked) => void applyAutomationsPatch('slack', { slackReport: { enabled: checked } })}
            />
          </div>

          <div className="grid grid-cols-[58px_1fr] items-baseline gap-x-2 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
            <span className="text-[10px] text-muted-foreground">Schedule</span>
            <span className="truncate text-right tabular-nums text-foreground">
              {slack.sendTime} · {slack.weekdaysOnly ? 'Mon–Fri' : 'Daily'}
            </span>

            <span className="text-[10px] text-muted-foreground">Channel</span>
            <span
              className={`truncate text-right font-mono text-[10px] ${slackChannel ? 'text-foreground' : 'text-faint'}`}
              title={slackChannel || undefined}
            >
              {slackChannel || 'Not set'}
            </span>

            <span className="text-[10px] text-muted-foreground">Accounts</span>
            <span className="truncate text-right tabular-nums text-foreground">
              {slack.accounts === null ? `All (${accounts.length})` : `${selectedSlackCount} selected`}
            </span>

            <span className="text-[10px] text-muted-foreground">Chart</span>
            <span className={`truncate text-right tabular-nums ${slack.attachImage ? 'text-foreground' : 'text-faint'}`}>
              {slack.attachImage
                ? `Last ${formatChartRangeShort(slack.chartRangeHours)}${
                    slack.chartEstimate !== 'none' ? ` · Est: ${formatEstimateShort(slack.chartEstimate)}` : ''
                  }`
                : 'Text only'}
            </span>

            {lastSlackRun ? (
              <>
                <span className="text-[10px] text-muted-foreground">Last run</span>
                <span
                  className={`truncate text-right text-[10px] tabular-nums ${lastSlackRun.status === 'ok' ? 'text-ok' : 'text-danger'}`}
                  title={lastSlackRun.message}
                >
                  {formatTsShort(lastSlackRun.ts)} ·{' '}
                  {lastSlackRun.status === 'ok'
                    ? lastSlackRun.message.includes('chart skipped')
                      ? 'Sent (no chart)'
                      : 'Sent'
                    : lastSlackRun.message}
                </span>
              </>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={sendingSlack || !online || !slackReady}
              onClick={() => void sendSlackNow()}
            >
              <SendIcon />
              {sendingSlack ? 'Sending…' : 'Send Now'}
            </Button>
            {onOpenDashboard ? (
              <button
                type="button"
                aria-label={slackReady ? 'Configure Slack Daily Report' : 'Set up Slack Daily Report'}
                className={`inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  slackReady ? 'text-muted-foreground hover:text-foreground' : 'text-primary hover:underline'
                }`}
                onClick={onOpenDashboard}
              >
                {slackReady ? 'Configure' : 'Set up'}
                <ExternalLinkIcon className="size-2.5" />
              </button>
            ) : null}
          </div>

          {slackMsg ? <StatusBanner ok={slackMsg.ok} text={slackMsg.text} /> : null}
        </section>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 pb-4">
      {/* 1. Google Calendar Reset Schedule Sync */}
      <section className="compact-row flex flex-col gap-3 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CalendarClockIcon className="size-4 text-primary" />
            <div>
              <h2 className="text-[13px] font-semibold text-foreground">Google Calendar · Reset Coupon Expiry Sync</h2>
              <p className="text-[11px] text-muted-foreground">
                Automatically register reset coupon expiration dates as calendar events
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={syncingCal || !online || connectedGoogle.length === 0 || activeCalRules === 0}
              onClick={() => void syncCalendarNow()}
            >
              <RefreshCwIcon className={syncingCal ? 'animate-spin' : ''} />
              Sync Now
            </Button>
            <Switch
              aria-label="Enable Google Calendar reset sync"
              checked={cal.enabled}
              onCheckedChange={(checked) => void applyAutomationsPatch('google', { calendarSync: { enabled: checked } })}
            />
          </div>
        </div>

        {/* Google OAuth Client Credentials */}
        <div className="rounded-md border border-border bg-background/50 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px]">
              <span className="font-medium text-foreground">OAuth Client: </span>
              {integrations?.google.hasClient ? (
                <span className="font-mono text-muted-foreground">
                  {integrations.google.projectId ?? integrations.google.clientId?.slice(0, 24)}
                </span>
              ) : (
                <span className="text-muted-foreground">Not configured</span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={handleClientFileChange}
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={googleBusy}
                onClick={() => fileInputRef.current?.click()}
              >
                <UploadIcon className="size-3" />
                Upload JSON
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setShowClientForm((v) => !v)}
              >
                {showClientForm ? 'Hide' : 'Paste JSON'}
              </Button>
            </div>
          </div>

          {showClientForm ? (
            <div className="mt-2.5 flex flex-col gap-2 border-t border-border pt-2.5">
              <textarea
                rows={3}
                className="w-full rounded-[5px] border border-input bg-control p-1.5 font-mono text-[10px] text-foreground outline-none focus:border-primary"
                placeholder='Paste client_secret_*.json contents here…'
                value={clientJsonText}
                onChange={(e) => setClientJsonText(e.target.value)}
              />
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="xs"
                  disabled={googleBusy || !clientJsonText.trim()}
                  onClick={() => void saveGoogleClient(clientJsonText)}
                >
                  Save JSON
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Connected Google Accounts */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-muted-foreground">Connected Google Accounts</span>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={googleBusy || !integrations?.google.hasClient}
              onClick={() => void startGoogleConnect()}
            >
              <ExternalLinkIcon className="size-3" />
              Connect Google Account
            </Button>
          </div>
          {connectedGoogle.length === 0 ? (
            <p className="text-[11px] text-faint">
              {integrations?.google.hasClient
                ? 'Click "Connect Google Account" to authorize calendar access.'
                : 'Upload or load a Google OAuth client JSON first.'}
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {connectedGoogle.map((acc) => (
                <div
                  key={acc.id}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background/60 px-2 py-1 text-[11px]"
                >
                  <CheckCircle2Icon className="size-3 text-ok" />
                  <span className="font-medium text-foreground">{acc.email}</span>
                  <button
                    type="button"
                    className="ml-1 text-muted-foreground hover:text-destructive"
                    title="Disconnect"
                    onClick={() => void disconnectGoogleAccount(acc.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          {manualAuthUrl ? (
            <div className="rounded-md border border-border bg-background/60 p-2 text-[10px]">
              <div className="mb-1 text-muted-foreground">Open in browser to complete Google authorization:</div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  readOnly
                  className="mac-field min-w-0 flex-1 font-mono text-[10px]"
                  value={manualAuthUrl}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard?.writeText(manualAuthUrl);
                  }}
                >
                  Copy
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Event Title Template & Duration */}
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Event title template</span>
              <span className="truncate font-mono text-[10px] text-faint" title={previewTitleTemplate(titleTemplateDraft)}>
                Preview: {previewTitleTemplate(titleTemplateDraft)}
              </span>
            </div>
            <input
              type="text"
              maxLength={200}
              className="mac-field w-full font-mono"
              placeholder={DEFAULT_TITLE_TEMPLATE}
              value={titleTemplateDraft}
              onChange={(e) => setTitleTemplateDraft(e.target.value)}
              onBlur={commitTitleTemplate}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
            <span className="text-[10px] text-faint">
              Variables: <code>{'{{identity}}'}</code> (email first, fallback to profile), <code>{'{{email}}'}</code>,{' '}
              <code>{'{{account}}'}</code>, <code>{'{{provider}}'}</code>, <code>{'{{label}}'}</code>,{' '}
              <code>{'{{remaining}}'}</code>
            </span>
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-muted-foreground">Event duration (minutes)</span>
            <input
              type="number"
              min={5}
              max={120}
              step={5}
              className="mac-field w-20 text-right tabular-nums"
              value={durationDraft}
              onChange={(e) => setDurationDraft(e.target.value)}
              onBlur={commitDurationMinutes}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
          </div>
        </div>

        {/* Account -> Calendar Rules */}
        <div className="flex flex-col gap-2 border-t border-border pt-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-muted-foreground">Account → Calendar Rules</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={connectedGoogle.length === 0}
              onClick={addCalendarRule}
            >
              <PlusIcon className="size-3" />
              Add Rule
            </Button>
          </div>

          {cal.rules.length === 0 ? (
            <p className="text-[11px] text-faint">
              No rules configured. Add a rule to map ASX accounts to a Google Calendar.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {cal.rules.map((rule) => {
                const cals = calendarsByAccount[rule.googleAccountId] ?? [];
                const isLoadingCals = Boolean(loadingCals[rule.googleAccountId]);
                const hasCurrentInList = cals.some((c) => c.id === rule.calendarId);
                const hasAsxAccount =
                  rule.asxAccount === '*' || accounts.some((a) => a.accountName === rule.asxAccount);
                const hasGoogleAccount = connectedGoogle.some((g) => g.id === rule.googleAccountId);
                return (
                  <div
                    key={rule.id}
                    className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2"
                  >
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                      <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
                        ASX Account
                        <select
                          className="mac-field w-full"
                          value={rule.asxAccount}
                          onChange={(e) => updateCalendarRule(rule.id, { asxAccount: e.target.value })}
                        >
                          <option value="*">All accounts (*)</option>
                          {!hasAsxAccount ? (
                            <option value={rule.asxAccount}>{rule.asxAccount} (missing/disabled)</option>
                          ) : null}
                          {accounts.map((a) => (
                            <option key={a.accountName} value={a.accountName}>
                              {a.accountName} ({a.provider})
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
                        Google Account
                        <select
                          className="mac-field w-full"
                          value={rule.googleAccountId}
                          onChange={(e) => {
                            const nextAcct = e.target.value;
                            updateCalendarRule(rule.id, {
                              enabled: false,
                              googleAccountId: nextAcct,
                              calendarId: 'primary',
                              calendarSummary: undefined,
                            });
                            void fetchCalendarsFor(nextAcct);
                          }}
                        >
                          {!hasGoogleAccount ? (
                            <option value={rule.googleAccountId}>
                              {rule.googleAccountId ? `${rule.googleAccountId} (disconnected)` : 'Select account…'}
                            </option>
                          ) : null}
                          {connectedGoogle.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.email}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
                        <span className="flex items-center justify-between">
                          Target Calendar
                          <button
                            type="button"
                            className="text-[10px] text-primary hover:underline"
                            disabled={isLoadingCals || !rule.googleAccountId}
                            onClick={() => void fetchCalendarsFor(rule.googleAccountId)}
                          >
                            {isLoadingCals ? 'Loading…' : 'Refresh'}
                          </button>
                        </span>
                        <select
                          className="mac-field w-full"
                          value={rule.calendarId}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            const found = cals.find((c) => c.id === nextId);
                            updateCalendarRule(rule.id, {
                              calendarId: nextId,
                              calendarSummary: found?.summary,
                            });
                          }}
                        >
                          {!hasCurrentInList ? (
                            <option value={rule.calendarId}>
                              {rule.calendarSummary ?? rule.calendarId}
                            </option>
                          ) : null}
                          {cals.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.summary}
                              {c.primary ? ' (Primary)' : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] text-muted-foreground">
                        {rule.enabled ? 'Syncs active reset coupon expiry dates' : 'Select accounts and calendar, then enable this rule.'}
                      </span>

                      <div className="flex items-center gap-2">
                        <Switch
                          aria-label={`Enable rule ${rule.asxAccount}`}
                          disabled={!rule.enabled && (!hasGoogleAccount || !hasAsxAccount || !rule.calendarId)}
                          checked={rule.enabled}
                          onCheckedChange={(checked) => updateCalendarRule(rule.id, { enabled: checked })}
                        />
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          title="Delete rule"
                          onClick={() => deleteCalendarRule(rule.id)}
                        >
                          <Trash2Icon className="size-3 text-muted-foreground hover:text-destructive" />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {googleMsg ? (
          <StatusBanner ok={googleMsg.ok} text={googleMsg.text} />
        ) : null}

        {lastCalRun ? (
          <div className="text-[10px] text-muted-foreground">
            Last sync ({formatTsShort(lastCalRun.ts)}):{' '}
            <span className={lastCalRun.status === 'ok' ? 'text-ok' : 'text-danger'}>{lastCalRun.message}</span>
          </div>
        ) : null}
      </section>

      {/* 2. Slack Daily Usage Report */}
      <section className="compact-row flex flex-col gap-3 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SendIcon className="size-4 text-primary" />
            <div>
              <h2 className="text-[13px] font-semibold text-foreground">Slack · Daily Usage Report</h2>
              <p className="text-[11px] text-muted-foreground">
                Post scheduled daily quota &amp; token summary to a Slack channel
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={sendingSlack || !online || !integrations?.slack.hasBotToken || !channelInput.trim()}
              onClick={() => void sendSlackNow()}
            >
              <SendIcon />
              {sendingSlack ? 'Sending…' : 'Send Test Now'}
            </Button>
            <Switch
              aria-label="Enable daily Slack usage report"
              checked={slack.enabled}
              onCheckedChange={(checked) => void applyAutomationsPatch('slack', { slackReport: { enabled: checked } })}
            />
          </div>
        </div>

        {/* Slack Bot Token */}
        <div className="rounded-md border border-border bg-background/50 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px]">
              <span className="font-medium text-foreground">Bot Token: </span>
              {integrations?.slack.hasBotToken ? (
                <span className="font-mono text-muted-foreground">
                  {integrations.slack.tokenHint}
                  {integrations.slack.teamName ? ` · ${integrations.slack.teamName}` : ''}
                  {integrations.slack.botName ? ` (@${integrations.slack.botName})` : ''}
                </span>
              ) : (
                <span className="text-muted-foreground">Not configured</span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {integrations?.slack.hasBotToken ? (
                <>
                  <Button type="button" size="xs" variant="outline" disabled={slackBusy} onClick={() => void testSlackConnection()}>
                    Test
                  </Button>
                  <Button type="button" size="xs" variant="ghost" onClick={() => setShowSlackTokenForm((v) => !v)}>
                    {showSlackTokenForm ? 'Cancel' : 'Replace'}
                  </Button>
                  <Button type="button" size="xs" variant="ghost" disabled={slackBusy} onClick={() => void saveSlackToken(null)}>
                    Clear
                  </Button>
                </>
              ) : (
                <Button type="button" size="xs" variant="outline" onClick={() => setShowSlackTokenForm((v) => !v)}>
                  Set Token
                </Button>
              )}
            </div>
          </div>

          {showSlackTokenForm || !integrations?.slack.hasBotToken ? (
            <div className="mt-2 flex gap-1.5 border-t border-border pt-2">
              <input
                type="password"
                className="mac-field min-w-0 flex-1 font-mono"
                placeholder="xoxb-..."
                value={slackTokenInput}
                onChange={(e) => setSlackTokenInput(e.target.value)}
              />
              <Button
                type="button"
                size="xs"
                disabled={slackBusy || !slackTokenInput.trim()}
                onClick={() => void saveSlackToken(slackTokenInput.trim())}
              >
                Save &amp; Test
              </Button>
            </div>
          ) : null}
          <p className="mt-1.5 text-[10px] text-faint">
            Required scopes: <code>chat:write</code>, <code>files:write</code> · Optional: <code>chat:write.customize</code> (custom bot name/icon), <code>channels:read</code>, <code>groups:read</code>.
          </p>
        </div>

        {/* Bot Identity (Name & ASX Icon) */}
        <div className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <img
                src="/api/integrations/slack/asx-icon.png"
                alt="ASX icon"
                className="size-6 shrink-0 rounded-[5px] border border-border"
              />
              <div>
                <div className="text-[11px] font-medium text-foreground">Bot Identity &amp; ASX Icon</div>
                <div className="text-[10px] text-muted-foreground">
                  Customize Slack sender name &amp; icon (requires <code>chat:write.customize</code>)
                </div>
              </div>
            </div>
            <a
              href="/api/integrations/slack/asx-icon.png?download=1"
              download="asx-icon.png"
              className="shrink-0 rounded border border-input bg-control px-2 py-0.5 text-[10px] font-medium text-foreground hover:bg-secondary/60"
            >
              Download ASX Icon
            </a>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
              Bot Name
              <input
                type="text"
                maxLength={80}
                className="mac-field w-full"
                placeholder="ASX"
                value={botUsernameDraft}
                onChange={(e) => setBotUsernameDraft(e.target.value)}
                onBlur={() => {
                  const v = botUsernameDraft.trim();
                  if (v !== slack.botUsername) void applyAutomationsPatch('slack', { slackReport: { botUsername: v } });
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
              Icon Emoji (default :asx:)
              <input
                type="text"
                maxLength={80}
                className="mac-field w-full font-mono"
                placeholder=":asx:"
                value={botIconEmojiDraft}
                onChange={(e) => setBotIconEmojiDraft(e.target.value)}
                onBlur={() => {
                  const v = botIconEmojiDraft.trim();
                  if (v !== slack.botIconEmoji) void applyAutomationsPatch('slack', { slackReport: { botIconEmoji: v } });
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
              Icon URL (https://, overrides emoji)
              <input
                type="url"
                maxLength={500}
                className="mac-field w-full font-mono"
                placeholder="https://.../asx-icon.png"
                value={botIconUrlDraft}
                onChange={(e) => setBotIconUrlDraft(e.target.value)}
                onBlur={() => {
                  const v = botIconUrlDraft.trim();
                  if (v !== slack.botIconUrl) void applyAutomationsPatch('slack', { slackReport: { botIconUrl: v } });
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              />
            </label>
          </div>
          <p className="text-[10px] text-faint">
            Upload <code>asx-icon.png</code> as a custom Slack emoji named <code>:asx:</code> (or as your Slack App icon), or paste a public <code>https://</code> image URL above.
          </p>
        </div>

        {/* Schedule, Channel & Chart Options */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <span>
              Send time <span className="text-[10px] text-faint">({localTz})</span>
            </span>
            <div className="flex items-center gap-2">
              <input
                type="time"
                className="mac-field w-28 tabular-nums"
                value={slack.sendTime}
                onChange={(e) => {
                  const v = e.target.value;
                  if (/^\d{2}:\d{2}$/.test(v)) {
                    void applyAutomationsPatch('slack', { slackReport: { sendTime: v } });
                  }
                }}
              />
              <label className="flex items-center gap-1.5 text-[11px] text-foreground">
                <Switch
                  checked={slack.weekdaysOnly}
                  onCheckedChange={(checked) => void applyAutomationsPatch('slack', { slackReport: { weekdaysOnly: checked } })}
                />
                Weekdays only
              </label>
            </div>
          </label>

          <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
            <div className="flex items-center justify-between">
              <span>Slack Channel</span>
              <button
                type="button"
                className="text-[10px] text-primary hover:underline disabled:opacity-50"
                disabled={loadingChannels || !integrations?.slack.hasBotToken}
                onClick={() => void loadSlackChannels()}
              >
                {loadingChannels ? 'Loading…' : 'Load Channels'}
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <input
                type="text"
                className="mac-field min-w-[110px] flex-1 font-mono"
                placeholder="C0123456789"
                value={channelInput}
                onChange={(e) => setChannelInput(e.target.value)}
                onBlur={() => {
                  const trimmed = channelInput.trim();
                  if (trimmed !== slack.channelId) {
                    void applyAutomationsPatch('slack', { slackReport: { channelId: trimmed } });
                  }
                }}
              />
              {slackChannels.length > 0 ? (
                <select
                  className="mac-field max-w-[160px] min-w-0"
                  value={slackChannels.some((c) => c.id === channelInput) ? channelInput : ''}
                  onChange={(e) => {
                    const id = e.target.value;
                    if (!id) return;
                    setChannelInput(id);
                    void applyAutomationsPatch('slack', { slackReport: { channelId: id } });
                  }}
                >
                  <option value="">Pick channel…</option>
                  {slackChannels.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.isPrivate ? '🔒 ' : '#'}
                      {c.name}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          </div>
        </div>

        {/* Report Title & Display Options */}
        <div className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2.5">
          <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
            <span>
              Report Title Template <span className="text-faint">(variables: {'{{date}}'}, {'{{time}}'}, {'{{datetime}}'})</span>
            </span>
            <input
              type="text"
              maxLength={150}
              className="mac-field w-full font-mono"
              placeholder="ASX Usage Report · {{datetime}}"
              value={slackTitleDraft}
              onChange={(e) => setSlackTitleDraft(e.target.value)}
              onBlur={() => {
                const v = slackTitleDraft.trim();
                if (v !== slack.titleTemplate) void applyAutomationsPatch('slack', { slackReport: { titleTemplate: v } });
              }}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            />
          </label>
          <div className="grid grid-cols-1 gap-1.5 pt-0.5 sm:grid-cols-2">
            {(
              [
                ['showPace', 'Show pace deviation (±pp)'],
                ['showWindowReset', 'Show window reset countdown (↻)'],
                ['showResetCouponExpiry', 'Show nearest reset expiry (inline)'],
                ['showErrors', 'Show error notices'],
                ['showSummaryStats', 'Show summary subheader stats'],
                ['showTokenStats', 'Show per-account 24h req/tokens'],
              ] as const
            ).map(([field, label]) => (
              <label key={field} className="flex items-center justify-between gap-2 text-[11px] text-foreground">
                <span className="truncate">{label}</span>
                <Switch
                  checked={slack[field]}
                  onCheckedChange={(checked) => void applyAutomationsPatch('slack', { slackReport: { [field]: checked } })}
                />
              </label>
            ))}
          </div>
        </div>

        {/* Image attachment & Chart range / estimate */}
        <div className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <div>
                <div className="text-[11px] font-medium text-foreground">Attach usage chart image (PNG)</div>
                <div className="text-[10px] text-muted-foreground">
                  Uploads high-DPI usage trend chart alongside the daily summary
                </div>
              </div>
            </div>
            <Switch
              aria-label="Attach usage chart image"
              checked={slack.attachImage}
              onCheckedChange={(checked) => void applyAutomationsPatch('slack', { slackReport: { attachImage: checked } })}
            />
          </div>
          {slack.attachImage ? (
            <div className="grid grid-cols-1 gap-2 border-t border-border pt-2 sm:grid-cols-2">
              <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
                Chart Range
                <select
                  aria-label="Chart range"
                  className="mac-field w-full"
                  value={slack.chartRangeHours}
                  onChange={(e) =>
                    void applyAutomationsPatch('slack', { slackReport: { chartRangeHours: Number(e.target.value) || 24 } })
                  }
                >
                  <option value={9}>Last 9h</option>
                  <option value={24}>Last 24h</option>
                  <option value={48}>Last 48h</option>
                  <option value={168}>Last 7d</option>
                </select>
              </label>
              <label className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
                Chart Estimate
                <select
                  aria-label="Chart estimate guideline"
                  className="mac-field w-full"
                  value={slack.chartEstimate}
                  onChange={(e) =>
                    void applyAutomationsPatch('slack', {
                      slackReport: { chartEstimate: e.target.value as SlackChartEstimate },
                    })
                  }
                >
                  <option value="none">Off</option>
                  <option value="linear">Linear</option>
                  <option value="work">Work (10-19)</option>
                  <option value="simple">Simple</option>
                  <option value="text">Text</option>
                </select>
              </label>
            </div>
          ) : null}
        </div>

        {/* Live Slack Message & PNG Preview */}
        <div className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2.5">
          <div className="flex items-center justify-between text-[10px] text-muted-foreground">
            <span>Live Slack preview</span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-primary hover:underline"
              onClick={() => setSlackPreviewRev((n) => n + 1)}
            >
              <RefreshCwIcon className="size-2.5" />
              Refresh
            </button>
          </div>
          {slackPreviewData ? (
            <div className="flex flex-col gap-1.5 rounded border border-border bg-card/80 p-2.5 text-[11px]">
              <div className="flex items-center gap-2">
                <img
                  src={!botIconFailed && slackPreviewData.botIconUrl ? slackPreviewData.botIconUrl : '/api/integrations/slack/asx-icon.png'}
                  alt="Bot icon"
                  className="size-5 shrink-0 rounded-[4px]"
                  onError={() => {
                    if (slackPreviewData.botIconUrl && !botIconFailed) setBotIconFailed(true);
                  }}
                />
                <span className="font-semibold text-foreground">{slackPreviewData.botUsername}</span>
                <span className="rounded bg-muted px-1 py-px text-[9px] font-medium uppercase text-muted-foreground">
                  APP
                </span>
                {slackPreviewData.botIconEmoji && !slackPreviewData.botIconUrl ? (
                  <span className="font-mono text-[10px] text-faint">{slackPreviewData.botIconEmoji}</span>
                ) : null}
              </div>
              <div className="text-[12px] font-semibold text-foreground">{slackPreviewData.title}</div>
              {slackPreviewData.summaryLine ? (
                <div className="text-[10px] text-muted-foreground">{slackPreviewData.summaryLine.replace(/\*/g, '')}</div>
              ) : null}
              <div className="border-t border-border pt-1.5 flex flex-col gap-1 font-mono text-[10px] text-foreground/90">
                {slackPreviewData.lines.length === 0 ? (
                  <span className="text-faint">No matching enabled accounts.</span>
                ) : (
                  slackPreviewData.lines.map((line, i) => (
                    <div key={i} className="break-words leading-relaxed">
                      {line
                        .replace(/:large_green_circle:/g, '🟢')
                        .replace(/:large_yellow_circle:/g, '🟡')
                        .replace(/:red_circle:/g, '🔴')
                        .replace(/:white_circle:/g, '⚪')
                        .replace(/_no quota data_/g, 'no quota data')
                        .replace(/&lt;/g, '<')
                        .replace(/&gt;/g, '>')
                        .replace(/&amp;/g, '&')
                        .replace(/[*`]/g, '')}
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}
          {slack.attachImage ? (
            <div className="overflow-hidden rounded bg-[#11141b]">
              {slackPreviewStatus === 'empty' ? (
                <div className="py-6 text-center text-[11px] text-muted-foreground">
                  No usage history in selected range/accounts for image preview.
                </div>
              ) : (
                <img
                  src={slackPreviewSrc}
                  alt="Slack report chart preview"
                  className="block w-full h-auto"
                  onLoad={() => setSlackPreviewStatus('ready')}
                  onError={() => setSlackPreviewStatus('empty')}
                />
              )}
            </div>
          ) : null}
        </div>

        {/* Target accounts selector */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-muted-foreground">Included Accounts</span>
            {slack.accounts !== null ? (
              <button
                type="button"
                className="text-[10px] text-primary hover:underline"
                onClick={() => void applyAutomationsPatch('slack', { slackReport: { accounts: null } })}
              >
                Select All
              </button>
            ) : (
              <span className="text-[10px] text-faint">All enabled accounts</span>
            )}
          </div>
          {accounts.length === 0 ? (
            <p className="text-[11px] text-faint">No accounts registered.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {accounts.map((a) => {
                const selected = slack.accounts === null || slack.accounts.includes(a.accountName);
                return (
                  <button
                    key={a.accountName}
                    type="button"
                    onClick={() => toggleSlackAccount(a.accountName)}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                      selected
                        ? 'border-primary/40 bg-accent text-accent-foreground'
                        : 'border-border bg-background/40 text-muted-foreground opacity-60 hover:opacity-100'
                    }`}
                  >
                    <ProviderIcon provider={a.provider} size={11} />
                    <span>{a.accountName}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {slackMsg ? <StatusBanner ok={slackMsg.ok} text={slackMsg.text} /> : null}

        {lastSlackRun ? (
          <div className="text-[10px] text-muted-foreground">
            Last run ({formatTsShort(lastSlackRun.ts)}):{' '}
            <span className={lastSlackRun.status === 'ok' ? 'text-ok' : 'text-danger'}>{lastSlackRun.message}</span>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function StatusBanner({ ok, text }: { ok: boolean; text: string }) {
  return (
    <div
      role={ok ? 'status' : 'alert'}
      className={`flex items-start gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] ${
        ok
          ? 'border-ok/30 bg-ok/10 text-ok'
          : 'border-danger/30 bg-danger/10 text-danger'
      }`}
    >
      {ok ? <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0" /> : <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />}
      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{text}</span>
    </div>
  );
}
