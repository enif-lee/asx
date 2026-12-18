import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { StackedBars } from './StackedBars';
import './admin.css';
import {
  AuthError,
  createKey,
  deleteKey,
  fetchOverview,
  fetchRequests,
  fetchSessions,
  keyLabel,
  revokeSession,
  storeAdminKey,
  storedAdminKey,
  updateKey,
  type Grouped,
  type KeyScope,
  type KeyView,
  type Overview,
  type RequestRow,
  type SessionRow,
} from './admin-api';

const fmt = (n: number) => n.toLocaleString('en-US');
const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
const ago = (ts?: number) => {
  if (!ts) return '—';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
const input = 'h-8 rounded-md border border-border bg-transparent px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-primary';

/** Every UTC day in the range, oldest first, so empty days still get a slot. */
function dayRange(days: number): string[] {
  const out: string[] = [];
  const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  for (let i = days - 1; i >= 0; i--) out.push(new Date(today - i * 86400_000).toISOString().slice(0, 10));
  return out;
}

export function AdminApp() {
  const [needKey, setNeedKey] = useState(false);
  const [authMsg, setAuthMsg] = useState('');
  const [days, setDays] = useState(30);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState('overview');
  // Sessions tab → Requests filtered to one session.
  const [sessionFilter, setSessionFilter] = useState<string | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      setData(await fetchOverview(days));
      setError(null);
      setNeedKey(false);
    } catch (e: any) {
      if (e instanceof AuthError) { setNeedKey(true); setAuthMsg(e.message); } else setError(String(e?.message || e));
    }
  }, [days]);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load]);

  if (needKey) return <KeyGate message={authMsg} onKey={(k) => { storeAdminKey(k); void load(); }} />;

  return (
    <div className="min-h-full bg-background text-foreground">
      <header className="sticky top-0 z-20 border-b border-border bg-background/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-3">
          <h1 className="text-sm font-semibold">ASX Gateway · Admin</h1>
          <span className="text-[11px] text-muted-foreground">{window.location.host}</span>
          <div className="ml-auto flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              Range
              <select className={input} value={days} onChange={(e) => setDays(Number(e.target.value))} data-testid="admin-range">
                <option value={1}>24 hours</option>
                <option value={7}>7 days</option>
                <option value={30}>30 days</option>
                <option value={90}>90 days</option>
              </select>
            </label>
            <Button type="button" size="sm" variant="ghost" onClick={() => { storeAdminKey(null); setNeedKey(true); setAuthMsg(''); }}>Sign out</Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-4">
        {error ? <p className="mb-3 text-xs text-danger">{error}</p> : null}
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="mb-4">
            <TabsTrigger value="overview">Usage</TabsTrigger>
            <TabsTrigger value="sessions">Sessions</TabsTrigger>
            <TabsTrigger value="keys">API keys</TabsTrigger>
            <TabsTrigger value="requests">Requests</TabsTrigger>
          </TabsList>
          <TabsContent value="overview">{data ? <UsageView data={data} /> : <p className="text-xs text-muted-foreground">Loading…</p>}</TabsContent>
          <TabsContent value="sessions">{data ? <SessionsView days={days} keys={data.keys} onOpen={(id) => { setSessionFilter(id); setTab('requests'); }} /> : null}</TabsContent>
          <TabsContent value="keys">{data ? <KeysView data={data} onChanged={load} /> : null}</TabsContent>
          <TabsContent value="requests">{data ? <RequestsView keys={data.keys} byEndpoint={data.byEndpoint} sessionId={sessionFilter} onClearSession={() => setSessionFilter(undefined)} /> : null}</TabsContent>
        </Tabs>
      </main>
    </div>
  );
}

function KeyGate({ message, onKey }: { message: string; onKey: (k: string) => void }) {
  const [key, setKey] = useState(storedAdminKey() || '');
  return (
    <div className="flex min-h-full items-center justify-center bg-background p-6 text-foreground">
      <form
        className="w-full max-w-sm rounded-lg border border-border bg-card p-5"
        onSubmit={(e) => { e.preventDefault(); if (key.trim()) onKey(key.trim()); }}
      >
        <h1 className="mb-1 text-sm font-semibold">ASX Gateway · Admin</h1>
        <p className="mb-4 text-xs text-muted-foreground">An admin or manager API key from gateway.json <code>apiKeys</code>.</p>
        <input className={`${input} mb-2 w-full`} type="password" autoFocus value={key} onChange={(e) => setKey(e.target.value)} placeholder="asx_…" data-testid="admin-key-input" />
        {message ? <p className="mb-2 text-xs text-danger">{message}</p> : null}
        <Button type="submit" size="sm" className="w-full">Sign in</Button>
      </form>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">{value}</div>
      {sub ? <div className="text-[11px] text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

function BreakdownTable({ rows, label, name = (k) => k || '—' }: { rows: Grouped[]; label: string; name?: (k: string) => string }) {
  if (!rows.length) return <p className="text-xs text-muted-foreground">No requests in this range.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-left text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
          <tr>
            <th className="py-1.5 pr-3 font-medium">{label}</th>
            <th className="py-1.5 pr-3 text-right font-medium">Requests</th>
            <th className="py-1.5 pr-3 text-right font-medium">Tokens in</th>
            <th className="py-1.5 pr-3 text-right font-medium">Tokens out</th>
            <th className="py-1.5 pr-3 text-right font-medium">Errors</th>
            <th className="py-1.5 pr-3 text-right font-medium">Avg ms</th>
            <th className="py-1.5 text-right font-medium">Last</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-t border-border/60">
              <td className="max-w-80 truncate py-1.5 pr-3 font-mono text-[11px]" title={r.key}>{name(r.key)}</td>
              <td className="py-1.5 pr-3 text-right tabular-nums">{fmt(r.requests)}</td>
              <td className="py-1.5 pr-3 text-right tabular-nums">{compact(r.input)}</td>
              <td className="py-1.5 pr-3 text-right tabular-nums">{compact(r.output)}</td>
              <td className={`py-1.5 pr-3 text-right tabular-nums ${r.errors ? 'text-danger' : 'text-muted-foreground'}`}>{fmt(r.errors || 0)}</td>
              <td className="py-1.5 pr-3 text-right tabular-nums text-muted-foreground">{r.avgMs == null ? '—' : fmt(r.avgMs)}</td>
              <td className="whitespace-nowrap py-1.5 text-right text-muted-foreground">{ago(r.lastTs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UsageView({ data }: { data: Overview }) {
  const [metric, setMetric] = useState<'requests' | 'tokens'>('requests');
  const days = useMemo(() => dayRange(data.days), [data.days]);
  // Stable series order: configured keys first (their order in gateway.json), then
  // unkeyed and revoked ids — a color follows the key, not its rank.
  const series = useMemo(() => {
    const ids = [...data.keys.map((k) => k.id)];
    for (const r of data.dailyByKey) if (!ids.includes(r.keyId)) ids.push(r.keyId);
    const used = new Set(data.dailyByKey.map((r) => r.keyId));
    // colorIndex = position among all keys, so a key keeps its color across ranges.
    return ids.map((id, colorIndex) => ({ id, colorIndex, label: keyLabel(id, data.keys) })).filter((s) => used.has(s.id));
  }, [data]);
  const cell = useMemo(() => {
    const m = new Map<string, { requests: number; tokens: number }>();
    for (const r of data.dailyByKey) m.set(`${r.day}|${r.keyId}`, r);
    return m;
  }, [data]);
  const value = useCallback((day: string, id: string) => cell.get(`${day}|${id}`)?.[metric] ?? 0, [cell, metric]);
  const t = data.totals;
  const errRate = t.requests ? (data.errors / t.requests) * 100 : 0;
  const activeKeys = data.byKey.filter((k) => k.requests > 0 && k.key).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label={`Requests · ${data.days}d`} value={fmt(t.requests)} />
        <Stat label="Tokens" value={compact(t.input + t.output)} sub={`${compact(t.input)} in · ${compact(t.output)} out`} />
        <Stat label="Errors" value={fmt(data.errors)} sub={`${errRate.toFixed(1)}% of requests`} />
        <Stat label="API keys" value={String(data.keys.length)} sub={`${activeKeys} used in range`} />
      </div>
      <Card
        title={`Daily ${metric} by API key`}
        right={(
          <div className="flex gap-1">
            {(['requests', 'tokens'] as const).map((m) => (
              <Button key={m} type="button" size="xs" variant={metric === m ? 'secondary' : 'ghost'} onClick={() => setMetric(m)}>{m}</Button>
            ))}
          </div>
        )}
      >
        {series.length ? <StackedBars days={days} series={series} value={value} unit={metric} /> : <p className="text-xs text-muted-foreground">No requests in this range.</p>}
      </Card>
      <Card title="By API key"><BreakdownTable rows={data.byKey} label="Key" name={(k) => keyLabel(k, data.keys)} /></Card>
      <Card title="By endpoint"><BreakdownTable rows={data.byEndpoint} label="Endpoint" name={(k) => k || '(not recorded)'} /></Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="By model"><BreakdownTable rows={data.byModel} label="Model" /></Card>
        <Card title="By account"><BreakdownTable rows={data.byAccount} label="Account" /></Card>
      </div>
      <Card title="By harness"><BreakdownTable rows={data.bySource} label="Harness" /></Card>
    </div>
  );
}

function KeysView({ data, onChanged }: { data: Overview; onChanged: () => Promise<void> }) {
  const [name, setName] = useState('');
  // The first key must be admin: a set without one is refused (nobody could manage keys).
  const [scope, setScope] = useState<KeyScope>(data.keys.length ? 'manager' : 'admin');
  const [copied, setCopied] = useState(false);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const usage = new Map(data.byKey.map((r) => [r.key, r]));

  const act = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      setMsg(null);
      await onChanged();
      return true;
    } catch (e: any) {
      setMsg(String(e?.message || e));
      return false;
    }
  };

  const canManage = data.you?.scope === 'admin';
  return (
    <div className="flex flex-col gap-4">
      {!canManage ? (
        <p className="rounded-md border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
          Signed in with a manager key: keys are read-only here. Creating, renaming, changing or revoking API keys needs an admin key.
        </p>
      ) : null}
      {canManage ? <Card title="Create a key">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              const r = await createKey(name, scope);
              // First key turns auth on: sign this page in with it before the reload asks for one.
              if (!data.keys.length && r.key.scope === 'admin') storeAdminKey(r.key.key);
              setCreated({ name: r.key.name, key: r.key.key });
              setCopied(false);
              setName('');
            });
          }}
        >
          <input className={`${input} w-56`} value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (e.g. laptop, ci)" data-testid="admin-new-key-name" />
          <select className={input} value={scope} onChange={(e) => setScope(e.target.value as KeyScope)} data-testid="admin-new-key-scope">
            <option value="manager">manager — everything except API keys</option>
            <option value="admin">admin — everything, including API keys</option>
          </select>
          <Button type="submit" size="sm">Create</Button>
        </form>
        {created ? (
          <div className="mt-3 rounded-md border border-ok/40 bg-ok/10 p-3 text-xs" data-testid="admin-created-key">
            <div className="mb-1 text-foreground">Key <b>{created.name}</b> created. Copy it now; it is not shown again.</div>
            <div className="flex items-center gap-2">
              <code className="flex-1 break-all rounded bg-background px-2 py-1 font-mono text-[11px]">{created.key}</code>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  // navigator.clipboard needs a secure context (https or localhost).
                  if (navigator.clipboard) void navigator.clipboard.writeText(created.key).then(() => setCopied(true));
                  else setMsg('Clipboard unavailable over plain http: select the key and copy it.');
                }}
              >
                {copied ? 'Copied' : 'Copy'}
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setCreated(null)}>Done</Button>
            </div>
          </div>
        ) : null}
      </Card> : null}
      {msg ? <p className="text-xs text-danger">{msg}</p> : null}
      <Card title={`Keys (${data.keys.length})`}>
        {!data.keys.length ? (
          <p className="text-xs text-muted-foreground">
            No keys: the gateway trusts every local caller. Creating the first key turns authentication on (the first one must be admin).
            Harnesses keep working: each <code>asx &lt;harness&gt;</code> launch gets its own session token.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-left text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
                <tr>
                  <th className="py-1.5 pr-3 font-medium">Name</th>
                  <th className="py-1.5 pr-3 font-medium">Key</th>
                  <th className="py-1.5 pr-3 font-medium">Scope</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Requests · {data.days}d</th>
                  <th className="py-1.5 pr-3 font-medium">Last used</th>
                  <th className="py-1.5 pr-3 font-medium">Created</th>
                  <th className="py-1.5" />
                </tr>
              </thead>
              <tbody>
                {data.keys.map((k: KeyView) => {
                  const u = usage.get(k.id);
                  const draft = editing[k.id];
                  return (
                    <tr key={k.id} className="border-t border-border/60" data-testid="admin-key-row">
                      <td className="py-1.5 pr-3">
                        {!canManage ? k.name : draft !== undefined ? (
                          <form className="flex gap-1" onSubmit={(e) => { e.preventDefault(); void act(() => updateKey(k.id, { name: draft })).then((ok) => { if (ok) setEditing(({ [k.id]: _, ...rest }) => rest); }); }}>
                            <input className={`${input} h-6 w-40`} autoFocus value={draft} onChange={(e) => setEditing((s) => ({ ...s, [k.id]: e.target.value }))} />
                            <Button type="submit" size="xs">Save</Button>
                          </form>
                        ) : (
                          <button type="button" className="cursor-text text-left hover:underline" title="Rename" onClick={() => setEditing((s) => ({ ...s, [k.id]: k.name }))}>{k.name}</button>
                        )}
                      </td>
                      <td className="py-1.5 pr-3 font-mono text-[11px] text-muted-foreground">{k.prefix}</td>
                      <td className="py-1.5 pr-3">
                        <select
                          className={`${input} h-6`}
                          disabled={!canManage}
                          value={k.scope}
                          onChange={(e) => {
                            const next = e.target.value as KeyScope;
                            if (next === 'manager' && !window.confirm(`Make ${k.name} a manager key? It can no longer create, change or revoke API keys.`)) return;
                            void act(() => updateKey(k.id, { scope: next }));
                          }}
                        >
                          <option value="manager">manager</option>
                          <option value="admin">admin</option>
                        </select>
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{fmt(u?.requests || 0)}</td>
                      <td className="py-1.5 pr-3 text-muted-foreground">{ago(u?.lastTs)}</td>
                      <td className="py-1.5 pr-3 text-muted-foreground">{k.createdAt ? k.createdAt.slice(0, 10) : k.legacy ? 'legacy' : '—'}</td>
                      <td className="py-1.5 text-right">
                        {canManage ? <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="text-danger"
                          onClick={() => { if (window.confirm(`Revoke ${k.name}? Clients using it get 401 right away.`)) void act(() => deleteKey(k.id)); }}
                        >
                          Revoke
                        </Button> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function RequestsView({ keys, byEndpoint, sessionId, onClearSession }: { keys: KeyView[]; byEndpoint: Grouped[]; sessionId?: string; onClearSession: () => void }) {
  const [keyId, setKeyId] = useState<string | undefined>(undefined);
  const [endpoint, setEndpoint] = useState('');
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchRequests({ keyId, endpoint: endpoint || undefined, status: status || undefined, sessionId })
      .then((r) => { setRows(r.requests); setError(null); })
      .catch((e) => setError(String(e?.message || e)));
  }, [keyId, endpoint, status, sessionId]);

  return (
    <Card
      title="Recent requests"
      right={(
        <div className="flex flex-wrap gap-2">
          {sessionId ? (
            <Button type="button" size="sm" variant="outline" onClick={onClearSession} title="Clear the session filter">Session {sessionId.slice(0, 10)}… ×</Button>
          ) : null}
          <select className={input} value={keyId ?? '__all'} onChange={(e) => setKeyId(e.target.value === '__all' ? undefined : e.target.value)} data-testid="admin-filter-key">
            <option value="__all">All keys</option>
            <option value="">No key / not tracked</option>
            {keys.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
          </select>
          <select className={input} value={endpoint} onChange={(e) => setEndpoint(e.target.value)}>
            <option value="">All endpoints</option>
            {byEndpoint.filter((r) => r.key).map((r) => <option key={r.key} value={r.key}>{r.key}</option>)}
          </select>
          <select className={input} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="ok">ok</option>
            <option value="upstream_error">upstream_error</option>
            <option value="error">error</option>
            <option value="client_cancelled">client_cancelled</option>
          </select>
        </div>
      )}
    >
      {error ? <p className="text-xs text-danger">{error}</p> : null}
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-left text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
            <tr>
              <th className="py-1.5 pr-3 font-medium">Time</th>
              <th className="py-1.5 pr-3 font-medium">Key · session</th>
              <th className="py-1.5 pr-3 font-medium">Endpoint</th>
              <th className="py-1.5 pr-3 font-medium">Account · model</th>
              <th className="py-1.5 pr-3 font-medium">Harness</th>
              <th className="py-1.5 pr-3 font-medium">Transport · adjustments</th>
              <th className="py-1.5 pr-3 font-medium">Status</th>
              <th className="py-1.5 pr-3 text-right font-medium">Tokens</th>
              <th className="py-1.5 text-right font-medium">ms</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-border/60" title={r.error || undefined}>
                <td className="whitespace-nowrap py-1.5 pr-3 text-muted-foreground">{new Date(r.ts).toLocaleString()}</td>
                <td className="py-1.5 pr-3">{keyLabel(r.keyId || '', keys)}{r.sessionId ? <span className="ml-1 font-mono text-[10px] text-muted-foreground">{r.sessionId.slice(0, 8)}</span> : null}</td>
                <td className="py-1.5 pr-3 font-mono text-[11px]">{r.endpoint || '—'}</td>
                <td className="py-1.5 pr-3"><span className="text-foreground">{r.account}</span> <span className="text-muted-foreground">{r.model}</span></td>
                <td className="py-1.5 pr-3 text-muted-foreground">{r.source}</td>
                <td className="py-1.5 pr-3 text-muted-foreground">{r.transport ?? '—'}{r.adjustments?.length ? ` · ${r.adjustments.join(', ')}` : ''}</td>
                <td className={`py-1.5 pr-3 ${r.status === 'ok' ? 'text-muted-foreground' : 'text-danger'}`}>{r.status}{r.httpStatus ? ` ${r.httpStatus}` : ''}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{compact(r.input + r.output)}</td>
                <td className="py-1.5 text-right tabular-nums text-muted-foreground">{r.durationMs == null ? '—' : fmt(r.durationMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && !error ? <p className="py-2 text-xs text-muted-foreground">No matching requests.</p> : null}
      </div>
    </Card>
  );
}

const STATE_STYLE: Record<string, string> = {
  active: 'text-ok',
  idle: 'text-warn',
  exited: 'text-muted-foreground',
  revoked: 'text-danger',
};

function duration(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** One row per `asx <harness>` launch: its token, what it used, and whether it is still live. */
function SessionsView({ days, keys, onOpen }: { days: number; keys: KeyView[]; onOpen: (id: string) => void }) {
  const [rows, setRows] = useState<SessionRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [only, setOnly] = useState<'all' | 'active'>('all');
  const load = useCallback(() => fetchSessions(days)
    .then((r) => { setRows(r.sessions); setError(null); })
    .catch((e) => setError(String(e?.message || e))), [days]);
  useEffect(() => { void load(); }, [load]);
  const shown = only === 'active' ? rows.filter((r) => r.state === 'active') : rows;

  return (
    <Card
      title={`Sessions (${shown.length})`}
      right={(
        <div className="flex gap-1">
          {(['all', 'active'] as const).map((v) => (
            <Button key={v} type="button" size="xs" variant={only === v ? 'secondary' : 'ghost'} onClick={() => setOnly(v)}>{v}</Button>
          ))}
        </div>
      )}
    >
      <p className="mb-3 text-[11px] text-muted-foreground">
        Each <code>asx &lt;harness&gt;</code> launch gets its own token for the model APIs. It ends when the harness exits, and a crashed launch's token expires after 7 days unused.
      </p>
      {error ? <p className="text-xs text-danger">{error}</p> : null}
      {!shown.length && !error ? <p className="text-xs text-muted-foreground">No sessions in this range.</p> : null}
      {shown.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-xs" data-testid="admin-sessions">
            <thead className="text-left text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
              <tr>
                <th className="py-1.5 pr-3 font-medium">Started</th>
                <th className="py-1.5 pr-3 font-medium">Harness · profile</th>
                <th className="py-1.5 pr-3 font-medium">Host · directory</th>
                <th className="py-1.5 pr-3 font-medium">Issued by</th>
                <th className="py-1.5 pr-3 text-right font-medium">Requests</th>
                <th className="py-1.5 pr-3 text-right font-medium">Tokens</th>
                <th className="py-1.5 pr-3 text-right font-medium">Errors</th>
                <th className="py-1.5 pr-3 font-medium">Duration</th>
                <th className="py-1.5 pr-3 font-medium">State</th>
                <th className="py-1.5" />
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} className="border-t border-border/60" data-testid="admin-session-row">
                  <td className="whitespace-nowrap py-1.5 pr-3 text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</td>
                  <td className="py-1.5 pr-3"><span className="text-foreground">{r.harness || '—'}</span> <span className="text-muted-foreground">{r.profile}</span></td>
                  <td className="max-w-72 truncate py-1.5 pr-3 text-muted-foreground" title={r.cwd}>{r.host}{r.cwd ? ` · ${r.cwd}` : ''}</td>
                  <td className="py-1.5 pr-3">{keyLabel(r.keyId, keys)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{fmt(r.requests)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{compact(r.input + r.output)}</td>
                  <td className={`py-1.5 pr-3 text-right tabular-nums ${r.errors ? 'text-danger' : 'text-muted-foreground'}`}>{fmt(r.errors)}</td>
                  <td className="whitespace-nowrap py-1.5 pr-3 text-muted-foreground">{duration((r.endedAt ?? r.lastUsedAt) - r.createdAt)}</td>
                  <td className={`py-1.5 pr-3 ${STATE_STYLE[r.state] ?? 'text-muted-foreground'}`}>{r.state}</td>
                  <td className="whitespace-nowrap py-1.5 text-right">
                    <Button type="button" size="xs" variant="ghost" onClick={() => onOpen(r.id)}>Requests</Button>
                    {r.state === 'active' || r.state === 'idle' ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-danger"
                        onClick={() => {
                          if (!window.confirm(`Revoke this ${r.harness} session? Its harness gets 401 on the next request (an open websocket on its next turn).`)) return;
                          void revokeSession(r.id).then(load).catch((e) => setError(String(e?.message || e)));
                        }}
                      >
                        Revoke
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </Card>
  );
}
