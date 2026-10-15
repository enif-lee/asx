import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SearchIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AccountList } from '@/components/AccountList';
import { FamiliesPanel } from '@/components/FamiliesPanel';
import { ModelCard } from '@/components/ModelCard';
import { SettingsPanel, mergeSettings, type SettingsPatch } from '@/components/SettingsPanel';
import { GatewayConnection } from '@/components/GatewayConnection';
import { Sparkline } from '@/components/Sparkline';
import {
  fetchAccountTokens,
  fetchActiveAccounts,
  fetchHealth,
  fetchModelGroups,
  fetchSettings,
  fetchStatsSummary,
  fetchUsage,
  preferBackend,
  saveRoutePriority,
  saveSettings,
  type DashboardModelGroup,
  type GatewaySettings,
  type RoutePriorityPolicy,
  type StatsSummary,
  type TokenWindow,
  type UsageRow,
} from '@/lib/api';
import { setModelEnabled, toggleModelBackend } from '@/lib/priority';
import { sortByAccountOrder } from '../../src/gateway/account-order.js';
import { loadSnapshot, saveSnapshot, type DashboardSnapshot } from '@/lib/snapshot';
import { filterModelGroups } from '@/lib/search';
import { useUsagePoll } from '@/lib/useUsagePoll';
import { formatCompactCount } from '@/lib/utils';

const ACTIVE_ACCOUNTS_POLL_MS = 2_000;
const emptyPolicy: RoutePriorityPolicy = { enabled: true, families: {}, models: {}, catalog: {} };

export function App() {
  const [cached] = useState(loadSnapshot);
  const [online, setOnline] = useState(false);
  const [rows, setRows] = useState<UsageRow[]>(cached?.rows ?? []);
  const [summary, setSummary] = useState<StatsSummary | null>(null);
  const [groups, setGroups] = useState<DashboardModelGroup[]>(cached?.groups ?? []);
  const [policy, setPolicy] = useState<RoutePriorityPolicy>(cached?.policy ?? emptyPolicy);
  const [familyLabels, setFamilyLabels] = useState<Record<string, string>>(cached?.familyLabels ?? {});
  const [tab, setTab] = useState('accounts');
  const [query, setQuery] = useState('');
  const [familiesOpen, setFamiliesOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [booting, setBooting] = useState(!cached);
  // The server's own next-refresh time (epoch ms); every countdown follows it.
  const [usageRefreshAt, setUsageRefreshAt] = useState<number | null>(null);
  const [usageUpdating, setUsageUpdating] = useState(false);
  const [, setTick] = useState(0);
  const [activeAccounts, setActiveAccounts] = useState<Set<string>>(() => new Set());
  const [accountTokens, setAccountTokens] = useState<Record<string, { '5h'?: TokenWindow; daily?: TokenWindow; weekly?: TokenWindow }> | null>(null);
  const [settings, setSettings] = useState<GatewaySettings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const snapRef = useRef<DashboardSnapshot>({
    rows: cached?.rows ?? [],
    groups: cached?.groups ?? [],
    policy: cached?.policy ?? emptyPolicy,
    familyLabels: cached?.familyLabels ?? {},
  });
  // Account reorder saves in flight, and when the last one settled (ms epoch).
  const reorder = useRef({ pending: 0, settledAt: 0 });

  const remember = useCallback((patch: Partial<DashboardSnapshot>) => {
    snapRef.current = { ...snapRef.current, ...patch };
    saveSnapshot(snapRef.current);
  }, []);

  const pollUsage = useCallback(async (force = false) => {
    const ok = await fetchHealth();
    setOnline(ok);
    if (!ok) {
      setError('Gateway unreachable. Start Docker, then asx start.');
      setBooting(false);
      return;
    }
    setError(null);
    setUsageUpdating(true);
    const startedAt = Date.now();
    try {
      const usage = await fetchUsage(force);
      // A poll that started before a drag returns the old order; keep the dragged one.
      const next = reorder.current.pending > 0 || reorder.current.settledAt >= startedAt
        ? sortByAccountOrder(usage.rows, snapRef.current.rows.map((r) => r.accountName))
        : usage.rows;
      setRows(next);
      setUsageRefreshAt(usage.usageRefreshAt);
      remember({ rows: next });
    } catch (e) {
      console.error(e);
    } finally {
      setUsageUpdating(false);
      setBooting(false);
    }
  }, [remember]);

  // In-flight requests last seconds, so this polls far faster than usage.
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (document.hidden) return;
      const next = await fetchActiveAccounts();
      if (!alive) return;
      setActiveAccounts((prev) => (prev.size === next.size && [...next].every((a) => prev.has(a)) ? prev : next));
    };
    void tick();
    const timer = setInterval(() => void tick(), ACTIVE_ACCOUNTS_POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  // Token rollups (cache hit, in/out) per account; slow-moving, 30s is plenty.
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (document.hidden) return;
      const t = await fetchAccountTokens();
      if (!alive || !t) return;
      setAccountTokens((prev) => {
        const next = { '5h': t.windows['5h'], daily: t.windows.daily, weekly: t.windows.weekly };
        if (prev && JSON.stringify(prev) === JSON.stringify(next)) return prev;
        return next;
      });
    };
    void tick();
    const timer = setInterval(() => void tick(), 30_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const refreshModels = useCallback(async () => {
    const ok = await fetchHealth();
    setOnline(ok);
    if (!ok) {
      setError('Gateway unreachable. Start Docker, then asx start.');
      setBooting(false);
      return;
    }
    setError(null);
    try {
      const models = await fetchModelGroups(false);
      setGroups(models.groups);
      setPolicy(models.policy);
      setFamilyLabels(models.families);
      void fetchStatsSummary(30).then(setSummary);
      remember({ groups: models.groups, policy: models.policy, familyLabels: models.families });
    } catch (e) {
      console.error(e);
    } finally {
      setBooting(false);
    }
  }, [remember]);

  const usagePoll = useUsagePoll(pollUsage);

  const loadSettings = useCallback(async () => {
    const s = await fetchSettings();
    if (s) setSettings(s);
    setSettingsError(s ? null : 'Could not load gateway settings.');
  }, []);

  // gateway.json can change on disk, so re-read whenever the tab opens.
  useEffect(() => {
    if (tab === 'settings') void loadSettings();
  }, [tab, loadSettings]);

  // Saves run one at a time; the UI updates first so quick toggles build on each other.
  const settingsQueue = useRef<Promise<unknown>>(Promise.resolve());
  function onSettingsChange(patch: SettingsPatch): Promise<unknown> {
    setSettings((prev) => (prev ? mergeSettings(prev, patch) : prev));
    settingsQueue.current = settingsQueue.current.then(() => saveSettings(patch)
      .then((s) => { setSettings(s); setSettingsError(null); })
      .catch((e) => { setSettingsError(String(e?.message || e)); void loadSettings(); }));
    return settingsQueue.current;
  }

  useEffect(() => {
    void refreshModels();
    const id = setInterval(() => void refreshModels(), 30_000);
    return () => clearInterval(id);
  }, [refreshModels]);

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    window.__asxRefresh = () => {
      void refreshModels();
      usagePoll.pollNow(false);
    };
    return () => { delete window.__asxRefresh; };
  }, [refreshModels, usagePoll.pollNow]);

  useEffect(() => {
    function onKey(ev: KeyboardEvent) {
      const tag = (ev.target as HTMLElement | null)?.tagName || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA';
      if (ev.key === 'Escape' && typing) {
        setQuery('');
        ev.preventDefault();
      }
      if (ev.key === '/' && !typing && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        setTab('models');
        ev.preventDefault();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const matched = useMemo(() => filterModelGroups(groups, query), [groups, query]);

  const stats = useMemo(() => {
    const daily = summary?.daily || [];
    const todayDay = new Date().toISOString().slice(0, 10);
    const today = daily.find((d) => d.day === todayDay);
    const tokens = (d?: { input?: number; output?: number }) => (d?.input || 0) + (d?.output || 0);
    return {
      requests30d: summary?.totals?.requests ?? rows.reduce((s, r) => s + (r.requestCount || 0), 0),
      tokens30d: summary?.totals ? tokens(summary.totals) : rows.reduce((s, r) => s + (r.totalTokens || 0), 0),
      requestsToday: today?.requests ?? 0,
      tokensToday: tokens(today),
      requestSeries: daily.map((d) => d.requests),
      tokenSeries: daily.map((d) => tokens(d)),
      accountsTotal: rows.length,
      accountsActive: rows.filter((r) => r.hasToken && !r.na).length,
      modelsTotal: groups.length,
      modelsActive: groups.filter((g) => g.enabled !== false).length,
    };
  }, [summary, rows, groups]);

  // The countdown follows the server's clock — the same value the CLI (usage
  // live) shows. Until the server reports one (fresh gateway, failed first
  // poll — e.g. right after `asx restart`), fall back to when this dashboard
  // will next poll, which is when it will learn the server time.
  const refreshRemaining = usageRefreshAt != null
    ? Math.max(0, usageRefreshAt - Date.now())
    : Math.max(0, usagePoll.nextAt - Date.now());

  async function persistPolicy(next: RoutePriorityPolicy) {
    const saved = await saveRoutePriority(next);
    setPolicy(saved);
    const models = await fetchModelGroups();
    setGroups(models.groups);
    setPolicy(models.policy);
    setFamilyLabels(models.families);
    remember({ groups: models.groups, policy: models.policy, familyLabels: models.families });
  }

  async function onPrefer(modelId: string, provider: string) {
    const next = await preferBackend(modelId, provider);
    if (next) setPolicy(next);
    const models = await fetchModelGroups();
    setGroups(models.groups);
    setPolicy(models.policy);
    setFamilyLabels(models.families);
    remember({ groups: models.groups, policy: models.policy, familyLabels: models.families });
  }

  function onReorderAccounts(names: string[]) {
    const next = sortByAccountOrder(rows, names);
    setRows(next);
    remember({ rows: next });
    reorder.current.pending += 1;
    void onSettingsChange({ dashboard: { accountOrder: names } }).finally(() => {
      reorder.current.pending -= 1;
      reorder.current.settledAt = Date.now();
    });
  }

  function onToggle(modelId: string, provider: string, family?: string) {
    void persistPolicy(toggleModelBackend(policy, modelId, provider, family));
  }

  function onEnabledChange(modelId: string, enabled: boolean) {
    void persistPolicy(setModelEnabled(policy, modelId, enabled));
  }

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-0">
        <div className="shrink-0 border-b border-border bg-background px-3 pb-1 pt-2">
          <TabsList data-testid="tab-bar" className="flex w-full justify-center">
            <TabsTrigger value="accounts">Accounts</TabsTrigger>
            <TabsTrigger value="models">Models</TabsTrigger>
            <TabsTrigger value="settings">Settings</TabsTrigger>
          </TabsList>
        </div>
        {tab === 'settings' ? null : (
        <div data-testid="stats-grid" className="grid shrink-0 grid-cols-2 gap-1.5 border-b border-border bg-[#161616] px-3 py-2">
          {tab === 'models' ? (
            <>
              <StatCard
                label="Accounts"
                value={String(stats.accountsTotal)}
                sub={`${stats.accountsActive} active`}
                color="#60a5fa"
              />
              <StatCard
                label="Models"
                value={String(stats.modelsTotal)}
                sub={`${stats.modelsActive} active`}
                color="#60a5fa"
              />
            </>
          ) : (
            <>
              <StatCard
                label="Requests · 30d"
                value={formatCompactCount(stats.requests30d)}
                sub={`${formatCompactCount(stats.requestsToday)} today`}
                color="#34d399"
                series={stats.requestSeries}
              />
              <StatCard
                label="Tokens · 30d"
                value={formatCompactCount(stats.tokens30d)}
                sub={`${formatCompactCount(stats.tokensToday)} today`}
                color="#fbbf24"
                series={stats.tokenSeries}
              />
            </>
          )}
        </div>
        )}
        {tab === 'models' ? (
          <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-3 text-[11px]">
            <label className="flex shrink-0 items-center gap-1.5 text-foreground">
              <Switch
                id="prio-enabled"
                checked={!!policy.enabled}
                onCheckedChange={(checked) => void persistPolicy({ ...policy, enabled: checked })}
              />
              Backend priority
            </label>
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 px-1.5" onClick={() => setFamiliesOpen((v) => !v)}>
              Families
            </Button>
            <label className="flex min-w-0 flex-1 items-center gap-1.5">
              <SearchIcon className="size-3 shrink-0 text-muted-foreground" />
              <input
                id="model-search"
                className="h-6 w-full border-0 border-b border-[#2a2a2a] bg-transparent px-0 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
                placeholder="Search models, accounts, providers"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search models"
                autoComplete="off"
                spellCheck={false}
              />
              {query ? (
                <Button type="button" variant="ghost" size="xs" className="h-5 px-1" onClick={() => setQuery('')} title="Clear">×</Button>
              ) : null}
              <span className="shrink-0 text-[10px] text-muted-foreground">
                {groups.length ? (query.trim() ? `${matched.length} / ${groups.length}` : String(groups.length)) : ''}
              </span>
            </label>
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-1.5">
          <TabsContent value="accounts" className="mt-0 flex flex-col gap-1.5">
            {error && !rows.length ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>Gateway unreachable</EmptyTitle>
                  <EmptyDescription>{error}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : booting && !rows.length ? null : !rows.length ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>No accounts configured</EmptyTitle>
                  <EmptyDescription>Use asx login to add a vault profile.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <AccountList rows={rows} activeAccounts={activeAccounts} tokens={accountTokens} onReorder={onReorderAccounts} />
            )}
          </TabsContent>
          <TabsContent value="models" className="mt-0 flex flex-col gap-1.5">
            {familiesOpen ? (
              <FamiliesPanel policy={policy} familyLabels={familyLabels} onChange={(next) => void persistPolicy(next)} />
            ) : null}
            {booting && !matched.length ? null : !matched.length ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>No matching models found</EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : (
              matched.map((g) => (
                <ModelCard key={g.modelId} group={g} onToggle={onToggle} onPrefer={onPrefer} onEnabledChange={onEnabledChange} />
              ))
            )}
          </TabsContent>
          <TabsContent value="settings" className="mt-0 flex flex-col gap-3 py-1">
            <GatewayConnection />
            {settingsError ? <p className="py-1 text-[11px] text-red-400">{settingsError}</p> : null}
            {settings ? (
              <SettingsPanel settings={settings} rows={rows} onChange={onSettingsChange} />
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{online ? 'Loading settings' : 'Gateway unreachable'}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )}
          </TabsContent>
        </div>
      </Tabs>

      <footer className="flex shrink-0 items-center justify-between border-t border-border bg-card px-4 py-2.5 text-[11px] text-muted-foreground">
        <span
          id="gw-status"
          className="flex items-center gap-1.5"
          data-online={online ? 'true' : 'false'}
        >
          <i className={`size-1.5 rounded-full ${online ? 'bg-green-400' : 'bg-red-400'}`} />
          {online ? 'Online' : 'Offline'}
        </span>
        <button
          type="button"
          className="cursor-pointer tabular-nums transition-colors hover:text-foreground"
          data-testid="usage-refresh-in"
          data-updating={usageUpdating ? 'true' : 'false'}
          title="Refresh usage now"
          onClick={() => usagePoll.pollNow(true)}
        >
          {usageUpdating ? 'updating usage…' : refreshRemaining != null ? `usage refresh in ${formatRefreshIn(refreshRemaining)}` : 'refresh usage'}
        </button>
      </footer>
    </div>
  );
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

function StatCard({
  label,
  value,
  sub,
  color,
  series,
}: {
  label: string;
  value: string;
  sub?: string;
  color: string;
  series?: number[];
}) {
  return (
    <div className="min-h-[56px] rounded-md border border-border/60 bg-card/60 px-2.5 py-1.5">
      <div className="text-[9px] font-medium uppercase tracking-[0.08em] text-muted-foreground/70">
        {label}
      </div>
      <div className="mt-0.5 flex items-baseline gap-1.5">
        <span className="text-base font-semibold leading-none tabular-nums" style={{ color }}>
          {value}
        </span>
        {sub ? <span className="text-[9px] text-muted-foreground/80">{sub}</span> : null}
      </div>
      {series ? (
        <Sparkline values={series} color={color} className="mt-1 h-5 w-full" />
      ) : null}
    </div>
  );
}
