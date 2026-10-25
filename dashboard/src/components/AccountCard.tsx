import { useState } from 'react';
import { ProviderIcon, providerColor } from '@/components/ProviderIcon';
import { UsageBar } from '@/components/UsageBar';
import type { TokenWindow } from '@/lib/api';
import { formatCompactCount } from '@/lib/utils';
import type { UsageRow } from '@/lib/api';

/** Quota-window labels always visible; anything else hides when collapsed.
 * agy pools arrive as "gemini (5h)" / "gemini (7d)" etc., cursor as total/auto/api. */
const PRIMARY_WINDOW = /^(5h|daily|weekly|7d|total|gemini \((5h|7d)\))$/;

interface WindowTokens {
  '5h'?: TokenWindow;
  daily?: TokenWindow;
  weekly?: TokenWindow;
}

function TokenMetrics({ w }: { w: TokenWindow }) {
  if (!w || w.input + w.output <= 0) {
    return <span className="font-mono text-[9px] text-[#6a6a6a]" />;
  }
  const hit = w.input > 0 ? Math.round((w.cached / w.input) * 100) : 0;
  const ratio = w.output > 0 ? Math.round(w.input / w.output) : null;
  return (
    <span className="flex items-baseline gap-2 font-mono text-[9px] tabular-nums text-[#9a9a9a]">
      <span title="Requests (input+output tokens)">
        {formatCompactCount(w.requests)} req · {formatCompactCount(w.input + w.output)} tok
      </span>
      <span title="cached / input tokens" className="text-[var(--usage-ok)]">cache {hit}%</span>
      <span title="input / output tokens">in/out {ratio != null ? `${ratio}:1` : '∞'}</span>
    </span>
  );
}

export function AccountCard({
  row,
  active = false,
  tokens,
}: { row: UsageRow; active?: boolean; tokens?: WindowTokens }) {
  const [expanded, setExpanded] = useState(false);
  const limited = row.windows.some((w) => w.usedPct >= 100);
  const extraWindows = row.windows.filter((w) => !PRIMARY_WINDOW.test(w.label));
  const hasExtras = extraWindows.length > 0;
  const visibleWindows = expanded ? row.windows : row.windows.filter((w) => PRIMARY_WINDOW.test(w.label));
  return (
    <div
      className="compact-row"
      data-testid="account-row"
      data-active={active || undefined}
      data-expanded={expanded || undefined}
      style={active
        ? { borderColor: providerColor(row.provider), animation: `active-breath 2s ease-in-out infinite`, ['--active-color' as string]: providerColor(row.provider) }
        : limited
          ? { borderColor: '#d84040' }
          : undefined}
    >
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
        <div className="flex shrink-0 items-center gap-1.5">
          <TokenMetrics w={tokens?.['5h'] ?? tokens?.daily} />
          {limited ? (
            <span
              className="rounded-full bg-muted px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-muted-foreground"
              data-testid="limited-badge"
            >
              limited
            </span>
          ) : null}
          {row.stale ? (
            <span
              className="rounded-full bg-muted px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-yellow-400"
              data-testid="stale-badge"
              title={row.retryAt ? `Last refresh failed (rate limit or outage); retrying after ${new Date(row.retryAt).toLocaleTimeString()}` : 'Last refresh failed; showing the previous values'}
            >
              stale
            </span>
          ) : null}
          {hasExtras ? (
            <button
              type="button"
              className="rounded px-1 font-mono text-[10px] text-[#7a7a7a] transition-colors hover:text-[#f0f0f0]"
              data-testid="expand-toggle"
              aria-expanded={expanded}
              title={expanded ? 'Collapse extra windows' : `Show ${extraWindows.length} more window(s)`}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? '▾' : '▸'}
            </button>
          ) : null}
        </div>
      </div>
      <div data-testid="win-list">
        {visibleWindows.map((w) => (
          <UsageBar
            key={w.label}
            usedPct={w.usedPct}
            elapsedPct={w.elapsedPct}
            label={w.label}
            resetLabel={w.resetLabel}
          />
        ))}
      </div>
      {expanded && tokens ? (
        <div className="mt-1 flex flex-col gap-0.5 border-t border-[#2a2a2a] pt-1" data-testid="token-windows">
          {(['daily', 'weekly'] as const).map((k) => (
            <div key={k} className="flex items-baseline justify-between gap-2">
              <span className="font-mono text-[10px] text-[#9a9a9a]">{k === 'daily' ? '24h' : '7d'}</span>
              <TokenMetrics w={tokens[k]} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
