import { useEffect, useMemo, useRef, useState } from 'react';

// Categorical slots in the validated order (dataviz reference palette, dark
// column; mid-tones that read on both the light and dark card). "Other" is gray.
export const SERIES_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9'];
const OTHER_COLOR = '#6b6b6b';
const SURFACE = 'var(--popover)';

export interface StackedSeries {
  id: string;
  label: string;
  /** Stable slot (position among all keys); slots past the palette fold into Other. */
  colorIndex: number;
}

interface Props {
  days: string[];
  series: StackedSeries[];
  /** value(day, seriesId) */
  value: (day: string, id: string) => number;
  unit: string;
  height?: number;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)));

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v)!;
}

/**
 * Daily totals stacked by series (API key). Each series keeps the color of its
 * stable `colorIndex` (not its rank); indexes past the palette fold into Other.
 */
export function StackedBars({ days, series, value, unit, height = 220 }: Props) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const shown = series.filter((s) => s.colorIndex < SERIES_COLORS.length);
  const rest = series.filter((s) => s.colorIndex >= SERIES_COLORS.length);
  const layers = useMemo(() => {
    const out = shown.map((s) => ({ id: s.id, label: s.label, color: SERIES_COLORS[s.colorIndex], v: (d: string) => value(d, s.id) }));
    if (rest.length) out.push({ id: '__other', label: `Other (${rest.length})`, color: OTHER_COLOR, v: (d: string) => rest.reduce((n, s) => n + value(d, s.id), 0) });
    return out;
  }, [series, value]);

  const pad = { l: 44, r: 12, t: 8, b: 24 };
  const plotW = width - pad.l - pad.r;
  const plotH = height - pad.t - pad.b;
  const totals = days.map((d) => layers.reduce((n, l) => n + l.v(d), 0));
  const max = niceMax(Math.max(0, ...totals));
  const slot = plotW / Math.max(1, days.length);
  const barW = Math.max(3, Math.min(28, slot - 4));
  const y = (v: number) => pad.t + plotH - (v / max) * plotH;
  const ticks = [0, max / 2, max];
  const labelEvery = Math.ceil(days.length / Math.max(1, Math.floor(plotW / 56)));

  return (
    <div ref={ref} className="relative w-full" data-testid="admin-daily-chart">
      <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        {layers.map((l) => (
          <span key={l.id} className="flex items-center gap-1.5">
            <i className="inline-block size-2.5 rounded-sm" style={{ background: l.color }} />
            {l.label}
          </span>
        ))}
      </div>
      <svg width={width} height={height} role="img" aria-label={`Daily ${unit} by API key`} onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={width - pad.r} y1={y(t)} y2={y(t)} style={{ stroke: 'var(--border)' }} strokeWidth={1} />
            <text x={pad.l - 6} y={y(t) + 3} textAnchor="end" fontSize={10} style={{ fill: 'var(--muted-foreground)' }}>{compact(t)}</text>
          </g>
        ))}
        {days.map((d, i) => {
          const cx = pad.l + slot * i + slot / 2;
          let base = 0;
          const segs = layers.map((l) => ({ l, v: l.v(d) })).filter((s) => s.v > 0);
          return (
            <g key={d}>
              {segs.map((s, j) => {
                const y0 = y(base);
                base += s.v;
                const y1 = y(base);
                const top = j === segs.length - 1;
                const h = Math.max(0, y0 - y1 - (top ? 0 : 2)); // 2px surface gap between segments
                return top ? (
                  <path key={s.l.id} fill={s.l.color}
                    d={`M${cx - barW / 2},${y0} V${y1 + Math.min(4, h)} Q${cx - barW / 2},${y1} ${cx - barW / 2 + Math.min(4, barW / 2)},${y1} H${cx + barW / 2 - Math.min(4, barW / 2)} Q${cx + barW / 2},${y1} ${cx + barW / 2},${y1 + Math.min(4, h)} V${y0} Z`} />
                ) : (
                  <rect key={s.l.id} x={cx - barW / 2} y={y1 + 2} width={barW} height={h} fill={s.l.color} />
                );
              })}
              {i % labelEvery === 0 ? (
                <text x={cx} y={height - 6} textAnchor="middle" fontSize={10} style={{ fill: 'var(--muted-foreground)' }}>{d.slice(5)}</text>
              ) : null}
              <rect x={pad.l + slot * i} y={pad.t} width={slot} height={plotH} fill="transparent" onMouseEnter={() => setHover(i)} />
            </g>
          );
        })}
        <line x1={pad.l} x2={width - pad.r} y1={y(0)} y2={y(0)} style={{ stroke: 'var(--faint)' }} strokeWidth={1} />
        {hover != null ? (
          <rect x={pad.l + slot * hover} y={pad.t} width={slot} height={plotH} style={{ fill: 'var(--foreground)' }} opacity={0.05} pointerEvents="none" />
        ) : null}
      </svg>
      {hover != null ? (
        <div
          className="pointer-events-none absolute z-10 min-w-40 rounded-md border border-border px-2.5 py-2 text-[11px] shadow-lg"
          style={{
            background: SURFACE,
            top: 28,
            left: Math.min(width - 180, Math.max(0, pad.l + slot * hover + slot / 2 + 10)),
          }}
        >
          <div className="mb-1 font-medium text-foreground">{days[hover]} · {compact(totals[hover])} {unit}</div>
          {layers.map((l) => ({ l, v: l.v(days[hover]) })).filter((s) => s.v > 0).map((s) => (
            <div key={s.l.id} className="flex items-center justify-between gap-3 text-muted-foreground">
              <span className="flex items-center gap-1.5"><i className="inline-block size-2 rounded-sm" style={{ background: s.l.color }} />{s.l.label}</span>
              <span className="tabular-nums text-foreground">{compact(s.v)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
