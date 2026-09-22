import { ProviderIcon, providerColor } from '@/components/ProviderIcon';
import { UsageBar } from '@/components/UsageBar';
import type { UsageRow } from '@/lib/api';

export function AccountCard({ row }: { row: UsageRow }) {
  const limited = row.windows.some((w) => w.usedPct >= 100);
  return (
    <div className="compact-row" data-testid="account-row">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ProviderIcon provider={row.provider} size={13} />
          <span className="text-sm font-medium text-[#f0f0f0]">{row.accountName}</span>
          <span
            className="font-mono text-[9px] uppercase"
            style={{ color: providerColor(row.provider) }}
          >
            {row.provider}
          </span>
        </div>
        {limited ? (
          <span
            className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-muted-foreground"
            data-testid="limited-badge"
          >
            limited
          </span>
        ) : null}
      </div>
      <div data-testid="win-list">
        {row.windows.map((w) => (
          <UsageBar
            key={w.label}
            usedPct={w.usedPct}
            elapsedPct={w.elapsedPct}
            label={w.label}
            resetLabel={w.resetLabel}
          />
        ))}
      </div>
    </div>
  );
}
