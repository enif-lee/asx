import { UsageBar } from '@/components/UsageBar';
import type { UsageRow } from '@/lib/api';

export function AccountCard({ row }: { row: UsageRow }) {
  const note = !row.windows.length ? 'No quota window' : (row.windows[0].note || '');
  return (
    <div className="compact-row" data-testid="account-row">
      <div className="flex items-baseline justify-between gap-2">
        <div className="min-w-0">
          <span className="font-mono text-[10px] uppercase text-[#9a9a9a]">{row.provider}</span>
          {' '}
          <span className="text-xs font-medium text-[#f0f0f0]">{row.accountName}</span>
        </div>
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
      {note ? (
        <div className="mt-0.5 flex justify-end">
          <span className="text-[10px] text-muted-foreground">{note}</span>
        </div>
      ) : null}
    </div>
  );
}
