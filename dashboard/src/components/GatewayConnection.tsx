import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  getClientTarget,
  hasClientBridge,
  saveClientTarget,
  testGateway,
  useLocalGateway,
  type ClientTarget,
} from '@/lib/client-bridge';

const field = 'h-6 w-full rounded border border-border bg-transparent px-1.5 text-[11px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary';

/** Which gateway this Mac's menubar and CLI use: local Docker vault or a remote URL. */
export function GatewayConnection() {
  const available = hasClientBridge();
  const [target, setTarget] = useState<ClientTarget | null>(null);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [harnessKey, setHarnessKey] = useState('');
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!available) return;
    getClientTarget()
      .then((t) => {
        setTarget(t);
        setUrl(t.remote ? t.url : '');
      })
      .catch((e: any) => setStatus({ ok: false, text: `Menubar bridge refused: ${e?.message || e}` }));
  }, [available]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } catch (e: any) { setStatus({ ok: false, text: String(e?.message || e) }); } finally { setBusy(false); }
  };

  const onTest = () => run(async () => {
    const r = await testGateway(url.trim() || target?.local || '', key || undefined);
    setStatus(r.ok
      ? { ok: true, text: r.auth === 'accepted' ? 'Gateway reachable, key accepted' : 'Gateway reachable' }
      : { ok: false, text: r.error || 'unreachable' });
  });

  const onSave = () => run(async () => {
    if (!url.trim()) {
      await useLocalGateway();
      return;
    }
    const r = await testGateway(url.trim(), key || undefined);
    if (!r.ok) {
      setStatus({ ok: false, text: `Not saved: ${r.error || 'unreachable'}` });
      return;
    }
    await saveClientTarget({ url: url.trim(), ...(key ? { key } : {}), ...(harnessKey ? { harnessKey } : {}) });
  });

  return (
    <section className="flex flex-col gap-1" data-testid="gateway-connection">
      <h3 className="text-[9px] font-medium uppercase tracking-[0.08em] text-muted-foreground/70">Gateway</h3>
      <div className="compact-row flex flex-col gap-1.5 text-[11px]">
        {!available ? (
          <p className="text-muted-foreground">
            Open this in the menubar app to change it, or run <code>asx remote set &lt;url&gt; --key &lt;key&gt;</code>.
          </p>
        ) : !target ? (status ? <p className="text-red-400">{status.text}</p> : null) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="text-foreground">{target.remote ? 'Remote' : 'Local Docker vault'}</span>
              <span className="truncate font-mono text-[10px] text-muted-foreground">{target.url}</span>
            </div>
            {target.envOverride ? (
              <p className="text-[10px] text-yellow-400">ASX_GATEWAY_URL is set for the app and overrides this.</p>
            ) : null}
            <label className="flex flex-col gap-0.5">
              <span className="text-muted-foreground">Remote URL (empty = this Mac's Docker vault)</span>
              <input className={field} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://asx.example.ts.net" spellCheck={false} autoComplete="off" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-muted-foreground">API key (admin, for login and account changes)</span>
              <input className={field} type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={target.hasKey ? 'saved key kept for this URL' : 'none'} autoComplete="off" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-muted-foreground">Harness key (inference, optional)</span>
              <input className={field} type="password" value={harnessKey} onChange={(e) => setHarnessKey(e.target.value)} placeholder={target.hasHarnessKey ? 'saved key kept' : 'uses the API key'} autoComplete="off" />
            </label>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void onTest()}>Test</Button>
              <Button type="button" size="xs" disabled={busy} onClick={() => void onSave()}>Save and connect</Button>
              {target.remote ? (
                <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => void run(async () => { await useLocalGateway(); })}>Use local</Button>
              ) : null}
            </div>
            {status ? <p className={status.ok ? 'text-green-400' : 'text-red-400'}>{status.text}</p> : null}
          </>
        )}
      </div>
    </section>
  );
}
