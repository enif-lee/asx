import { useState } from 'react';
import { ChevronRightIcon } from 'lucide-react';
import { ProviderIcon, providerColor } from '@/components/ProviderIcon';
import { UsageBar } from '@/components/UsageBar';
import type { TokenWindow, UsageRow, WindowTokens } from '@/lib/api';
import { cn, formatCompactCount, inMenuBar } from '@/lib/utils';

import { primaryLabel, amountLabel, formatResetExpiry, resetCouponUrgency } from '../../../src/usage-pace';

function TokenMetrics({ w }: { w?: TokenWindow }) {
  if (!w || w.input + w.output <= 0) {
    return <span />;
  }
  const hit = w.input > 0 ? Math.round((w.cached / w.input) * 100) : 0;
  return (
    <span className="flex items-baseline gap-2 text-[10px] tabular-nums text-muted-foreground">
      <span title="Requests (input+output tokens)">
        {formatCompactCount(w.requests)} req · {formatCompactCount(w.input + w.output)} tok
      </span>
      <span title="cached / input tokens" className="text-ok">cache {hit}%</span>
    </span>
  );
}

export function AccountCard({
  row,
  active = false,
  tokens,
}: { row: UsageRow; active?: boolean; tokens?: WindowTokens }) {
  const [expanded, setExpanded] = useState(false);
  const limited = (row.headline?.usedPct ?? 0) >= 100;
  const isPrimary = (w: UsageRow['windows'][number]) => {
    if (row.provider === 'claude' && /^fable$/i.test(w.label)) return false;
    return primaryLabel.test(w.label) || amountLabel.test(w.label) || row.headline?.windowLabel === w.label;
  };
  const now = Date.now();
  const age = row.fetchedAt ? Math.max(0, Math.floor((now - row.fetchedAt) / 60000)) : null;
  const extraWindows = row.windows.filter((w) => !isPrimary(w));
  const hasExtras = extraWindows.length > 0;
  // The header keeps only provider + account (token stats would collide with a
  // long name); stats live in the body, so they alone justify the expander.
  const hasTokens = !!tokens && (['5h', 'daily', 'weekly'] as const).some((k) => {
    const w = tokens[k];
    return !!w && w.input + w.output > 0;
  });
  const urgentResets = row.resets ? row.resets.filter((r) => resetCouponUrgency(r, now) !== 'normal') : [];
  const hasHiddenResets = row.resets != null && (row.resets.length === 0 || urgentResets.length < row.resets.length);
  const showToggle = hasExtras || hasTokens || hasHiddenResets || !!(row.error && row.windows.length);
  const isExpanded = expanded && showToggle;
  const visibleWindows = isExpanded ? row.windows : row.windows.filter(isPrimary);
  const visibleResets = row.resets == null ? null : isExpanded ? row.resets : urgentResets;
  return (
    <div
      className="compact-row"
      data-testid="account-row"
      data-active={active || undefined}
      data-expanded={isExpanded || undefined}
      style={active
        ? { borderColor: providerColor(row.provider), animation: `active-breath 2s ease-in-out infinite`, ['--active-color' as string]: providerColor(row.provider) }
        : limited
          ? { borderColor: 'var(--usage-danger)' }
          : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ProviderIcon provider={row.provider} size={13} />
          <span className="truncate text-[13px] font-semibold text-foreground" title={row.accountName}>{row.accountName}</span>
          <span className="hidden text-[10px] text-muted-foreground min-[390px]:inline">{row.provider}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {limited ? (
            <span
              className="rounded-full bg-danger/12 px-1.5 py-px text-[10px] font-medium text-danger"
              data-testid="limited-badge"
            >
              limited
            </span>
          ) : null}
          {row.error ? (
            <span
              className="rounded-full bg-warn/15 px-1.5 py-px text-[10px] font-medium text-warn"
              data-testid="stale-badge"
              title={row.error}
            >
              stale{age != null ? ' ' + age + 'm' : ''}
            </span>
          ) : null}
          {showToggle ? (
            <button
              type="button"
              className={cn('flex items-center justify-center rounded text-[10px] text-muted-foreground transition-colors hover:text-foreground',
                inMenuBar && '-my-1 -mr-1 size-6')}
              data-testid="expand-toggle"
              aria-label={inMenuBar ? `${isExpanded ? 'Collapse' : 'Expand'} ${row.accountName}` : undefined}
              aria-expanded={isExpanded}
              title={isExpanded ? 'Collapse' : `Show ${[hasExtras ? `${extraWindows.length} more window(s)` : '', hasHiddenResets ? 'resets' : '', hasTokens ? 'token stats' : '', row.error && row.windows.length ? 'error' : ''].filter(Boolean).join(' and ')}`}
              onClick={() => setExpanded((v) => !v)}
            >
              {!inMenuBar && (isExpanded ? 'Less' : 'Details')}
              <ChevronRightIcon className={cn('transition-transform', inMenuBar ? 'size-3.5' : 'size-3', isExpanded && 'rotate-90')} />
            </button>
          ) : null}
        </div>
      </div>
      {row.error && (isExpanded || !row.windows.length) ? (
        <p className="mt-1 break-words text-[11px] text-warn">{row.error}</p>
      ) : null}
      <div data-testid="win-list">
        {visibleWindows.map((w) => {
          // Credits are an amount, not a quota window: text only, no bar
          const credit = amountLabel.exec(w.label);
          return credit ? (
            <div key={w.label} className="mt-1.5 flex items-baseline justify-between gap-2" data-testid="credit-row">
              <span className="text-[11px] text-muted-foreground">{credit[1].toLowerCase()}</span>
              <span className="text-[11px] font-medium tabular-nums">{credit[2]}</span>
            </div>
          ) : (
          <UsageBar
            key={w.label}
            usedPct={w.usedPct}
            elapsedPct={w.elapsedPct}
            label={w.label}
            resetLabel={w.resetLabel}
          />
          );
        })}
        {visibleResets != null ? (
          isExpanded && row.resets?.length === 0 ? (
            <div className="mt-1.5 flex items-baseline justify-between gap-2" data-testid="reset-coupon-row" data-urgency="normal">
              <span className="text-[11px] text-muted-foreground">resets</span>
              <span className="text-[11px] font-medium tabular-nums text-muted-foreground">0 left</span>
            </div>
          ) : (
            visibleResets.map((r, i) => {
              const urgency = resetCouponUrgency(r, now);
              const expText = formatResetExpiry(r.expiresAt, now);
              const expMs = r.expiresAt ? Date.parse(r.expiresAt) : NaN;
              const titleLabel = r.label || 'resets';
              const title = Number.isFinite(expMs)
                ? `${titleLabel}: ${r.remaining} left, expires ${new Date(expMs).toLocaleString()}`
                : `${titleLabel}: ${r.remaining} left`;
              return (
                <div
                  key={`${r.label}-${r.expiresAt ?? 'none'}-${i}`}
                  className={cn(
                    'mt-1.5 flex items-baseline justify-between gap-2',
                    urgency === 'urgent' && '-mx-1.5 rounded bg-danger/12 px-1.5 py-0.5 text-danger',
                    urgency === 'soon' && '-mx-1.5 rounded bg-[var(--usage-orange-bg)] px-1.5 py-0.5 text-[var(--usage-orange)]',
                  )}
                  data-testid="reset-coupon-row"
                  data-urgency={urgency}
                  title={title}
                >
                  <span className={cn(
                    'truncate text-[11px]',
                    urgency === 'normal' ? 'text-muted-foreground' : 'font-semibold',
                  )}>
                    {titleLabel.toLowerCase()}
                  </span>
                  <span className={cn(
                    'shrink-0 text-[11px] tabular-nums',
                    urgency === 'normal' ? 'font-medium text-foreground' : 'font-semibold',
                  )}>
                    {r.remaining} left{expText ? (
                      urgency === 'normal'
                        ? <> · <span className="text-muted-foreground">{expText}</span></>
                        : ` · ${expText}`
                    ) : null}
                  </span>
                </div>
              );
            })
          )
        ) : null}
      </div>
      {isExpanded && hasTokens ? (
        <div className="mt-1.5 flex flex-col gap-0.5 border-t border-border pt-1.5" data-testid="token-windows">
          {(['5h', 'daily', 'weekly'] as const).filter((k) => tokens[k]).map((k) => (
            <div key={k} className="flex items-baseline justify-between gap-2">
              <span className="text-[10px] text-muted-foreground">{k === 'daily' ? '24h' : k === 'weekly' ? '7d' : '5h'}</span>
              <TokenMetrics w={tokens[k]} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
