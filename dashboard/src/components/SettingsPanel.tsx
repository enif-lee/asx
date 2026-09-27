import type { ReactNode } from 'react';
import { ProviderIcon } from '@/components/ProviderIcon';
import { Switch } from '@/components/ui/switch';
import type { GatewaySettings, UsageRow } from '@/lib/api';

export type SettingsPatch = { [K in keyof GatewaySettings]?: Partial<GatewaySettings[K]> };

export function mergeSettings(s: GatewaySettings, patch: SettingsPatch): GatewaySettings {
  const out = { ...s };
  for (const k of Object.keys(patch) as (keyof GatewaySettings)[]) {
    (out as any)[k] = { ...s[k], ...patch[k] };
  }
  return out;
}

const STRATEGIES = ['priority', 'fill-first', 'round-robin', 'weighted'] as const;

export function SettingsPanel({
  settings,
  rows,
  onChange,
}: {
  settings: GatewaySettings;
  rows: UsageRow[];
  onChange: (patch: SettingsPatch) => void;
}) {
  const shown = settings.menubar.accounts;
  const names = rows.map((r) => r.accountName);
  const { routing, retry, cooldown, streaming } = settings;

  function setShown(name: string, on: boolean) {
    const base = shown ?? names;
    onChange({ menubar: { accounts: on ? [...base, name] : base.filter((n) => n !== name) } });
  }

  return (
    <div data-testid="settings-panel" className="flex flex-col gap-3 py-1 text-[11px]">
      <Section title="Menubar icon">
        <Row label="Every account" hint="Off: only checked accounts, new ones hidden">
          <Switch
            checked={shown == null}
            disabled={shown == null && !names.length}
            onCheckedChange={(on) => onChange({ menubar: { accounts: on ? null : names } })}
          />
        </Row>
        {rows.map((r) => (
          <Row key={r.accountName} label={<span className="flex items-center gap-1.5"><ProviderIcon provider={r.provider} size={12} />{r.accountName}</span>}>
            <Switch
              data-testid="icon-account"
              disabled={shown == null}
              checked={shown == null || shown.includes(r.accountName)}
              onCheckedChange={(on) => setShown(r.accountName, on)}
            />
          </Row>
        ))}
      </Section>

      <Section title="Routing">
        <Row label="Strategy">
          <select
            className="h-6 rounded border border-border bg-transparent px-1 text-[11px]"
            value={routing.strategy}
            onChange={(e) => onChange({ routing: { strategy: e.target.value as GatewaySettings['routing']['strategy'] } })}
          >
            {STRATEGIES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </Row>
        <Row label="Unknown model status">
          <select
            className="h-6 rounded border border-border bg-transparent px-1 text-[11px]"
            value={routing.unknownModelStatus}
            onChange={(e) => onChange({ routing: { unknownModelStatus: Number(e.target.value) as 404 | 400 } })}
          >
            <option value={404}>404</option>
            <option value={400}>400</option>
          </select>
        </Row>
        <Row label="Session affinity">
          <Switch
            checked={routing.sessionAffinity.enabled}
            onCheckedChange={(on) => onChange({ routing: { sessionAffinity: { ...routing.sessionAffinity, enabled: on } } })}
          />
        </Row>
        <NumberRow
          label="Affinity TTL (s)"
          value={routing.sessionAffinity.ttlSeconds}
          min={1}
          onCommit={(v) => onChange({ routing: { sessionAffinity: { ...routing.sessionAffinity, ttlSeconds: v } } })}
        />
      </Section>

      <Section title="Retry">
        <NumberRow label="Request retries" value={retry.requestRetry} integer onCommit={(v) => onChange({ retry: { requestRetry: v } })} />
        <NumberRow label="Max retry accounts" value={retry.maxRetryAccounts} integer onCommit={(v) => onChange({ retry: { maxRetryAccounts: v } })} />
        <NumberRow label="Max retry wait (s)" value={retry.maxRetryIntervalSeconds} onCommit={(v) => onChange({ retry: { maxRetryIntervalSeconds: v } })} />
      </Section>

      <Section title="Cooldown">
        <Row label="Cooldown on errors">
          <Switch checked={!cooldown.disabled} onCheckedChange={(on) => onChange({ cooldown: { disabled: !on } })} />
        </Row>
        <NumberRow label="Transient cooldown (s)" value={cooldown.transientSeconds} onCommit={(v) => onChange({ cooldown: { transientSeconds: v } })} />
      </Section>

      <Section title="Streaming">
        <NumberRow label="Keepalive (s)" value={streaming.keepaliveSeconds} onCommit={(v) => onChange({ streaming: { keepaliveSeconds: v } })} />
        <NumberRow label="Non-stream keepalive (s)" value={streaming.nonStreamKeepaliveSeconds} onCommit={(v) => onChange({ streaming: { nonStreamKeepaliveSeconds: v } })} />
        <NumberRow label="Bootstrap retries" value={streaming.bootstrapRetries} integer onCommit={(v) => onChange({ streaming: { bootstrapRetries: v } })} />
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-[9px] font-medium uppercase tracking-[0.08em] text-muted-foreground/70">{title}</h3>
      <div className="compact-row flex flex-col gap-1.5">{children}</div>
    </section>
  );
}

function Row({ label, hint, children }: { label: ReactNode; hint?: string; children: ReactNode }) {
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="min-w-0">
        <span className="block truncate text-foreground">{label}</span>
        {hint ? <span className="block text-[9px] text-muted-foreground">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

function NumberRow({
  label,
  value,
  min = 0,
  integer = false,
  onCommit,
}: {
  label: string;
  value: number;
  min?: number;
  integer?: boolean;
  onCommit: (v: number) => void;
}) {
  return (
    <Row label={label}>
      <input
        // Remount on external changes so the draft resets to the saved value.
        key={value}
        type="number"
        min={min}
        step={integer ? 1 : 'any'}
        defaultValue={value}
        className="h-6 w-16 rounded border border-border bg-transparent px-1 text-right text-[11px] tabular-nums"
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (e.target.value === '' || !Number.isFinite(v) || v < min || (integer && !Number.isInteger(v))) {
            e.target.value = String(value);
            return;
          }
          if (v !== value) onCommit(v);
        }}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
    </Row>
  );
}
