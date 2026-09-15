import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { UsageBar } from '@/components/UsageBar';
import type { UsageRow } from '@/lib/api';

export function AccountCard({ row }: { row: UsageRow }) {
  const note = !row.windows.length ? 'No quota window' : (row.windows[0].note || '');
  return (
    <Card className="gap-2 py-2" data-testid="account-row">
      <CardHeader className="px-3">
        <div className="flex items-baseline justify-between gap-2">
          <div className="min-w-0">
            <span className="font-mono text-[10px] text-muted-foreground uppercase">{row.provider}</span>
            {' '}
            <span className="text-xs font-medium text-card-foreground">{row.accountName}</span>
          </div>
        </div>
      </CardHeader>
      <CardContent className="px-3 pb-2">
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
        <div className="mt-1 flex justify-end">
          <span className="text-[10px] text-muted-foreground">{note}</span>
        </div>
      </CardContent>
    </Card>
  );
}
