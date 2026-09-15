import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCwIcon, SearchIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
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
import { filterModelGroups } from '@/lib/search';

export function App() {
  const [online, setOnline] = useState(false);
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [groups, setGroups] = useState<DashboardModelGroup[]>([]);
  const [policy, setPolicy] = useState<RoutePriorityPolicy>({ enabled: true, families: {}, models: {} });
  const [familyLabels, setFamilyLabels] = useState<Record<string, string>>({});
  const [tab, setTab] = useState('accounts');
  const [query, setQuery] = useState('');
  const [familiesOpen, setFamiliesOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const ok = await fetchHealth();
    setOnline(ok);
    if (!ok) {
      setError('Gateway unreachable. Start Docker, then asx start.');
      return;
    }
    setError(null);
    try {
      const [usage, models] = await Promise.all([fetchUsage(), fetchModelGroups()]);
      setRows(usage);
      setGroups(models.groups);
      setPolicy(models.policy);
      setFamilyLabels(models.families);
    } catch (e) {
      console.error(e);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(id);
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

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header className="flex shrink-0 items-center justify-between border-b border-border bg-card px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <div className="flex size-[22px] items-center justify-center rounded bg-primary text-[12px] font-bold text-primary-foreground">A</div>
          <h1 className="text-[13px] font-semibold tracking-wide">ASX Gateway</h1>
        </div>
        <div className="flex items-center gap-2">
          <Badge
            id="gw-status"
            variant={online ? 'secondary' : 'destructive'}
            className={online ? 'border-green-800 bg-green-950 text-green-400' : ''}
            data-online={online ? 'true' : 'false'}
          >
            <i className={`size-1.5 rounded-full ${online ? 'bg-green-400' : 'bg-red-400'}`} />
            {online ? 'Online' : 'Offline'}
          </Badge>
          <Button type="button" variant="ghost" size="icon-xs" onClick={() => void refresh()} title="Reload">
            <RefreshCwIcon />
          </Button>
        </div>
      </header>

      <div className="grid shrink-0 grid-cols-4 gap-1.5 border-b border-border bg-[#161616] px-3 py-1.5 text-center">
        <Kpi label="REQS" value={String(totalReqs)} />
        <Kpi label="TOKENS" value="—" />
        <Kpi label="ACCOUNTS" value={String(rows.length)} />
        <Kpi label="MODELS" value={String(groups.length)} />
      </div>

      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList className="w-full shrink-0 justify-start rounded-none border-b border-border bg-background px-3">
          <TabsTrigger value="accounts">Accounts</TabsTrigger>
          <TabsTrigger value="models">Virtual Models</TabsTrigger>
        </TabsList>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          <TabsContent value="accounts" className="mt-0 flex flex-col gap-1.5">
            {error ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>Gateway unreachable</EmptyTitle>
                  <EmptyDescription>{error}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : !rows.length ? (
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
          <TabsContent value="models" className="mt-0 flex flex-col gap-2">
            <div className="flex items-center gap-2.5 text-[11px] text-muted-foreground">
              <label className="flex items-center gap-1.5 text-foreground">
                <Switch
                  id="prio-enabled"
                  checked={!!policy.enabled}
                  onCheckedChange={(checked) => void persistPolicy({ ...policy, enabled: checked })}
                />
                Backend priority
              </label>
              <Button type="button" size="xs" variant="outline" className="h-6" onClick={() => setFamiliesOpen((v) => !v)}>
                Families
              </Button>
            </div>
            {familiesOpen ? (
              <FamiliesPanel policy={policy} familyLabels={familyLabels} onChange={(next) => void persistPolicy(next)} />
            ) : null}
            <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-background pb-2">
              <SearchIcon className="size-3.5 text-muted-foreground" />
              <Input
                id="model-search"
                className="h-7 text-xs"
                placeholder="Search models, accounts, providers"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search virtual models"
                autoComplete="off"
                spellCheck={false}
              />
              {query ? (
                <Button type="button" variant="ghost" size="xs" onClick={() => setQuery('')} title="Clear">×</Button>
              ) : null}
              <span className="shrink-0 text-[10px] text-muted-foreground">
                {groups.length ? (query.trim() ? `${matched.length} / ${groups.length}` : String(groups.length)) : ''}
              </span>
            </div>
            {!matched.length ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>No matching models found</EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : (
              matched.map((g) => <ModelCard key={g.modelId} group={g} onPrefer={onPrefer} />)
            )}
          </TabsContent>
        </div>
      </Tabs>

      <footer className="flex shrink-0 items-center justify-between border-t border-border bg-card px-3.5 py-2 text-[11px] text-muted-foreground">
        <span>asx &lt;harness&gt;</span>
        <span>pace from quota windows</span>
      </footer>
    </div>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <Card className="gap-0 py-1">
      <CardContent className="px-1 py-0.5">
        <span className="block text-[10px] text-muted-foreground">{label}</span>
        <strong className="text-[13px] text-primary">{value}</strong>
      </CardContent>
    </Card>
  );
}
