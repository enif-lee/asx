import chalk from 'chalk';

// `asx usage live`: full-screen usage table on the terminal's alternate screen,
// refetched on an interval with a per-second countdown.

const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/y;

/** Cut a line to `cols` visible characters, keeping ANSI styling intact. */
export function truncateAnsi(line: string, cols: number): string {
  let out = '';
  let visible = 0;
  let i = 0;
  let cut = false;
  while (i < line.length) {
    ANSI_RE.lastIndex = i;
    const m = ANSI_RE.exec(line);
    if (m) { out += m[0]; i += m[0].length; continue; }
    const ch = String.fromCodePoint(line.codePointAt(i)!);
    if (visible >= cols) { cut = true; break; }
    out += ch;
    visible++;
    i += ch.length;
  }
  return cut ? `${out}\u001b[0m` : out;
}

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

/**
 * Lay a tall cli-table3 box table out as side-by-side tables when it would not
 * fit `rows` but the terminal is wide enough. Each column repeats the header;
 * account rows (between ├ separators) are never split. Lines after the table
 * (legend) follow below. Returns the input unchanged when nothing is gained.
 */
export function columnizeTable(lines: string[], cols: number, rows: number): string[] {
  if (lines.length <= rows) return lines;
  const plain = lines.map(stripAnsi);
  const top = plain.findIndex((l) => l.startsWith('┌'));
  const bottom = plain.findIndex((l) => l.startsWith('└'));
  const seps = plain.map((l, i) => (l.startsWith('├') ? i : -1)).filter((i) => i > top && i < bottom);
  if (top < 0 || bottom < 0 || seps.length < 2) return lines;
  const width = plain[top].length;
  const gap = 2;
  const maxN = Math.floor((cols + gap) / (width + gap));
  if (maxN < 2) return lines;

  const header = lines.slice(top, seps[0] + 1);
  const sep = lines[seps[1]];
  const blocks: string[][] = [];
  const bounds = [...seps, bottom];
  for (let i = 0; i < bounds.length - 1; i++) blocks.push(lines.slice(bounds[i] + 1, bounds[i + 1]));
  const tail = lines.slice(bottom + 1);
  const room = rows - tail.length;

  // Sequential partition of blocks into n columns; each column is
  // header + blocks joined by separators + bottom border.
  const colHeight = (bs: string[][]) => header.length + bs.reduce((n, b) => n + b.length, 0) + bs.length;
  const pack = (n: number, limit: number): string[][][] | null => {
    const out: string[][][] = [[]];
    for (const b of blocks) {
      const cur = out[out.length - 1];
      if (cur.length && colHeight([...cur, b]) > limit) {
        if (out.length === n) return null;
        out.push([b]);
      } else cur.push(b);
    }
    return out;
  };
  let best: string[][][] | null = null;
  for (let n = 2; n <= Math.min(maxN, blocks.length); n++) {
    // Smallest column height that packs into n columns.
    let lo = Math.max(...blocks.map((b) => colHeight([b])));
    let hi = colHeight(blocks);
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pack(n, mid)) hi = mid; else lo = mid + 1;
    }
    best = pack(n, lo);
    if (lo <= room) break;
  }
  if (!best) return lines;

  const columns = best.map((bs) => [
    ...header,
    ...bs.flatMap((b, i) => (i === 0 ? b : [sep, ...b])),
    lines[bottom],
  ]);
  const height = Math.max(...columns.map((c) => c.length));
  const blank = ' '.repeat(width);
  const merged: string[] = [];
  for (let r = 0; r < height; r++) {
    merged.push(columns.map((c) => c[r] ?? blank).join(' '.repeat(gap)));
  }
  return [...lines.slice(0, top), ...merged, ...tail];
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface LiveFrameState {
  body: string[];
  /** Chart lines drawn under the body (already sized to fit). */
  chart?: string[];
  rows: number;
  cols: number;
  now: number;
  intervalMs: number;
  scope?: string;
  updatedAt?: number;
  nextAt?: number;
  /** Account currently being fetched ('' = refresh starting). */
  fetching?: string;
  error?: string;
}

/** Exactly `rows` lines: header, blank, body (clipped), footer. */
export function composeLiveFrame(s: LiveFrameState): string[] {
  const title = chalk.bold.cyan('asx usage live') + (s.scope ? chalk.gray(` · ${s.scope}`) : '');
  let status: string;
  if (s.fetching !== undefined) status = chalk.yellow(`refreshing${s.fetching ? ` ${s.fetching}` : ''}…`);
  else if (s.error) status = chalk.red(`refresh failed: ${s.error}`);
  else status = chalk.gray(`next refresh in ${formatCountdown((s.nextAt ?? s.now) - s.now)}`);
  const updated = s.updatedAt ? chalk.gray(`updated ${formatClock(s.updatedAt)} · `) : '';
  const header = `${title}  ${updated}${status}`;
  const mins = Math.round(s.intervalMs / 60000);
  const footer = chalk.gray(`r refresh · q quit · every ${mins >= 1 ? `${mins}m` : `${Math.round(s.intervalMs / 1000)}s`}`);

  const room = Math.max(0, s.rows - 3);
  let body = s.body.length ? columnizeTable(s.body, s.cols, room) : [chalk.gray('Loading usage…')];
  if (s.chart?.length && body.length + 1 + s.chart.length <= room) body = [...body, '', ...s.chart];
  if (body.length > room) {
    const hidden = body.length - room + 1;
    body = [...body.slice(0, Math.max(0, room - 1)), chalk.gray(`… ${hidden} more lines — enlarge the terminal`)];
  }
  const lines = [header, '', ...body];
  while (lines.length < s.rows - 1) lines.push('');
  lines.push(footer);
  return lines.slice(0, Math.max(1, s.rows)).map((l) => truncateAnsi(l, s.cols));
}

export interface LiveUsageOptions {
  /**
   * Render the usage lines; `onFetch` reports progress. Returns the lines and,
   * when the server owns the refresh clock (gateway running), `nextRefreshAt`:
   * absolute epoch ms of the server's next refresh, so the countdown follows
   * the server instead of a client-side interval and matches the dashboard.
   */
  render: (force: boolean, onFetch: (name: string) => void, cols: number) => Promise<string[] | { lines: string[]; nextRefreshAt?: number }>;
  /** Render the usage chart at a plot height; null when there is no history. */
  renderChart?: (cols: number, height: number) => Promise<string[] | null>;
  intervalMs: number;
  scope?: string;
}

/** Lines the chart adds around its plot rows (range header + x axis). */
const CHART_CHROME = 3;

/**
 * Largest chart plot height (10k+1, so the 10% marks space evenly) that fits
 * under `bodyLines` in a `rows`-tall frame; null when not even 11 fits.
 */
export function chartHeightFor(rows: number, bodyLines: number): number | null {
  const avail = rows - 3 - bodyLines - 1 - CHART_CHROME; // header+blank+footer, gap, chart chrome
  if (avail < 11) return null;
  return Math.floor((avail - 1) / 10) * 10 + 1;
}

export async function runUsageLive(opts: LiveUsageOptions): Promise<void> {
  const out = process.stdout;
  const input = process.stdin;
  const st: LiveFrameState = { body: [], rows: 0, cols: 0, now: 0, intervalMs: opts.intervalMs, scope: opts.scope };
  let refreshing = false;
  let queued = false;

  const draw = () => {
    st.rows = out.rows || 24;
    st.cols = out.columns || 80;
    st.now = Date.now();
    const lines = composeLiveFrame(st);
    // Home, overwrite each line in place, clear the rest: no flicker.
    out.write(`\u001b[H${lines.map((l) => `${l}\u001b[K`).join('\r\n')}\u001b[J`);
  };

  // Chart renders are async; only the newest request may land.
  let chartSeq = 0;
  const updateChart = async () => {
    if (!opts.renderChart) return;
    const seq = ++chartSeq;
    const cols = out.columns || 80;
    const height = chartHeightFor(out.rows || 24, st.body.length);
    let chart: string[] | undefined;
    if (height) {
      // A failed render (e.g. gateway restarting) keeps the last chart on screen.
      try { chart = (await opts.renderChart(cols, height)) ?? undefined; } catch { chart = st.chart; }
    }
    if (seq !== chartSeq) return;
    st.chart = chart;
    draw();
  };

  const refresh = async (force: boolean) => {
    if (refreshing) { queued = true; return; }
    refreshing = true;
    st.fetching = '';
    st.error = undefined;
    draw();
    try {
      const r = await opts.render(force, (name) => { st.fetching = name; draw(); }, out.columns || 80);
      st.body = Array.isArray(r) ? r : r.lines;
      st.updatedAt = Date.now();
      // Follow the server's refresh clock when it reports one (gateway
      // running) — an absolute epoch time, so the countdown matches every
      // other surface; otherwise fall back to the client-side interval. An
      // already-past server time means "due now": the 1s tick polls again,
      // and the server's in-flight gate keeps that cheap (cached response).
      const nextAt = Array.isArray(r) ? undefined : r.nextRefreshAt;
      st.nextAt = nextAt != null ? nextAt : Date.now() + opts.intervalMs;
    } catch (e: any) {
      st.error = String(e?.message || e).split('\n')[0];
      // A failed render must back off to the fallback interval, not retry
      // every tick against a failing backend.
      st.nextAt = Date.now() + opts.intervalMs;
    } finally {
      refreshing = false;
      st.fetching = undefined;
      draw();
    }
    await updateChart();
    if (queued) { queued = false; void refresh(true); }
  };

  // After a resize settles, re-wrap the usage lines (cache-served) and resize the chart.
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const onResize = () => {
    draw();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(async () => {
      if (refreshing) return;
      try {
        const r = await opts.render(false, () => {}, out.columns || 80);
        st.body = Array.isArray(r) ? r : r.lines;
      } catch { /* keep last body */ }
      draw();
      await updateChart();
    }, 250);
  };

  await new Promise<void>((resolve) => {
    let done = false;
    const tick = setInterval(() => {
      // Non-forced: when the gateway runs it serves from its TTL cache and
      // refreshes on its own clock, so the poll cannot trip provider limits.
      if (!refreshing && st.nextAt && Date.now() >= st.nextAt) void refresh(false);
      else draw();
    }, 1000);
    const onKey = (buf: Buffer) => {
      const k = buf.toString();
      if (k === 'q' || k === 'Q' || k === '\u0003' || k === '\u001b') finish();
      else if (k === 'r' || k === 'R') void refresh(true);
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(tick);
      out.off('resize', onResize);
      clearTimeout(resizeTimer);
      input.off('data', onKey);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      process.off('exit', restore);
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      restore();
      resolve();
    };
    const restore = () => out.write('\u001b[?25h\u001b[?1049l');

    out.write('\u001b[?1049h\u001b[?25l'); // alternate screen, hide cursor
    process.on('exit', restore);
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
    out.on('resize', onResize);
    if (input.isTTY) input.setRawMode(true);
    input.resume();
    input.on('data', onKey);
    void refresh(false); // first frame may come straight from the 5-minute cache
  });
}
