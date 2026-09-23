/** `asx usage history` / `asx usage chart` helpers — pure, unit-tested. */
import chalk from 'chalk';
import type { UsageHistoryRow } from './gateway/stats.js';

const REL: Record<string, number> = {
  s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000,
};

/**
 * Parse a `--from`/`--to` value: relative (`90m`, `24h`, `14d`, `2w`),
 * epoch (seconds or ms), or any `Date.parse`-able string. Throws on junk.
 */
export function parseTimeArg(s: string | undefined, now = Date.now()): number | undefined {
  if (s == null || s === '') return undefined;
  const t = s.trim();
  const rel = t.match(/^(\d+(?:\.\d+)?)([smhdw])$/i);
  if (rel) return now - Number(rel[1]) * REL[rel[2].toLowerCase()];
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n >= 1e12) return n;       // ms epoch
    if (n >= 1e9) return n * 1000; // s epoch
  }
  const parsed = Date.parse(t);
  if (Number.isNaN(parsed)) throw new Error(`invalid time '${s}' (use 14d, 24h, 2w, an ISO date, or an epoch)`);
  return parsed;
}

export function formatTs(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Which quota window an account's line charts. Weekly-ish windows first
 * (what `asx usage` is for), then monthly/total, then the most common label.
 */
export function pickWindowLabel(labels: string[]): string | undefined {
  if (!labels.length) return undefined;
  const find = (re: RegExp) => labels.find((l) => re.test(l.toLowerCase()));
  return find(/gemini.*(week|7d)|(week|7d).*gemini/)
    ?? find(/^(7d|7-day|week|weekly)$/)
    ?? find(/week|7d/)
    ?? find(/^gemini$/)
    ?? find(/^session$/)
    ?? find(/gemini/)
    ?? find(/session/)
    ?? find(/month|30d|total|billing|period/)
    ?? labels[0];
}

export interface ChartSeries {
  /** Legend text — the account alias. */
  name: string;
  /** Window label this series plots (e.g. `7d`). */
  label: string;
  points: Array<{ ts: number; pct: number; resetsAt?: number }>;
}

/**
 * Group history rows into one series per account. `window` forces a label;
 * without it each account uses pickWindowLabel over its own labels.
 */
function matchesSeriesLabel(rowLabel: string, targetLabel: string): boolean {
  if (rowLabel === targetLabel) return true;
  const a = rowLabel.toLowerCase();
  const b = targetLabel.toLowerCase();
  if (a === b) return true;
  if ((a === 'gemini' || a === 'session' || a === 'gemini (7d)') &&
      (b === 'gemini' || b === 'session' || b === 'gemini (7d)')) return true;
  return false;
}

export function buildChartSeries(rows: UsageHistoryRow[], window?: string): ChartSeries[] {
  const byAccount = new Map<string, UsageHistoryRow[]>();
  for (const r of rows) {
    const arr = byAccount.get(r.account) ?? [];
    arr.push(r);
    byAccount.set(r.account, arr);
  }
  const series: ChartSeries[] = [];
  for (const account of [...byAccount.keys()].sort((a, b) => a.localeCompare(b))) {
    const acctRows = byAccount.get(account)!;
    let label = window;
    if (!label) {
      // Rank labels by frequency so the fallback is the most-reported window.
      const counts = new Map<string, number>();
      for (const r of acctRows) counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
      const labels = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([l]) => l);
      label = pickWindowLabel(labels);
    }
    const pts = acctRows
      .filter((r) => matchesSeriesLabel(r.label, label!))
      .map((r) => {
        const resetsAt = r.resetsAt ? Date.parse(r.resetsAt) : NaN;
        return Number.isFinite(resetsAt) ? { ts: r.ts, pct: r.pct, resetsAt } : { ts: r.ts, pct: r.pct };
      })
      .sort((a, b) => a.ts - b.ts);
    if (pts.length) series.push({ name: account, label: label || '', points: pts });
  }
  return series;
}

/** Per-series ink color names, reused by the legend. */
const SERIES_COLORS = [
  'cyan', 'green', 'yellow', 'magenta', 'red',
  'blue', 'white', 'cyanBright', 'greenBright', 'yellowBright',
];

export function seriesColor(i: number): string {
  return SERIES_COLORS[i % SERIES_COLORS.length];
}

export interface UsageChartOptions {
  fromMs: number;
  toMs: number;
  /** Plot columns — one resampled value per column. Default 76. */
  width?: number;
  /** Plot rows (each row = 5 vertical levels in ink-chart). Default 21.
   *  Snapped up to the nearest 10k+1 so the per-10% y labels space evenly. */
  height?: number;
}

/** Props handed to @pppp606/ink-chart's <LineGraph> (kept loose — .ts, no JSX). */
export interface LineGraphProps {
  data: Array<{ values: number[]; color: string }>;
  width: number;
  height: number;
  yDomain: [number, number];
  showYAxis: boolean;
  yLabels: number[];
  xLabels: string[];
}

/** Very faint color for the per-10% horizontal guide lines. */
const GUIDE_COLOR = '#333333';
const GUIDE_STEPS = [10, 20, 30, 40, 50, 60, 70, 80, 90];

export interface UsageChartSpec {
  props: LineGraphProps;
  /** Per-series labels placed at the right margin on the row of each line's last point. */
  endLabels: ChartEndLabel[];
}

/** Replicates ink-chart's value→row mapping (positionToRowAndSub, 5 levels/row) so end labels align with the lines. */
export function chartRowOfPct(pct: number, height: number): number {
  const totalLevels = Math.max(1, height) * 5;
  const clamped = Math.max(0, Math.min(1, pct / 100));
  const position = Math.round(clamped * (totalLevels - 1));
  return Math.max(0, Math.min(height - 1, Math.floor((totalLevels - 1 - position) / 5)));
}

export interface ChartEndLabel {
  row: number;
  color: string;
  text: string;
  /** Account alias — used to rebuild a shorter label on narrow terminals. */
  name: string;
  /** Last observed percentage — NaN when the series has no points. */
  pct: number;
}

function colorizeLabel(color: string, text: string): string {
  if (color.startsWith('#')) return chalk.hex(color)(text);
  const fn = (chalk as unknown as Record<string, ((s: string) => string) | undefined>)[color];
  return fn ? fn(text) : text;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** Visible length of a frame line, ignoring ANSI SGR codes. */
export function visibleLength(s: string): number {
  return s.replace(ANSI_RE, '').length;
}

/**
 * Resolves label rows: each label wants its series' last-point row; same-row
 * collisions nudge down to the next free row, then up. Higher-usage labels
 * are placed first so they keep the exact row — the result reads sorted by
 * usage top-to-bottom.
 */
function resolveLabelRows(labels: ChartEndLabel[], height: number): Map<number, ChartEndLabel[]> {
  const used = new Set<number>();
  const byRow = new Map<number, ChartEndLabel[]>();
  const sorted = [...labels].sort((a, b) => (Number.isNaN(b.pct) ? -1 : b.pct) - (Number.isNaN(a.pct) ? -1 : a.pct));
  for (const l of sorted) {
    let r = l.row;
    while (r + 1 < height && used.has(r)) r++;
    if (used.has(r)) {
      r = l.row;
      while (r - 1 >= 0 && used.has(r)) r--;
    }
    if (!used.has(r)) used.add(r);
    const arr = byRow.get(r) ?? [];
    arr.push(l);
    byRow.set(r, arr);
  }
  return byRow;
}

/**
 * Appends right-margin labels to a captured ink LineGraph frame at each
 * series' last-point row. Same-row collisions nudge down to the next free
 * row (then up) rather than joining labels on one line.
 */
export function annotateChartFrame(frame: string, height: number, labels: ChartEndLabel[]): string {
  const lines = frame.split('\n');
  const byRow = resolveLabelRows(labels, height);
  for (const [row, rowLabels] of byRow) {
    if (row < 0 || row >= height || lines[row] === undefined) continue;
    lines[row] += ' ' + rowLabels.map((l) => colorizeLabel(l.color, l.text)).join(chalk.dim(', '));
  }
  return lines.join('\n');
}

/**
 * Wide-terminal layout: chart on the left, an account panel on the right.
 * Each entry sits at the row of its series' last point so it lines up with
 * the line it describes (which also orders the panel by usage desc);
 * collisions nudge down. `chartWidth` is the frame's visible width
 * (y gutter + plot columns).
 */
export function renderChartWithPanel(frame: string, chartWidth: number, height: number, entries: ChartEndLabel[]): string {
  const lines = frame.split('\n');
  const byRow = resolveLabelRows(entries, height);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const chart = lines[i];
    const es = byRow.get(i);
    if (!es) { out.push(chart); continue; }
    const pad = Math.max(0, chartWidth - visibleLength(chart));
    out.push(chart + ' '.repeat(pad) + '  ' + es.map((l) => `${colorizeLabel(l.color, '■')} ${colorizeLabel(l.color, l.text)}`).join('  '));
  }
  return out.join('\n');
}

/**
 * Linear-interpolated resample of a (ts, pct) series onto `width` evenly
 * spaced columns — ink-chart's LineGraph takes only uniform `values`, no
 * x positions. Columns with no observed data (before the first sample or
 * after the last) are 0, not an invented edge value.
 *
 * Usage only grows within a window, so a drop between samples is a reset and
 * is never interpolated: the line holds the old value until the window's
 * known reset time, then climbs from 0 to the next sample. Without a known
 * reset time in the gap it holds until the next sample and drops there.
 */
export function resampleSeries(
  points: Array<{ ts: number; pct: number; resetsAt?: number }>,
  fromMs: number,
  toMs: number,
  width: number,
): number[] {
  const range = toMs - fromMs;
  const last = points[points.length - 1];
  const clamp = (v: number) => Math.max(0, Math.min(100, v));
  const out = new Array<number>(width);
  let i = 0;
  for (let c = 0; c < width; c++) {
    const t = fromMs + (width === 1 ? range / 2 : (c / (width - 1)) * range);
    if (t < points[0].ts || t > last.ts) { out[c] = 0; continue; }
    while (i + 1 < points.length && points[i + 1].ts <= t) i++;
    const a = points[i];
    const b = points[i + 1];
    if (!b || b.ts === a.ts) { out[c] = clamp(a.pct); continue; }
    if (b.pct < a.pct) {
      const r = a.resetsAt;
      if (r != null && r > a.ts && r < b.ts) {
        out[c] = clamp(t < r ? a.pct : (b.pct * (t - r)) / (b.ts - r));
      } else {
        out[c] = clamp(a.pct);
      }
      continue;
    }
    out[c] = clamp(a.pct + ((b.pct - a.pct) * (t - a.ts)) / (b.ts - a.ts));
  }
  return out;
}

/**
 * Build the LineGraph spec for `asx usage chart`: one resampled series per
 * account, y fixed to 0–100%, x labels formatted to the range so adjacent
 * ticks stay distinct. Returns null when there's nothing to draw.
 */
export function buildLineGraphSpec(series: ChartSeries[], opts: UsageChartOptions): UsageChartSpec | null {
  const width = Math.max(10, Math.floor(opts.width ?? 76));
  // ink-chart puts a numeric y label at round((1 - v/max) * (height-1)), so
  // heights ≡ 1 (mod 10) give the per-10% marks a uniform row gap. The
  // requested height is a minimum — snap up (15→21, 21→21, 4→11).
  const height = Math.max(11, Math.ceil((Math.max(4, Math.floor(opts.height ?? 21)) - 1) / 10) * 10 + 1);
  const { fromMs, toMs } = opts;
  const range = toMs - fromMs;
  const drawable = series.filter((s) => s.points.length > 0);
  if (!drawable.length || !(range > 0)) return null;

  const fmt = (ts: number) => {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, '0');
    const day = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    if (range <= 86_400_000) return `${p(d.getHours())}:${p(d.getMinutes())}`;
    return range <= 4 * 86_400_000 ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}` : day;
  };
  const labelLen = fmt(toMs).length;
  const tickCount = Math.max(2, Math.min(6, Math.floor(width / (labelLen + 4))));
  const xLabels = Array.from({ length: tickCount }, (_, i) =>
    fmt(fromMs + (i / (tickCount - 1)) * range));

  return {
    props: {
      data: [
        ...drawable.map((s, si) => ({
          values: resampleSeries(s.points, fromMs, toMs, width),
          color: seriesColor(si),
        })),
        // Per-10% guide lines drawn as constant series. LineGraph gives
        // earlier series priority per cell, so guides go last — real data
        // wins wherever they cross.
        ...GUIDE_STEPS.map((v) => ({
          values: new Array<number>(width).fill(v),
          color: GUIDE_COLOR,
        })),
      ],
      width,
      height,
      yDomain: [0, 100],
      showYAxis: true,
      // Numbers position at their actual Y values → a marker every 10%.
      yLabels: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
      xLabels,
    },
    endLabels: drawable.map((s, si) => {
      const last = s.points[s.points.length - 1];
      const pct = last ? last.pct : NaN;
      return {
        row: chartRowOfPct(Number.isNaN(pct) ? 0 : pct, height),
        color: seriesColor(si),
        name: s.name,
        pct,
        text: `${s.name}${s.label ? ` (${s.label})` : ''} — ${last ? `${pct.toFixed(1)}%` : 'no data'}`,
      };
    }),
  };
}
