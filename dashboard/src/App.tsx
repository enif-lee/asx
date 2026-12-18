import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClockIcon, ExternalLinkIcon, RefreshCwIcon, SearchIcon, SettingsIcon, TerminalIcon, UsersIcon } from 'lucide-react';
import { AccountList } from '@/components/AccountList';
import {
  AutomationsPanel,
  type AutomationsSettings,
  type CalendarSyncSettings,
  type SlackReportSettings,
} from '@/components/AutomationsPanel';
import { ProviderIcon } from '@/components/ProviderIcon';
import { Sparkline } from '@/components/Sparkline';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatCompactCount, inMenuBar } from '@/lib/utils';
import { useUsagePoll } from '@/lib/useUsagePoll';
import type { AccountTokens, UsageRow, WindowTokens } from '@/lib/api';

import { paceFor, representativeWindow, type ResetCoupon } from '../../src/usage-pace';

type AccountTokenMap = Record<string, WindowTokens>;

function pivotAccountTokens(t: AccountTokens): AccountTokenMap {
  const out: AccountTokenMap = {};
  for (const win of ['5h', 'daily', 'weekly'] as const) {
    for (const [acct, val] of Object.entries(t.windows[win] || {})) {
      out[acct] = { ...out[acct], [win]: val };
    }
  }
  return out;
}

function toUsageRow(r: V2UsageApiRow): UsageRow {
  return {
    accountName: r.accountName,
    provider: r.provider,
    error: r.error,
    fetchedAt: r.fetchedAt,
    headline: representativeWindow(r.windows),
    resets: r.resets ?? null,
    windows: r.windows.map((w) => ({
      label: w.windowLabel,
      usedPct: w.usedPct,
      elapsedPct: paceFor(w).estimatePct,
      resetLabel: formatResetShort(w.resetsAt),
    })),
  };
}

interface V2UsageApiRow {
  accountName: string;
  provider: string;
  label: string;
  active: boolean;
  disabled: boolean;
  busy: boolean;
  runningPids: number[];
  windows: Array<{
    windowLabel: string;
    usedPct: number;
    resetsAt: string | null;
    windowStart: string | null;
  }>;
  resets?: ResetCoupon[] | null;
  error: string | null;
  fetchedAt: number | null;
}

interface SessionHit {
  sessionId: string;
  accountName: string;
  provider: string;
  cwd: string;
  projectName: string;
  title: string;
  firstPrompt: string;
  updatedAt: number;
  messageCount: number;
  snippet: string;
}

interface V2StatsSummary {
  days: number;
  totals: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
  };
  daily: Array<{
    day: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
  }>;
}

interface V2Settings {
  daemonPort: number;
  pollIntervalSec: number;
  indexIntervalSec: number;
  shareSettings: boolean;
  menubar: { accounts: string[] | null };
  dashboard: { accountOrder: string[] };
  automations: AutomationsSettings;
}

type V2SettingsPatch = Partial<Omit<V2Settings, 'menubar' | 'dashboard' | 'automations'>> & {
  menubar?: Partial<V2Settings['menubar']>;
  dashboard?: Partial<V2Settings['dashboard']>;
  automations?: {
    calendarSync?: Partial<CalendarSyncSettings>;
    slackReport?: Partial<SlackReportSettings>;
  };
};

function formatResetShort(resetsAt: string | null): string {
  if (!resetsAt) return '';
  const diff = Date.parse(resetsAt) - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return 'now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

function sortByOrder<T extends { accountName: string }>(items: T[], order: string[]): T[] {
  if (!order.length) return items;
  const rank = new Map(order.map((n, i) => [n, i]));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.accountName) ?? 9999;
    const rb = rank.get(b.accountName) ?? 9999;
    return ra - rb;
  });
}

function formatRefreshIn(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}m`;
  }
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

const VALID_TABS = new Set(['accounts', 'sessions', 'automations', 'settings']);
type DashboardTab = 'accounts' | 'sessions' | 'automations' | 'settings';

function tabFromLocation(): DashboardTab {
  const pathMatch = window.location.pathname.match(/^\/dashboard\/([a-z-]+)\/?$/i);
  const seg = pathMatch?.[1]?.toLowerCase();
  if (seg && VALID_TABS.has(seg)) return seg as DashboardTab;
  const param = new URLSearchParams(window.location.search).get('tab')?.trim().toLowerCase();
  if (param && VALID_TABS.has(param)) return param as DashboardTab;
  return 'accounts';
}

function openExternalDashboard(targetTab?: string) {
  const slug = targetTab && VALID_TABS.has(targetTab) ? targetTab : 'accounts';
  const url = `${window.location.origin}/dashboard/${slug}`;
  const webkit = (window as unknown as {
    webkit?: { messageHandlers?: { asxClient?: { postMessage: (msg: unknown) => Promise<unknown> | void } } };
  }).webkit;
  const bridge = webkit?.messageHandlers?.asxClient;
  if (bridge) {
    Promise.resolve(bridge.postMessage({ action: 'openUrl', url })).catch(() => {
      window.open(url, '_blank', 'noopener,noreferrer');
    });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export function App() {
  const [online, setOnline] = useState(false);
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [disabledAccounts, setDisabledAccounts] = useState<Set<string>>(() => new Set());
  const [activeAccounts, setActiveAccounts] = useState<Set<string>>(() => new Set());
  const [summary, setSummary] = useState<V2StatsSummary | null>(null);
  const [accountTokens, setAccountTokens] = useState<AccountTokenMap | null>(null);
  const [settings, setSettings] = useState<V2Settings | null>(null);
  const [sessions, setSessions] = useState<SessionHit[] | null>(null);
  const [searchFailed, setSearchFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState('');
  const [tab, setTabState] = useState<DashboardTab>(tabFromLocation);
  const [chartHours, setChartHours] = useState<number>(48);
  const [chartEstimate, setChartEstimate] = useState<'none' | 'linear' | 'work' | 'simple' | 'text'>('none');
  const [chartRev, setChartRev] = useState(0);
  const [chartStatus, setChartStatus] = useState<'loading' | 'ready' | 'empty'>('loading');
  const [usageUpdating, setUsageUpdating] = useState(false);
  const [nextAt, setNextAt] = useState<number | null>(null);
  const updated = Math.max(0, ...rows.map((row) => row.fetchedAt ?? 0));
  const polling = useRef(false);

  const navigateTab = useCallback((next: string) => {
    const valid: DashboardTab = VALID_TABS.has(next) ? (next as DashboardTab) : 'accounts';
    setTabState(valid);
    const targetPath = `/dashboard/${valid}`;
    if (window.location.pathname !== targetPath || window.location.search) {
      window.history.pushState({ tab: valid }, '', targetPath);
    }
  }, []);

  useEffect(() => {
    // Normalize initial /dashboard/ or ?tab=... into canonical /dashboard/<tab> path
    const initial = tabFromLocation();
    const canonical = `/dashboard/${initial}`;
    if (window.location.pathname !== canonical || window.location.search) {
      window.history.replaceState({ tab: initial }, '', canonical);
    }
    const onPopState = () => setTabState(tabFromLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const pollAll = useCallback(async (force = false) => {
    if (polling.current) return;
    polling.current = true;
    setUsageUpdating(true);
    try {
      const [uRes, sRes, stRes, tokRes] = await Promise.all([
        fetch(`/api/usage${force ? '?refresh=1' : '?cached=1'}`).catch(() => null),
        fetch('/api/settings').catch(() => null),
        fetch('/api/stats/summary?days=30').catch(() => null),
        fetch('/api/stats/tokens').catch(() => null),
      ]);

      setOnline(Boolean(uRes?.ok));
      let order: string[] = [];
      if (sRes?.ok) {
        const cfg = (await sRes.json()) as V2Settings;
        setSettings(cfg);
        order = cfg.dashboard?.accountOrder ?? [];
      }

      if (uRes?.ok) {
        setNextAt(Number(uRes.headers.get('x-usage-next-refresh-at')) || null);
        const raw = (await uRes.json()) as V2UsageApiRow[];
        setActiveAccounts(new Set(raw.filter((r) => r.busy).map((r) => r.accountName)));
        setDisabledAccounts(new Set(raw.filter((r) => r.disabled).map((r) => r.accountName)));
        const mapped = sortByOrder(raw.map(toUsageRow), order);
        setRows(mapped);
      }

      if (stRes?.ok) {
        setSummary((await stRes.json()) as V2StatsSummary);
      }
      if (tokRes?.ok) {
        const t = (await tokRes.json()) as AccountTokens;
        if (t?.windows) setAccountTokens(pivotAccountTokens(t));
      }
    } finally {
      polling.current = false;
      setUsageUpdating(false);
    }
  }, []);

  const { pollNow } = useUsagePoll(pollAll);

  useEffect(() => {
    window.__asxRefresh = () => {
      pollNow(false);
    };
    return () => {
      delete window.__asxRefresh;
    };
  }, [pollNow]);

  const searchTerm = query.trim();

  useEffect(() => {
    if (tab !== 'sessions') return;
    const controller = new AbortController();
    const { signal } = controller;
    setSearchFailed(false);
    setSessions(null);
    const timer = setTimeout(async () => {
      const params = new URLSearchParams({ limit: '40' });
      if (searchTerm) params.set('q', searchTerm);
      try {
        const res = await fetch(`/api/sessions?${params}`, { signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!signal.aborted) setSessions(data.sessions);
      } catch {
        if (!signal.aborted) setSearchFailed(true);
      }
    }, searchTerm ? 180 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [tab, searchTerm, retry]);

  const stats = useMemo(() => {
    const daily = summary?.daily ?? [];
    const todayKey = new Date().toLocaleDateString('en-CA');
    const today = daily.find((d) => d.day === todayKey);
    const tok = (d?: { inputTokens?: number; outputTokens?: number }) =>
      (d?.inputTokens || 0) + (d?.outputTokens || 0);
    return {
      requests30d: summary?.totals?.requests ?? 0,
      tokens30d: tok(summary?.totals),
      requestsToday: today?.requests ?? 0,
      tokensToday: tok(today),
      requestSeries: daily.map((d) => d.requests),
      tokenSeries: daily.map((d) => tok(d)),
    };
  }, [summary]);

  async function saveSettingsPatch(patch: V2SettingsPatch) {
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error((data && typeof data.error === 'string' && data.error) || `Failed to save settings (HTTP ${res.status})`);
    }
    if (data) setSettings(data as V2Settings);
  }

  function onReorderAccounts(names: string[]) {
    setRows((prev) => sortByOrder(prev, names));
    void saveSettingsPatch({ dashboard: { accountOrder: names } });
  }

  function toggleMenubarAccount(name: string, checked: boolean) {
    const all = rows.map((r) => r.accountName);
    const current = settings?.menubar?.accounts ?? all;
    const next = checked
      ? [...new Set([...current, name])]
      : current.filter((n) => n !== name);
    const normalized = next.length === all.length ? null : next;
    void saveSettingsPatch({ menubar: { accounts: normalized } });
  }

  const chartSrc = useMemo(() => {
    const params = new URLSearchParams({
      hours: String(chartHours),
      cols: '104',
      rows: '15',
      t: `${updated}_${chartRev}`,
    });
    if (chartEstimate !== 'none') params.set('estimate', chartEstimate);
    return `/api/usage/chart.png?${params.toString()}`;
  }, [chartHours, chartEstimate, updated, chartRev]);

  useEffect(() => {
    if (!inMenuBar && tab === 'accounts' && online) setChartStatus('loading');
  }, [chartSrc, tab, online]);

  const navItems = [
    { id: 'accounts', label: 'Accounts', icon: UsersIcon, badge: rows.length },
    { id: 'sessions', label: 'Sessions', icon: SearchIcon },
    { id: 'automations', label: 'Automations', icon: CalendarClockIcon },
    { id: 'settings', label: 'Settings', icon: SettingsIcon },
  ] as const;

  return (
    <div className="flex h-full bg-background text-foreground">
      {/* Wide-mode LNB (web dashboard >= 768px; hidden in menubar popover) */}
      <aside className="hidden md:flex w-56 shrink-0 flex-col border-r border-border bg-card/60">
        <div className="flex items-center gap-2 border-b border-border px-4 py-3.5">
          <TerminalIcon className="size-4 text-primary" />
          <span className="text-[13px] font-semibold tracking-tight text-foreground">ASX</span>
          <span className="ml-auto rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ~/.asx
          </span>
        </div>

        <nav className="flex flex-1 flex-col gap-1 p-2.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <a
                key={item.id}
                href={`/dashboard/${item.id}`}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  navigateTab(item.id);
                }}
                className={`flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                  active
                    ? 'bg-accent font-medium text-accent-foreground'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                <Icon className="size-3.5 shrink-0" />
                <span className="flex-1">{item.label}</span>
                {'badge' in item && item.badge !== undefined ? (
                  <span className="rounded-full bg-muted px-1.5 py-px text-[10px] tabular-nums text-muted-foreground">
                    {item.badge}
                  </span>
                ) : null}
              </a>
            );
          })}
        </nav>

        <div className="flex flex-col gap-1.5 border-t border-border px-3.5 py-3 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1.5" data-online={online ? 'true' : 'false'}>
            <i className={`size-1.5 rounded-full ${online ? 'bg-ok' : 'bg-danger'}`} />
            {online ? 'Daemon Online' : 'Daemon Offline'}
          </span>
          <button
            type="button"
            className="flex cursor-pointer items-center gap-1.5 text-left tabular-nums transition-colors hover:text-foreground"
            title="Refresh usage now"
            disabled={usageUpdating}
            onClick={() => pollNow(true)}
          >
            <RefreshCwIcon className={`size-3 ${usageUpdating ? 'animate-spin' : ''}`} />
            {usageUpdating ? 'updating usage…' : <RefreshCountdown nextAt={online ? nextAt : null} updated={updated} />}
          </button>
        </div>
      </aside>

      {/* Main Column: compact in menubar, center-aligned max-width content in wide web dashboard */}
      <div className="flex min-w-0 flex-1 flex-col">
        <Tabs value={tab} onValueChange={navigateTab} className="flex min-h-0 flex-1 flex-col gap-0">
          {/* Compact top tab bar (menubar / narrow viewport only) */}
          <div className="shrink-0 border-b border-border bg-background px-2.5 py-1.5 md:hidden">
            <TabsList data-testid="tab-bar" className="grid w-full grid-cols-4">
              <TabsTrigger value="accounts" className="px-1">Accounts</TabsTrigger>
              <TabsTrigger value="sessions" className="px-1">Sessions</TabsTrigger>
              <TabsTrigger value="automations" className="px-1">Auto</TabsTrigger>
              <TabsTrigger value="settings" className="px-1">Settings</TabsTrigger>
            </TabsList>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto flex w-full max-w-4xl flex-col md:px-6 md:py-5">
              {/* Wide-mode section header */}
              <div className="hidden md:flex items-center justify-between pb-3">
                <h1 className="text-[16px] font-semibold tracking-tight text-foreground capitalize">
                  {tab}
                </h1>
              </div>

              {tab === 'accounts' ? (
                <>
                  {/* Wide web dashboard usage chart above accounts */}
                  {!inMenuBar && online && rows.length > 0 ? (
                    <div className="hidden md:flex flex-col gap-2 mb-3 compact-row p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-muted-foreground">Usage Chart</span>
                        <div className="flex items-center gap-1.5">
                          <div className="flex items-center rounded-md border border-border bg-background/60 p-0.5 text-[10px]">
                            {[9, 24, 48, 168].map((h) => (
                              <button
                                key={h}
                                type="button"
                                onClick={() => setChartHours(h)}
                                className={`rounded px-1.5 py-0.5 transition-colors ${
                                  chartHours === h
                                    ? 'bg-primary text-primary-foreground font-medium'
                                    : 'text-muted-foreground hover:text-foreground'
                                }`}
                              >
                                {h === 168 ? '7d' : `${h}h`}
                              </button>
                            ))}
                          </div>
                          <div className="flex items-center rounded-md border border-border bg-background/60 p-0.5 text-[10px]">
                            {([
                              ['none', 'Est Off'],
                              ['linear', 'Linear'],
                              ['work', 'Work 10-19'],
                              ['simple', 'Simple'],
                              ['text', 'Text'],
                            ] as const).map(([val, label]) => (
                              <button
                                key={val}
                                type="button"
                                onClick={() => setChartEstimate(val)}
                                className={`rounded px-1.5 py-0.5 transition-colors ${
                                  chartEstimate === val
                                    ? 'bg-primary text-primary-foreground font-medium'
                                    : 'text-muted-foreground hover:text-foreground'
                                }`}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            title="Refresh chart"
                            onClick={() => setChartRev((n) => n + 1)}
                          >
                            <RefreshCwIcon className="size-3" />
                          </Button>
                        </div>
                      </div>
                      <div className="relative overflow-hidden rounded-md bg-[#11141b]">
                        {chartStatus === 'empty' ? (
                          <div className="py-8 text-center text-[11px] text-muted-foreground">
                            No quota history in this range yet.
                          </div>
                        ) : (
                          <img
                            src={chartSrc}
                            alt="Usage chart"
                            className="block w-full h-auto"
                            onLoad={() => setChartStatus('ready')}
                            onError={() => setChartStatus('empty')}
                          />
                        )}
                      </div>
                    </div>
                  ) : null}

                  <div
                    data-testid="stats-grid"
                    className="grid shrink-0 grid-cols-2 gap-1.5 border-b border-border px-3 py-2 md:mb-3 md:gap-2.5 md:border-0 md:px-0 md:py-0"
                  >
                    <StatCard
                      label="Requests"
                      summary={`30d ${formatCompactCount(stats.requests30d)}`}
                      value={formatCompactCount(stats.requestsToday)}
                      sub="today"
                      color="var(--chart-requests)"
                      series={stats.requestSeries}
                    />
                    <StatCard
                      label="Tokens"
                      summary={`30d ${formatCompactCount(stats.tokens30d)}`}
                      value={formatCompactCount(stats.tokensToday)}
                      sub="today"
                      color="var(--chart-tokens)"
                      series={stats.tokenSeries}
                    />
                  </div>
                </>
              ) : null}

              {tab === 'sessions' ? (
                <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 text-[11px] md:mb-3 md:h-auto md:border-0 md:px-0">
                  <label className="flex h-[22px] min-w-0 flex-1 items-center gap-1 rounded-[5px] border border-input bg-control px-1.5 transition-shadow focus-within:border-primary focus-within:ring-[3px] focus-within:ring-ring md:h-8 md:px-2.5">
                    <SearchIcon className="size-3 shrink-0 text-muted-foreground md:size-3.5" />
                    <input
                      className="h-full w-full border-0 bg-transparent px-0 text-[11px] text-foreground outline-none placeholder:text-faint md:text-[12px]"
                      aria-label="Search sessions"
                      placeholder="Search sessions across all accounts"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {query ? (
                      <Button type="button" aria-label="Clear search" variant="ghost" size="xs" className="h-4 px-1 text-muted-foreground" onClick={() => setQuery('')}>
                        ×
                      </Button>
                    ) : null}
                  </label>
                </div>
              ) : null}

              <div className="px-3 py-1.5 md:px-0 md:py-0">
                <TabsContent value="accounts" className="mt-0 flex flex-col gap-1.5 md:gap-2">
                  {!online && !rows.length ? (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>ASX Daemon offline</EmptyTitle>
                        <EmptyDescription>Run asx service install or asx start.</EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  ) : !rows.length ? (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>No accounts configured</EmptyTitle>
                        <EmptyDescription>Run asx login claude &lt;name&gt; to add a profile.</EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  ) : (
                    <AccountList rows={rows} activeAccounts={activeAccounts} tokens={accountTokens} onReorder={onReorderAccounts} />
                  )}
                </TabsContent>

                <TabsContent value="sessions" className="mt-0 flex flex-col gap-1.5 md:gap-2">
                  {searchFailed ? (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>Could not load sessions</EmptyTitle>
                        <Button type="button" variant="ghost" onClick={() => setRetry((n) => n + 1)}>Retry</Button>
                      </EmptyHeader>
                    </Empty>
                  ) : sessions === null ? (
                    <p role="status" className="py-4 text-center text-[12px] text-muted-foreground">Searching…</p>
                  ) : sessions.length === 0 ? (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>No matching sessions</EmptyTitle>
                        <EmptyDescription>{searchTerm ? 'Try another keyword.' : 'Claude, Codex and Grok transcripts appear here automatically.'}</EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  ) : (
                    sessions.map((s) => (
                      <div key={`${s.accountName}:${s.sessionId}`} className="compact-row">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <ProviderIcon provider={s.provider} size={12} />
                            <span className="truncate text-[12px] font-semibold text-foreground">{s.accountName}</span>
                            {s.projectName ? <span className="truncate text-[10px] text-muted-foreground">· {s.projectName}</span> : null}
                          </div>
                          <code className="shrink-0 text-[10px] text-faint">{s.sessionId.slice(0, 8)}</code>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">
                          {s.snippet || s.title || s.firstPrompt}
                        </p>
                      </div>
                    ))
                  )}
                </TabsContent>

                <TabsContent value="automations" className="mt-0 flex flex-col gap-2 py-1 md:py-0">
                  {settings?.automations ? (
                    <AutomationsPanel
                      online={online}
                      compact={inMenuBar}
                      accounts={rows
                        .filter((r) => !disabledAccounts.has(r.accountName))
                        .map((r) => ({ accountName: r.accountName, provider: r.provider }))}
                      automations={settings.automations}
                      onUpdateAutomations={(patch) => saveSettingsPatch({ automations: patch })}
                      onOpenDashboard={inMenuBar ? () => openExternalDashboard('automations') : undefined}
                    />
                  ) : (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>{online ? 'Loading automations' : 'ASX Daemon offline'}</EmptyTitle>
                      </EmptyHeader>
                    </Empty>
                  )}
                </TabsContent>

                <TabsContent value="settings" className="mt-0 flex flex-col gap-2.5 py-1 md:py-0">
                  {settings ? (
                    <>
                      <div className="compact-row flex items-center justify-between">
                        <div>
                          <div className="text-[12px] font-medium text-foreground">Share non-secret settings</div>
                          <div className="text-[10px] text-muted-foreground">Symlink settings &amp; skills (history stays isolated)</div>
                        </div>
                        <Switch
                          checked={settings.shareSettings}
                          onCheckedChange={(checked) => void saveSettingsPatch({ shareSettings: checked })}
                        />
                      </div>
                      <div className="compact-row">
                        <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">Menu bar accounts</div>
                        {rows.length === 0 ? (
                          <div className="text-[11px] text-faint">No accounts registered.</div>
                        ) : (
                          <div className="flex flex-col gap-1.5">
                            {rows.map((r) => {
                              const shown =
                                settings.menubar.accounts == null || settings.menubar.accounts.includes(r.accountName);
                              return (
                                <label key={r.accountName} className="flex items-center justify-between text-[12px]">
                                  <span className="flex items-center gap-1.5">
                                    <ProviderIcon provider={r.provider} size={12} />
                                    {r.accountName}
                                  </span>
                                  <Switch
                                    checked={shown}
                                    onCheckedChange={(checked) => toggleMenubarAccount(r.accountName, checked)}
                                  />
                                </label>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </>
                  ) : (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>{online ? 'Loading settings' : 'ASX Daemon offline'}</EmptyTitle>
                      </EmptyHeader>
                    </Empty>
                  )}
                </TabsContent>
              </div>
            </div>
          </div>
        </Tabs>

        {/* Compact footer (menubar / narrow viewport only) */}
        <footer className="flex shrink-0 items-center justify-between border-t border-border px-3 py-2 text-[11px] text-muted-foreground md:hidden">
          <span id="gw-status" className="flex items-center gap-1.5" data-online={online ? 'true' : 'false'}>
            <i className={`size-1.5 rounded-full ${online ? 'bg-ok' : 'bg-danger'}`} />
            {online ? 'Online' : 'Offline'}
          </span>
          {tab !== 'accounts' && inMenuBar ? (
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 font-medium text-primary transition-colors hover:underline"
              onClick={() => openExternalDashboard(tab)}
            >
              Open Dashboard
              <ExternalLinkIcon className="size-3" />
            </button>
          ) : (
            <button
              type="button"
              className="cursor-pointer tabular-nums transition-colors hover:text-foreground"
              data-testid="usage-refresh-in"
              data-updating={usageUpdating ? 'true' : 'false'}
              title="Refresh usage now"
              disabled={usageUpdating}
              onClick={() => pollNow(true)}
            >
              {usageUpdating ? 'updating usage…' : <RefreshCountdown nextAt={online ? nextAt : null} updated={updated} />}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

// Keep the one-second countdown from re-rendering all account cards and session rows.
function RefreshCountdown({ nextAt, updated }: { nextAt: number | null; updated: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const stamp = updated ? new Date(updated).toTimeString().slice(0, 8) : '';
  const next = !nextAt ? 'refresh' : nextAt <= now ? 'refresh due' : 'next ' + formatRefreshIn(nextAt - now);
  return <>{stamp && `Updated ${stamp} · `}{next}</>;
}

function StatCard({
  label,
  summary,
  value,
  sub,
  color,
  series,
}: {
  label: string;
  summary?: string;
  value: string;
  sub?: string;
  color?: string;
  series?: number[];
}) {
  return (
    <div className="compact-row min-h-[56px] min-w-0 px-2.5 py-1.5 md:flex md:min-h-0 md:items-center md:justify-between md:gap-3 md:py-1">
      <div className="flex min-w-0 items-baseline justify-between gap-1 whitespace-nowrap text-[10px] font-medium text-muted-foreground md:flex-1 md:items-center md:gap-2">
        <span>{label}</span>
        <span className="hidden md:inline-flex md:items-baseline md:gap-1">
          <span className="text-[12px] font-semibold leading-none tabular-nums text-foreground">{value}</span>
          {sub ? <span className="text-[10px] text-muted-foreground">{sub}</span> : null}
        </span>
        {summary && (
          <span className="truncate text-[9px] font-normal tabular-nums md:text-[10px]" title={summary}>
            {summary}
          </span>
        )}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5 whitespace-nowrap md:hidden">
        <span className="text-[15px] font-semibold leading-none tabular-nums text-foreground">{value}</span>
        {sub ? <span className="text-[10px] text-muted-foreground">{sub}</span> : null}
      </div>
      {series && color ? (
        <Sparkline values={series} color={color} className="mt-1 h-5 w-full md:mt-0 md:h-3.5 md:w-24 md:shrink-0" />
      ) : null}
    </div>
  );
}

export default App;
