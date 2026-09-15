import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCwIcon, SearchIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AccountCard } from '@/components/AccountCard';
import { FamiliesPanel } from '@/components/FamiliesPanel';
import { ModelCard } from '@/components/ModelCard';
import {
  fetchHealth,
  fetchModelGroups,
  fetchUsage,
  preferBackend,
  saveRoutePriority,
  type DashboardModelGroup,
  type RoutePriorityPolicy,
  type UsageRow,
} from '@/lib/api';
import { setModelEnabled, toggleModelBackend } from '@/lib/priority';
import { loadSnapshot, saveSnapshot } from '@/lib/snapshot';
import { filterModelGroups } from '@/lib/search';
import { formatCompactCount } from '@/lib/utils';

const emptyPolicy: RoutePriorityPolicy = { enabled: true, families: {}, models: {}, catalog: {} };

export function App() {
  const [cached] = useState(loadSnapshot);
  const [online, setOnline] = useState(false);
  const [rows, setRows] = useState<UsageRow[]>(cached?.rows ?? []);
  const [groups, setGroups] = useState<DashboardModelGroup[]>(cached?.groups ?? []);
  const [policy, setPolicy] = useState<RoutePriorityPolicy>(cached?.policy ?? emptyPolicy);
  const [familyLabels, setFamilyLabels] = useState<Record<string, string>>(cached?.familyLabels ?? {});
  const [tab, setTab] = useState('accounts');
  const [query, setQuery] = useState('');
  const [familiesOpen, setFamiliesOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [booting, setBooting] = useState(!cached);

  const refresh = useCallback(async (force = false) => {
    const ok = await fetchHealth();
    setOnline(ok);
    if (!ok) {
      setError('Gateway unreachable. Start Docker, then asx start.');
      setBooting(false);
      return;
    }
    setError(null);
    const usageP = fetchUsage(force).then((usage) => {
      setRows(usage);
      return usage;
    });
    const modelsP = fetchModelGroups(force).then((models) => {
      setGroups(models.groups);
      setPolicy(models.policy);
      setFamilyLabels(models.families);
      return models;
    });
    try {
      const [usage, models] = await Promise.all([usageP, modelsP]);
      saveSnapshot({
        rows: usage,
        groups: models.groups,
        policy: models.policy,
        familyLabels: models.families,
      });
    } catch (e) {
      console.error(e);
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void refresh(false);
    const id = setInterval(() => void refresh(false), 30_000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    window.__asxRefresh = () => { void refresh(false); };
    return () => { delete window.__asxRefresh; };
  }, [refresh]);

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
  const totalReqs = rows.reduce((n, r) => n + (r.requestCount || 0), 0);
  const totalTokens = rows.reduce((n, r) => n + (r.totalTokens || 0), 0);

  async function persistPolicy(next: RoutePriorityPolicy) {
    const saved = await saveRoutePriority(next);
    setPolicy(saved);
    const models = await fetchModelGroups();
    setGroups(models.groups);
    setPolicy(models.policy);
    setFamilyLabels(models.families);
  }

  async function onPrefer(modelId: string, provider: string) {
    const next = await preferBackend(modelId, provider);
    if (next) setPolicy(next);
    const models = await fetchModelGroups();
    setGroups(models.groups);
    setPolicy(models.policy);
    setFamilyLabels(models.families);
  }

  function onToggle(modelId: string, provider: string, family?: string) {
    void persistPolicy(toggleModelBackend(policy, modelId, provider, family));
  }

  function onEnabledChange(modelId: string, enabled: boolean) {
    void persistPolicy(setModelEnabled(policy, modelId, enabled));
  }

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header className="flex shrink-0 items-center justify-between border-b border-border bg-card px-3.5 py-1.5">
        <div className="flex items-center gap-2">
          <div className="flex size-[22px] items-center justify-center rounded bg-primary text-[12px] font-bold text-primary-foreground">A</div>
          <h1 className="text-[13px] font-semibold tracking-wide">ASX Gateway</h1>
        </div>
        <div className="flex items-center gap-2">
          <Badge
            id="gw-status"
            variant={online ? 'secondary' : 'destructive'}
            className={online ? 'rounded-full border-[#166534] bg-[#052e16] text-[#22c55e]' : 'rounded-full'}
            data-online={online ? 'true' : 'false'}
          >
            <i className={`size-1.5 rounded-full ${online ? 'bg-green-400' : 'bg-red-400'}`} />
            {online ? 'Online' : 'Offline'}
          </Badge>
          <Button type="button" variant="ghost" size="icon-xs" onClick={() => void refresh(true)} title="Reload">
            <RefreshCwIcon />
          </Button>
        </div>
      </header>

      <div data-testid="stats-bar" className="flex h-[42px] shrink-0 items-center justify-between gap-3 border-b border-border bg-[#161616] px-3 text-[10px]">
        <Kpi label="REQS" value={formatCompactCount(totalReqs)} />
        <Kpi label="TOKENS" value={formatCompactCount(totalTokens)} />
        <Kpi label="ACCOUNTS" value={String(rows.length)} />
        <Kpi label="MODELS" value={String(groups.length)} />
      </div>

      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList data-testid="tab-bar" className="flex h-[42px] w-full shrink-0 rounded-none border-b border-border bg-background p-0">
          <TabsTrigger value="accounts" className="h-full flex-1 rounded-none py-0">Accounts</TabsTrigger>
          <TabsTrigger value="models" className="h-full flex-1 rounded-none py-0">Virtual Models</TabsTrigger>
        </TabsList>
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
                aria-label="Search virtual models"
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
              rows.map((row) => <AccountCard key={row.accountName} row={row} />)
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
        </div>
      </Tabs>

      <footer className="flex shrink-0 items-center justify-between border-t border-border bg-card px-3.5 py-1 text-[11px] text-muted-foreground">
        <span>asx &lt;harness&gt;</span>
        <span>pace from quota windows</span>
      </footer>
    </div>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1">
      <span className="text-muted-foreground">{label}</span>
      <strong className="text-[12px] font-semibold text-[#60a5fa]">{value}</strong>
    </div>
  );
}
