import { formatDeviation } from '../../../src/usage-pace';
import { windowBarLayout, type WindowBarInput } from '@/lib/usage-bar';
import { cn, inMenuBar } from '@/lib/utils';

const levelFill: Record<string, string> = {
  unknown: 'bg-[var(--usage-unknown)]',
  ok: 'bg-[var(--usage-ok)]',
  warn: 'bg-[var(--usage-warn)]',
  danger: 'bg-[var(--usage-danger)]',
};

const levelText: Record<string, string> = {
  unknown: 'text-muted-foreground',
  ok: 'text-[var(--usage-ok)]',
  warn: 'text-[var(--usage-warn-text)]',
  danger: 'text-[var(--usage-danger)]',
};

export function UsageBar({ usedPct, elapsedPct, label, resetLabel }: WindowBarInput & { label?: string; resetLabel?: string }) {
  const b = windowBarLayout({ usedPct, elapsedPct });
  return (
    <div className="win mt-1.5 mb-0" data-testid="window-block">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[11px] text-muted-foreground" title={label}>{label}</span>
        <span className="flex shrink-0 items-baseline gap-1.5">
          {resetLabel ? (
            <span className="text-[10px] tabular-nums text-muted-foreground" data-testid="win-reset">
              resets {resetLabel}
            </span>
          ) : null}
          <span className={cn('text-[11px] font-medium tabular-nums', levelText[b.level])} data-testid="win-pct">
            {b.usedLabel}
          </span>
        </span>
      </div>
      <div className="usage-bar-track relative mt-1 mb-0.5 h-1.5 overflow-hidden rounded-full bg-[var(--track)]" data-testid="usage-bar-track">
        <div
          className="usage-bar-elapsed absolute top-0 left-0 h-full bg-[var(--track-elapsed)]"
          data-testid="usage-bar-elapsed"
          style={{ width: `${b.elapsedWidthPct}%` }}
        />
        <div
          className={cn('usage-bar-fill absolute top-0 left-0 h-full', levelFill[b.level], b.over && 'opacity-45')}
          data-testid="usage-bar-fill"
          data-level={b.level}
          style={{ width: `${b.fillPct}%` }}
        />
        {b.over ? (
          <div
            className={cn('usage-bar-over absolute top-0 h-full', levelFill[b.level])}
            data-testid="usage-bar-over"
            style={{ left: `${b.over.leftPct}%`, width: `${b.over.widthPct}%` }}
          />
        ) : null}
        {!inMenuBar && b.elapsedPct != null && (
          <i className="absolute inset-y-0 w-0.5 bg-foreground" data-testid="estimate-marker"
            style={{ left: `clamp(0px, ${b.elapsedPct}%, calc(100% - 2px))` }} />
        )}
      </div>
      {!inMenuBar && <div className="flex justify-between text-[10px] tabular-nums text-muted-foreground">
        {b.elapsedPct != null ? <>
          <span>Estimate {b.elapsedPct.toFixed(1)}%</span>
          <span className={levelText[b.level]}>{formatDeviation(b.usedPct - b.elapsedPct)}</span>
        </> : <span>Estimate unavailable</span>}
      </div>}
    </div>
  );
}
