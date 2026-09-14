import { windowBarLayout, type WindowBarInput } from '../../../src/gateway/usage-bar.js';
import { cn } from '@/lib/utils';

const levelFill: Record<string, string> = {
  ok: 'bg-[var(--usage-ok)]',
  warn: 'bg-[var(--usage-warn)]',
  danger: 'bg-[var(--usage-danger)]',
};

const levelText: Record<string, string> = {
  ok: 'text-[var(--usage-ok)]',
  warn: 'text-[var(--usage-warn)]',
  danger: 'text-[var(--usage-danger)]',
};

export function UsageBar({ usedPct, elapsedPct, label, resetLabel }: WindowBarInput & { label?: string; resetLabel?: string }) {
  const b = windowBarLayout({ usedPct, elapsedPct });
  return (
    <div className="win mt-1.5" data-testid="window-block">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-mono text-[10px] text-muted-foreground">{label}</span>
        <span className={cn('text-[11px] tabular-nums', levelText[b.level])} data-testid="win-pct">
          {b.usedLabel}
        </span>
      </div>
      <div className="usage-bar-track relative my-1.5 h-[3px] overflow-visible bg-[#2e2e2e]" data-testid="usage-bar-track">
        <div
          className="usage-bar-elapsed absolute top-0 left-0 h-[3px] bg-[#4d4d4d]"
          data-testid="usage-bar-elapsed"
          style={{ width: `${b.elapsedWidthPct}%` }}
        />
        <div
          className={cn('usage-bar-fill absolute top-0 left-0 h-[3px]', levelFill[b.level])}
          data-testid="usage-bar-fill"
          data-level={b.level}
          style={{ width: `${b.fillPct}%` }}
        />
        {b.over ? (
          <div
            className={cn('usage-bar-over absolute top-0 h-[3px] opacity-45', levelFill[b.level])}
            data-testid="usage-bar-over"
            style={{ left: `${b.over.leftPct}%`, width: `${b.over.widthPct}%` }}
          />
        ) : null}
      </div>
      {resetLabel ? <div className="text-[10px] text-muted-foreground">{resetLabel}</div> : null}
    </div>
  );
}
