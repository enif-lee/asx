import { detectColorMode, legend, lineChart, type ColorMode } from '@chartist-js/terminal';
import chalk from 'chalk';
import { FixedScaleAxis } from 'chartist';
import type { UsagePoint } from '../store/sqlite.js';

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

export function matchesSeriesLabel(rowLabel: string, targetLabel: string): boolean {
  if (rowLabel === targetLabel) return true;
  const a = rowLabel.toLowerCase();
  const b = targetLabel.toLowerCase();
  if (a === b) return true;
  if ((a === 'gemini' || a === 'session' || a === 'gemini (7d)') &&
      (b === 'gemini' || b === 'session' || b === 'gemini (7d)')) return true;
  return false;
}

export interface ChartSeries {
  account: string;
  label: string;
  points: UsagePoint[];
}

/**
 * Group history points into one sorted series per account. `window` forces a label;
 * without it each account ranks labels by frequency and uses pickWindowLabel.
 */
export function seriesFor(points: UsagePoint[], window?: string): ChartSeries[] {
  const byAccount = new Map<string, UsagePoint[]>();
  for (const point of points) {
    let arr = byAccount.get(point.account);
    if (!arr) byAccount.set(point.account, arr = []);
    arr.push(point);
  }
  const series: ChartSeries[] = [];
  for (const account of [...byAccount.keys()].sort((a, b) => a.localeCompare(b))) {
    const acctRows = byAccount.get(account)!;
    let label = window;
    if (!label) {
      const counts = new Map<string, number>();
      for (const r of acctRows) counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
      const labels = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([l]) => l);
      label = pickWindowLabel(labels);
    }
    if (!label) continue;
    const pts = acctRows
      .filter((r) => matchesSeriesLabel(r.label, label!))
      .sort((a, b) => a.ts - b.ts);
    if (pts.length) series.push({ account, label, points: pts });
  }
  return series;
}

/** Shared hex palette used by both @chartist-js/terminal lineChart and right-side labels. */
export const SERIES_PALETTE = [
  '#00d7ff',
  '#00d75f',
  '#ffd700',
  '#ff5fff',
  '#ff5f5f',
  '#5f87ff',
  '#e4e4e4',
  '#5fffff',
  '#55ff55',
  '#ffff5f',
] as const;

const Y_GUTTER = 5; // "100% " = 5 cells (axisY.offset = 40px @ CELL_WIDTH = 8px)
const RESET_JITTER_MS = 5 * 60_000;
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const WORK_START_HOUR = 10;
const WORK_END_HOUR = 19;

export type EstimateMode = 'linear' | 'work' | 'simple' | 'text';

export interface EstimateCycle {
  start: number;
  end: number;
}

export interface EstimateSubLabel {
  text: string;
  alert: boolean;
}

function normalizeLegendWindowLabel(label: string): string {
  const trimmed = label.trim();
  const geminiWin = trimmed.match(/^gemini\s*\(([^)]+)\)$/i);
  if (geminiWin) {
    const inner = geminiWin[1]!.trim();
    if (inner) return inner;
  }
  return trimmed;
}

export function formatSeriesLegendLabel(
  account: string,
  label: string,
  pct: number,
): string {
  const displayLabel = normalizeLegendWindowLabel(label);
  if (!Number.isFinite(pct)) {
    return `${account}${displayLabel ? `(${displayLabel})` : ''} no data`;
  }
  const pctStr = `${pct.toFixed(1)}%`;
  return displayLabel ? `${account} ${pctStr}(${displayLabel})` : `${account} ${pctStr}`;
}

/**
 * Second-line estimate status label for estimate chart modes:
 * - `pct >= 100`: `est. N.0% limited` (alert/red)
 * - `pct > estPct`: `est. N.0% exceeded` (alert/red)
 * - otherwise: `est. N.0%` (neutral)
 */
export function formatEstimateSubLabel(pct: number, estPct: number | null): EstimateSubLabel | null {
  if (!Number.isFinite(pct) || estPct == null || !Number.isFinite(estPct)) return null;
  const estStr = `est. ${estPct.toFixed(1)}%`;
  if (pct >= 100) return { text: `${estStr} limited`, alert: true };
  if (pct > estPct) return { text: `${estStr} exceeded`, alert: true };
  return { text: estStr, alert: false };
}

export function windowDurationMs(label: string): number | null {
  const l = label.trim().toLowerCase();
  if (!l) return null;
  if (/^(5h|five[- _]?hour|(gemini|argon|claude)\s*\(5h\))$/.test(l)) return 5 * 3_600_000;
  if (/^(7d|7-day|week|weekly|(gemini|argon|claude)\s*\(7d\)|sonnet|opus|fable)$/.test(l)) return 7 * 86_400_000;
  if (/^(daily|24h|1d)$/.test(l)) return 86_400_000;
  if (/^(monthly|30d)$/.test(l)) return 30 * 86_400_000;
  return null;
}

/**
 * Total working-hour milliseconds (Mon–Fri 10:00–19:00 local time) within `[startMs, endMs]`.
 */
export function workTimeMs(startMs: number, endMs: number): number {
  if (!(endMs > startMs)) return 0;
  const sDate = new Date(startMs);
  let cur = new Date(sDate.getFullYear(), sDate.getMonth(), sDate.getDate());
  let total = 0;
  while (cur.getTime() < endMs) {
    const y = cur.getFullYear();
    const m = cur.getMonth();
    const d = cur.getDate();
    const dow = cur.getDay();
    if (dow >= 1 && dow <= 5) {
      const ws = new Date(y, m, d, WORK_START_HOUR, 0, 0, 0).getTime();
      const we = new Date(y, m, d, WORK_END_HOUR, 0, 0, 0).getTime();
      const lo = Math.max(startMs, ws);
      const hi = Math.min(endMs, we);
      if (hi > lo) total += hi - lo;
    }
    cur = new Date(y, m, d + 1);
  }
  return total;
}

/**
 * Estimate percentage (0..100) at timestamp `ts` within `[cycleStart, cycleEnd]`.
 * - `linear`: uniform wall-clock pace across the cycle.
 * - `work`: climbs only during Mon–Fri 10:00–19:00 local time and stays flat during off-hours/weekends
 *   (falls back to linear when a cycle has 0 working hours, e.g. a weekend 5h window).
 */
export function estimatePctAt(
  ts: number,
  cycleStart: number,
  cycleEnd: number,
  mode: EstimateMode,
): number {
  if (!(cycleEnd > cycleStart)) return 0;
  if (ts <= cycleStart) return 0;
  if (ts >= cycleEnd) return 100;
  if (mode === 'work') {
    const totalWork = workTimeMs(cycleStart, cycleEnd);
    if (totalWork > 0) {
      return Math.max(0, Math.min(100, (workTimeMs(cycleStart, ts) / totalWork) * 100));
    }
  }
  return Math.max(0, Math.min(100, ((ts - cycleStart) / (cycleEnd - cycleStart)) * 100));
}

export function inferEstimateCycles(
  points: UsagePoint[],
  label: string,
  from: number,
  to: number,
): EstimateCycle[] {
  const winMs = windowDurationMs(label);
  if (!winMs || !(to > from)) return [];

  const resets: number[] = [];
  for (const p of points) {
    if (!p.resetsAt) continue;
    const ms = Date.parse(p.resetsAt);
    if (!Number.isFinite(ms)) continue;
    resets.push(ms);
  }
  if (!resets.length) return [];
  resets.sort((a, b) => a - b);

  // Deduplicate resets within RESET_JITTER_MS (keeping latest observed timestamp per cycle)
  const uniqueResets: number[] = [];
  for (const r of resets) {
    const last = uniqueResets[uniqueResets.length - 1];
    if (last !== undefined && Math.abs(r - last) <= RESET_JITTER_MS) {
      uniqueResets[uniqueResets.length - 1] = r;
    } else {
      uniqueResets.push(r);
    }
  }

  const observed: EstimateCycle[] = uniqueResets.map((end) => ({ start: end - winMs, end }));

  // Fill multi-cycle gaps between observed resets (e.g. a missed poll period)
  const cycles: EstimateCycle[] = [];
  let gapGuard = 0;
  for (const c of observed) {
    const prev = cycles[cycles.length - 1];
    if (prev && c.start - prev.end >= winMs) {
      let cursor = prev.end;
      while (c.start - cursor >= winMs && gapGuard++ < 200) {
        cycles.push({ start: cursor, end: cursor + winMs });
        cursor += winMs;
      }
    }
    cycles.push(c);
  }

  // Extrapolate backward/forward by winMs so the visible [from, to] range is covered cleanly
  let guard = 0;
  while (cycles[0]!.start > from && guard++ < 200) {
    const end = cycles[0]!.start;
    cycles.unshift({ start: end - winMs, end });
  }
  guard = 0;
  while (cycles[cycles.length - 1]!.end < to && guard++ < 200) {
    const start = cycles[cycles.length - 1]!.end;
    cycles.push({ start, end: start + winMs });
  }

  return cycles.filter((c) => c.end > from && c.start < to);
}

/**
 * True when two visible estimate cycle lists align within `RESET_JITTER_MS`
 * across every rendered cycle (no single-cycle hash collision or boundary split).
 */
export function estimateCyclesMatch(a: EstimateCycle[], b: EstimateCycle[]): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      Math.abs(a[i]!.start - b[i]!.start) > RESET_JITTER_MS ||
      Math.abs(a[i]!.end - b[i]!.end) > RESET_JITTER_MS
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Build piecewise-exact polyline segments for a series's estimate guideline inside `[from, to]`.
 * Each segment corresponds to one reset cycle (clipped at the next cycle's start so early resets
 * never draw overlapping crossing guidelines); in `work` mode, knots are placed at every
 * Mon–Fri 10:00 and 19:00 boundary so off-hour plateaus and working-hour slopes are exact.
 */
export function buildEstimateSegments(
  points: UsagePoint[],
  label: string,
  from: number,
  to: number,
  mode: EstimateMode,
): { cycles: EstimateCycle[]; renderedCycles: EstimateCycle[]; segments: Array<Array<{ ts: number; pct: number }>> } {
  const cycles = inferEstimateCycles(points, label, from, to);
  if (!cycles.length) return { cycles: [], renderedCycles: [], segments: [] };

  const renderedCycles: EstimateCycle[] = [];
  const segments: Array<Array<{ ts: number; pct: number }>> = [];
  for (let ci = 0; ci < cycles.length; ci++) {
    const c = cycles[ci]!;
    const nextStart = cycles[ci + 1]?.start ?? Infinity;
    const t0 = Math.max(from, c.start);
    const t1 = Math.min(to, c.end, nextStart);
    if (!(t1 > t0)) continue;

    const knots: number[] = [t0];
    if (mode === 'work') {
      const sDate = new Date(t0);
      let cur = new Date(sDate.getFullYear(), sDate.getMonth(), sDate.getDate());
      while (cur.getTime() < t1) {
        const y = cur.getFullYear();
        const m = cur.getMonth();
        const d = cur.getDate();
        const dow = cur.getDay();
        if (dow >= 1 && dow <= 5) {
          const ws = new Date(y, m, d, WORK_START_HOUR, 0, 0, 0).getTime();
          const we = new Date(y, m, d, WORK_END_HOUR, 0, 0, 0).getTime();
          if (ws > t0 && ws < t1) knots.push(ws);
          if (we > t0 && we < t1) knots.push(we);
        }
        cur = new Date(y, m, d + 1);
      }
    }
    knots.push(t1);
    knots.sort((a, b) => a - b);

    const seg: Array<{ ts: number; pct: number }> = [];
    for (const ts of knots) {
      if (seg.length && seg[seg.length - 1]!.ts === ts) continue;
      seg.push({ ts, pct: estimatePctAt(ts, c.start, c.end, mode) });
    }
    if (seg.length >= 2) {
      renderedCycles.push({ start: t0, end: t1 });
      segments.push(seg);
    }
  }

  return { cycles, renderedCycles, segments };
}

export function estimateAtTime(cycles: EstimateCycle[], ts: number, mode: EstimateMode): number | null {
  for (let i = cycles.length - 1; i >= 0; i--) {
    const c = cycles[i]!;
    if (ts >= c.start && ts <= c.end) {
      return estimatePctAt(ts, c.start, c.end, mode);
    }
  }
  return null;
}

export function estimateHeaderSuffix(mode?: EstimateMode): string {
  if (!mode) return '';
  if (mode === 'work') return '  [est: work 10-19]';
  if (mode === 'simple') return '  [est: simple]';
  if (mode === 'text') return '  [est: text]';
  return '  [est: linear]';
}

export const emptyHistory = 'No quota history in this range. Run `asx u -r` to collect a sample.';

export interface ChartEndLabel {
  row: number;
  colorIndex: number;
  text: string;
  name: string;
  pct: number;
  estPct?: number | null;
  subLabel?: EstimateSubLabel | null;
  /** Internal: marks a rendered second-line estimate row in wide Braille mode. */
  isSubRow?: boolean;
  alert?: boolean;
}

export function visibleLength(s: string): number {
  return Bun.stringWidth(s.replace(ANSI_RE, ''));
}

function clampPct(pct: number): number {
  return Math.max(0, Math.min(100, pct));
}

/** Snap requested height to 10k+1 rows so 0%–100% every-10% marks space evenly. */
export function snapChartHeight(height: number, maxPlotRows = Infinity): number {
  const req = Math.max(4, Math.floor(height));
  if (!Number.isFinite(maxPlotRows)) {
    return Math.max(11, Math.ceil((req - 1) / 10) * 10 + 1);
  }
  const cap = Math.max(1, Math.floor(maxPlotRows));
  const snappedReq = Math.max(11, Math.ceil((req - 1) / 10) * 10 + 1);
  const target = Math.min(snappedReq, cap);
  if (target < 11) return target;
  return Math.floor((target - 1) / 10) * 10 + 1;
}

export function chartRowOfPct(pct: number, plotRows: number): number {
  if (plotRows <= 1) return 0;
  const clamped = clampPct(pct);
  return Math.max(0, Math.min(plotRows - 1, Math.round(((100 - clamped) / 100) * (plotRows - 1))));
}

/**
 * Resolves right-margin label rows: sorts by usage descending so higher-usage
 * accounts sit above lower-usage ones, preserves monotonic top-to-bottom order
 * without inverting low-% labels above higher-% ones, and packs overflows only
 * when there are more series than plot rows.
 */
function resolveLabelRows(
  labels: ChartEndLabel[],
  height: number,
  twoLine = false,
): Map<number, ChartEndLabel[]> {
  const byRow = new Map<number, ChartEndLabel[]>();
  if (!labels.length || height <= 0) return byRow;
  const sorted = [...labels].sort((a, b) => (Number.isNaN(b.pct) ? -1 : b.pct) - (Number.isNaN(a.pct) ? -1 : a.pct));

  const useTwoLine = twoLine && sorted.some((l) => l.subLabel) && sorted.length * 2 <= height;
  if (useTwoLine) {
    const step = 2;
    const rows = new Array<number>(sorted.length);
    for (let i = 0; i < sorted.length; i++) {
      const desired = Math.max(0, Math.min(height - step, sorted[i]!.row));
      rows[i] = i === 0 ? desired : Math.max(desired, rows[i - 1]! + step);
    }
    if (rows[rows.length - 1]! > height - step) {
      rows[rows.length - 1] = height - step;
      for (let i = rows.length - 2; i >= 0; i--) {
        rows[i] = Math.min(rows[i]!, rows[i + 1]! - step);
      }
    }
    for (let i = 0; i < sorted.length; i++) {
      const r = rows[i]!;
      const item = sorted[i]!;
      byRow.set(r, [item]);
      if (item.subLabel && r + 1 < height) {
        byRow.set(r + 1, [{
          row: r + 1,
          colorIndex: item.colorIndex,
          name: item.name,
          pct: item.pct,
          text: item.subLabel.text,
          isSubRow: true,
          alert: item.subLabel.alert,
        }]);
      }
    }
    return byRow;
  }

  const rows = new Array<number>(sorted.length);
  if (sorted.length <= height) {
    // Forward pass: place at desired row, pushing down to avoid collisions.
    for (let i = 0; i < sorted.length; i++) {
      const desired = Math.max(0, Math.min(height - 1, sorted[i]!.row));
      rows[i] = i === 0 ? desired : Math.max(desired, rows[i - 1]! + 1);
    }
    // Backward pass: if pushed past bottom, shift the packed block back up monotonically.
    if (rows[rows.length - 1]! >= height) {
      rows[rows.length - 1] = height - 1;
      for (let i = rows.length - 2; i >= 0; i--) {
        rows[i] = Math.min(rows[i]!, rows[i + 1]! - 1);
      }
    }
  } else {
    // More labels than rows: distribute evenly across [0, height - 1] in descending usage order.
    for (let i = 0; i < sorted.length; i++) {
      rows[i] = Math.min(height - 1, Math.floor((i * height) / sorted.length));
    }
  }

  for (let i = 0; i < sorted.length; i++) {
    const r = rows[i]!;
    const arr = byRow.get(r) ?? [];
    arr.push(sorted[i]!);
    byRow.set(r, arr);
  }
  return byRow;
}

/**
 * Extract the exact ANSI SGR foreground prefix that @chartist-js/terminal emits
 * for each series in `colorMode`, ensuring lines and panel markers always match.
 */
function seriesSgrPrefixes(count: number, colorMode: ColorMode): string[] {
  if (colorMode === 'none' || count <= 0) return Array(count).fill('');
  const raw = legend(
    { series: Array.from({ length: count }, (_, i) => ({ name: String(i) })) },
    { color: colorMode, palette: SERIES_PALETTE, columns: 10_000 },
  );
  const matches = [...raw.matchAll(/(\x1b\[[0-9;]*m)■\x1b\[0m/g)].map((m) => m[1]);
  return Array.from({ length: count }, (_, i) => matches[i] ?? '');
}

function colorize(prefix: string, text: string): string {
  return prefix ? `${prefix}${text}\x1b[0m` : text;
}

function maxPanelRowWidth(byRow: Map<number, ChartEndLabel[]>, wide: boolean): number {
  const hasAnySubRow = [...byRow.values()].some((es) => es.some((l) => l.isSubRow));
  let max = 0;
  for (const es of byRow.values()) {
    const w = es.reduce((sum, l, idx) => {
      const inlineSub =
        !l.isSubRow && l.subLabel && (!wide || !hasAnySubRow)
          ? 1 + Bun.stringWidth(l.subLabel.text)
          : 0;
      const itemW = (wide ? 2 : 0) + Bun.stringWidth(l.text) + inlineSub;
      return sum + (idx > 0 ? 2 : 0) + itemW;
    }, 0);
    if (w > max) max = w;
  }
  return max;
}

/**
 * Append right-side account panel (`■ account N.0%(7d)`, plus optional 2nd-line estimate status)
 * on wide terminals or inline end labels on narrow terminals, aligned to each line's ending row.
 */
export function attachEndLabels(
  lines: string[],
  chartWidth: number,
  plotRows: number,
  byRow: Map<number, ChartEndLabel[]>,
  prefixes: string[],
  wide: boolean,
  colorMode: ColorMode,
): string[] {
  const out = [...lines];
  while (out.length < plotRows) out.push('');
  const redPrefix = colorMode === 'none' ? '' : '\x1b[31m';
  const dimPrefix = colorMode === 'none' ? '' : '\x1b[2m';
  const hasAnySubRow = [...byRow.values()].some((es) => es.some((l) => l.isSubRow));
  for (let i = 0; i < plotRows; i++) {
    const es = byRow.get(i);
    if (!es) continue;
    const base = out[i] ?? '';
    const pad = Math.max(0, chartWidth - visibleLength(base));
    if (wide) {
      const panel = es
        .map((l) => {
          if (l.isSubRow) {
            return `  ${colorize(l.alert ? redPrefix : dimPrefix, l.text)}`;
          }
          const p = prefixes[l.colorIndex] ?? '';
          const main = `${colorize(p, '■')} ${colorize(p, l.text)}`;
          if (!hasAnySubRow && l.subLabel) {
            return `${main} ${colorize(l.subLabel.alert ? redPrefix : dimPrefix, l.subLabel.text)}`;
          }
          return main;
        })
        .join('  ');
      out[i] = base + ' '.repeat(pad) + '  ' + panel;
    } else {
      const sep = colorMode === 'none' ? ', ' : chalk.dim(', ');
      const inline = es
        .map((l) => {
          const main = colorize(prefixes[l.colorIndex] ?? '', l.text);
          if (l.subLabel) {
            return `${main} ${colorize(l.subLabel.alert ? redPrefix : dimPrefix, l.subLabel.text)}`;
          }
          return main;
        })
        .join(sep);
      out[i] = base + ' '.repeat(pad) + ' ' + inline;
    }
  }
  return out;
}

function parseResetMs(resetsAt: string | null | undefined): number | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt);
  return Number.isFinite(ms) ? ms : null;
}

export interface SeriesPlotPoint {
  x: number;
  y: number;
  /** True on the endpoint of a vertical drop back to 0% caused by a quota reset. */
  resetDrop?: boolean;
}

/**
 * Convert an account's sorted samples into Chartist `{ x, y }` coordinates with
 * reset-aware sawtooth drops back to 0%. Usage only grows within a quota window,
 * so a drop or elapsed reset time holds the prior level until the reset instant
 * (or the next sample when reset time is unknown), drops vertically to 0%, and
 * climbs from 0% to the next sample without breaking the line.
 */
export function buildSeriesPoints(
  points: UsagePoint[],
  from: number,
  to: number,
  plotCols: number,
): Array<SeriesPlotPoint | null> {
  const inRange = points.filter((p) => p.ts >= from && p.ts <= to && Number.isFinite(p.pct));
  if (!inRange.length) return [];

  const dotStepMs = Math.max(1, (to - from) / Math.max(2, plotCols * 2));
  const out: SeriesPlotPoint[] = [{ x: inRange[0]!.ts, y: clampPct(inRange[0]!.pct) }];

  for (let i = 1; i < inRange.length; i++) {
    const prev = inRange[i - 1]!;
    const next = inRange[i]!;
    const prevPct = clampPct(prev.pct);
    const nextPct = clampPct(next.pct);
    const prevReset = parseResetMs(prev.resetsAt);
    const nextReset = parseResetMs(next.resetsAt);

    const sameCycle =
      prevReset != null && nextReset != null && Math.abs(nextReset - prevReset) <= RESET_JITTER_MS;
    const resetElapsed = prevReset != null && prevReset > prev.ts && prevReset <= next.ts;
    const cycleChanged =
      prevReset != null && nextReset != null && Math.abs(nextReset - prevReset) > RESET_JITTER_MS;
    // Small dips inside the exact same reset cycle (e.g. rolling-window/rounding
    // adjustments like 21.5% -> 20.6%) are not resets; only treat a drop as a reset
    // when the cycle changed/elapsed, resetsAt is unknown, it hits 0%, or drops >=10pp.
    const droppedAsReset = nextPct < prevPct && (!sameCycle || nextPct === 0 || prevPct - nextPct >= 10);

    if (droppedAsReset || resetElapsed || cycleChanged) {
      if (prevReset != null && prevReset > prev.ts && prevReset <= next.ts) {
        out.push({ x: prevReset, y: prevPct });
        if (prevPct > 0) out.push({ x: prevReset, y: 0, resetDrop: true });
        if (prevReset < next.ts || nextPct > 0) out.push({ x: next.ts, y: nextPct });
      } else if (prevPct > 0) {
        out.push({ x: next.ts, y: prevPct });
        out.push({ x: next.ts, y: 0, resetDrop: true });
        if (nextPct > 0) out.push({ x: next.ts, y: nextPct });
      } else {
        out.push({ x: next.ts, y: nextPct });
      }
      continue;
    }

    out.push({ x: next.ts, y: nextPct });
  }

  // Chartist with showPoint=false omits 1-point series; widen isolated points
  // by 1 braille dot so single observations remain visible.
  if (out.length === 1) {
    const p = out[0]!;
    const x2 = p.x + dotStepMs <= to ? p.x + dotStepMs : Math.max(from, p.x - dotStepMs);
    return [p, { x: x2, y: p.y }];
  }
  return out;
}

function formatHeaderLine(
  from: number,
  to: number,
  termW: number,
  colorMode: ColorMode,
  estimate?: EstimateMode,
): string {
  const suffix = estimateHeaderSuffix(estimate);
  const full = `usage %  ${formatTs(from)} → ${formatTs(to)}${suffix}`;
  const short = `usage %  ${formatTs(from).slice(5)} → ${formatTs(to).slice(5)}${suffix}`;
  const compact = `${formatTs(from).slice(5, 10)} → ${formatTs(to).slice(5, 10)}`;
  let text = full;
  if (Bun.stringWidth(text) > termW) text = short;
  if (Bun.stringWidth(text) > termW) text = compact;
  if (Bun.stringWidth(text) > termW) text = text.slice(0, Math.max(0, termW));
  return colorMode === 'none' ? text : chalk.gray(text);
}

function formatXAxisLine(from: number, to: number, plotCols: number, colorMode: ColorMode): string {
  const range = to - from;
  const fmtLong = (ts: number) => {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, '0');
    const day = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    if (range <= 86_400_000) return `${p(d.getHours())}:${p(d.getMinutes())}`;
    return range <= 4 * 86_400_000 ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}` : day;
  };
  const fmtShort = (ts: number) => {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, '0');
    return range <= 86_400_000 ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const fmt = fmtLong(to).length * 2 + 2 <= plotCols ? fmtLong : fmtShort;
  const sampleLen = fmt(to).length;
  const tickCount = Math.max(2, Math.min(6, Math.floor(plotCols / (sampleLen + 4))));
  const buf = Array<string>(plotCols).fill(' ');

  for (let i = 0; i < tickCount; i++) {
    const frac = tickCount === 1 ? 0 : i / (tickCount - 1);
    const label = fmt(from + frac * range);
    let start: number;
    if (i === 0) start = 0;
    else if (i === tickCount - 1) start = Math.max(0, plotCols - label.length);
    else start = Math.max(0, Math.min(plotCols - label.length, Math.round(frac * (plotCols - 1) - label.length / 2)));

    // Avoid overlapping a previously placed tick label (keep >=1 space separation)
    let overlaps = false;
    for (let k = Math.max(0, start - 1); k < Math.min(plotCols, start + label.length + 1); k++) {
      if (buf[k] !== ' ') {
        overlaps = true;
        break;
      }
    }
    if (overlaps) continue;
    for (let k = 0; k < label.length && start + k < plotCols; k++) {
      buf[start + k] = label[k];
    }
  }
  const line = ' '.repeat(Y_GUTTER) + buf.join('').trimEnd();
  return colorMode === 'none' ? line : chalk.dim(line);
}

function resolveColorMode(): ColorMode {
  if (chalk.level === 0) return 'none';
  const detected = detectColorMode(process.stdout, process.env);
  if (detected !== 'none') return detected;
  if (chalk.level === 3) return 'truecolor';
  if (chalk.level === 2) return '256';
  return '16';
}

export function renderChart(
  points: UsagePoint[],
  from: number,
  to: number,
  width: number,
  height: number,
  available = Infinity,
  window?: string,
  estimate?: EstimateMode,
): string[] {
  const validPoints = points.filter((p) => p.ts >= from && p.ts <= to && Number.isFinite(p.pct));
  if (!validPoints.length || !(to > from)) return [chalk.dim(emptyHistory)];
  const series = seriesFor(validPoints, window);
  if (!series.length) return [chalk.dim(emptyHistory)];

  const termW = Math.max(10, Math.floor(width));
  const wide = termW >= 80;
  const colorMode = resolveColorMode();

  // Header + plotRows + X-axis line = plotRows + 2 total lines.
  const plotRows = snapChartHeight(height, Number.isFinite(available) ? available - 2 : Infinity);

  const estimateData = estimate
    ? series.map((s) => buildEstimateSegments(s.points, s.label, from, to, estimate))
    : null;

  let labels: ChartEndLabel[] = series.map((s, i) => {
    const last = s.points[s.points.length - 1];
    const pct = last && Number.isFinite(last.pct) ? clampPct(last.pct) : NaN;
    const estPct =
      estimate && last && estimateData?.[i]
        ? estimateAtTime(estimateData[i]!.cycles, last.ts, estimate)
        : null;
    const subLabel = estimate ? formatEstimateSubLabel(pct, estPct) : null;
    return {
      row: chartRowOfPct(Number.isFinite(pct) ? pct : 0, plotRows),
      colorIndex: i,
      name: s.account,
      pct,
      estPct,
      subLabel,
      text: formatSeriesLegendLabel(s.account, s.label, pct),
    };
  });

  const chrome = Y_GUTTER + (wide ? 2 : 1);
  let byRow = resolveLabelRows(labels, plotRows, wide && Boolean(estimate));
  let maxPlot = termW - chrome - maxPanelRowWidth(byRow, wide);
  if (maxPlot < 20) {
    labels = labels.map((l) => ({
      ...l,
      text: `${l.name}${Number.isFinite(l.pct) ? ` ${Math.round(l.pct)}%` : ''}`,
    }));
    byRow = resolveLabelRows(labels, plotRows, wide && Boolean(estimate));
    maxPlot = termW - chrome - maxPanelRowWidth(byRow, wide);
  }
  if (maxPlot < 10) {
    labels = labels.map((l) => ({ ...l, text: l.name, subLabel: null }));
    byRow = resolveLabelRows(labels, plotRows, false);
    maxPlot = termW - chrome - maxPanelRowWidth(byRow, wide);
  }
  const plotCols = Math.max(10, maxPlot);
  const chartCols = Y_GUTTER + plotCols;

  const yTicks =
    plotRows >= 11
      ? [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
      : plotRows >= 5
        ? [0, 25, 50, 75, 100]
        : [0, 50, 100];

  const sharedOpts = {
    columns: chartCols,
    rows: plotRows,
    low: 0,
    high: 100,
    showPoint: false,
    lineSmooth: false,
    fullWidth: true,
    color: 'none' as const,
    // right=4px (1 braille dot) keeps samples at ts===to inside the last column.
    chartPadding: { top: 8, right: 4, bottom: 8, left: 0 },
    axisX: {
      type: FixedScaleAxis,
      low: from,
      high: to,
      showGrid: false,
      showLabel: false,
      offset: 0,
    },
  };

  const baseLines = lineChart({ series: [{ name: '_', data: [] }] } as any, {
    ...sharedOpts,
    axisY: {
      type: FixedScaleAxis,
      low: 0,
      high: 100,
      ticks: yTicks,
      offset: Y_GUTTER * 8,
      labelOffset: { x: 0, y: 8 },
      labelInterpolationFnc: (v: string | number) => `${v}%`,
    },
  }).split('\n');

  const seriesFrames = series.map((s) =>
    lineChart(
      { series: [{ name: s.account, data: buildSeriesPoints(s.points, from, to, plotCols) }] } as any,
      {
        ...sharedOpts,
        axisY: {
          type: FixedScaleAxis,
          low: 0,
          high: 100,
          ticks: yTicks,
          offset: Y_GUTTER * 8,
          showGrid: false,
          showLabel: false,
        },
      },
    ).split('\n'),
  );

  // Optional estimate guideline series (rendered dim behind account series in Braille mode).
  // `text` mode omits all plotted estimate lines; `simple` draws only a vertical connector at each series's rightmost point.
  const estimateFrames: string[][] = [];
  if (estimate && estimate !== 'text' && estimateData) {
    if (estimate === 'simple') {
      for (let i = 0; i < series.length; i++) {
        const s = series[i]!;
        const last = s.points[s.points.length - 1];
        const est = estimateData[i]!;
        if (!last || !Number.isFinite(last.pct)) continue;
        const estPct = estimateAtTime(est.cycles, last.ts, estimate);
        if (estPct == null) continue;
        const pct = clampPct(last.pct);
        const data = [
          { x: last.ts, y: pct },
          { x: last.ts, y: estPct },
        ];
        estimateFrames.push(
          lineChart(
            { series: [{ name: 'est', data }] } as any,
            {
              ...sharedOpts,
              axisY: {
                type: FixedScaleAxis,
                low: 0,
                high: 100,
                ticks: yTicks,
                offset: Y_GUTTER * 8,
                showGrid: false,
                showLabel: false,
              },
            },
          ).split('\n'),
        );
      }
    } else {
      const seenGroups: EstimateCycle[][] = [];
      for (const est of estimateData) {
        if (!est.segments.length || seenGroups.some((g) => estimateCyclesMatch(g, est.renderedCycles))) continue;
        seenGroups.push(est.renderedCycles);
        const data: Array<{ x: number; y: number } | null> = [];
        for (let i = 0; i < est.segments.length; i++) {
          if (i > 0) data.push(null);
          for (const pt of est.segments[i]!) data.push({ x: pt.ts, y: pt.pct });
        }
        estimateFrames.push(
          lineChart(
            { series: [{ name: 'est', data }] } as any,
            {
              ...sharedOpts,
              axisY: {
                type: FixedScaleAxis,
                low: 0,
                high: 100,
                ticks: yTicks,
                offset: Y_GUTTER * 8,
                showGrid: false,
                showLabel: false,
              },
            },
          ).split('\n'),
        );
      }
    }
  }

  const prefixes = seriesSgrPrefixes(series.length, colorMode);
  const dimPrefix = colorMode === 'none' ? '' : '\x1b[2m';
  const frameLines: string[] = [];

  for (let r = 0; r < plotRows; r++) {
    const baseRow = baseLines[r] ?? '';
    const cells: Array<{ ch: string; prefix: string }> = [];
    for (let c = 0; c < chartCols; c++) {
      if (c < Y_GUTTER) {
        const ch = baseRow[c] ?? ' ';
        cells.push({ ch, prefix: ch !== ' ' ? dimPrefix : '' });
        continue;
      }
      let mask = 0;
      const hits: number[] = [];
      for (let i = 0; i < seriesFrames.length; i++) {
        const code = seriesFrames[i]![r]?.charCodeAt(c) ?? 0;
        if (code >= 0x2801 && code <= 0x28ff) {
          mask |= code - 0x2800;
          hits.push(i);
        }
      }
      let estMask = 0;
      for (const ef of estimateFrames) {
        const code = ef[r]?.charCodeAt(c) ?? 0;
        if (code >= 0x2801 && code <= 0x28ff) estMask |= code - 0x2800;
      }
      if (hits.length > 0) {
        const chosen = hits.length === 1 ? hits[0]! : hits[Math.floor((c - Y_GUTTER) / 2) % hits.length]!;
        cells.push({ ch: String.fromCharCode(0x2800 + (mask | estMask)), prefix: prefixes[chosen] ?? '' });
      } else if (estMask > 0) {
        cells.push({ ch: String.fromCharCode(0x2800 + estMask), prefix: dimPrefix });
      } else {
        const ch = baseRow[c] ?? ' ';
        cells.push({ ch, prefix: ch !== ' ' ? dimPrefix : '' });
      }
    }
    let end = cells.length;
    while (end > 0 && cells[end - 1]!.ch === ' ') end--;
    let line = '';
    let runPrefix = '';
    let runText = '';
    const flush = () => {
      if (!runText) return;
      line += runPrefix ? `${runPrefix}${runText}\x1b[0m` : runText;
      runText = '';
    };
    for (let c = 0; c < end; c++) {
      const cell = cells[c]!;
      if (cell.prefix !== runPrefix) {
        flush();
        runPrefix = cell.prefix;
      }
      runText += cell.ch;
    }
    flush();
    frameLines.push(line);
  }

  const annotated = attachEndLabels(frameLines, chartCols, plotRows, byRow, prefixes, wide, colorMode);
  const header = formatHeaderLine(from, to, termW, colorMode, estimate);
  const xAxis = formatXAxisLine(from, to, plotCols, colorMode);

  const lines = [header, ...annotated, xAxis];
  return Number.isFinite(available) && available < lines.length ? lines.slice(0, Math.max(0, Math.floor(available))) : lines;
}
