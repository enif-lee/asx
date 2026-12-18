import path from 'node:path';
import { expect, it } from 'bun:test';
import { windowBarLayout } from '../dashboard/src/lib/usage-bar.js';
import { readUsageHistory, StatsDb, type UsagePoint } from './store/sqlite.js';
import { paceFor, representativeWindow, resetCouponUrgency, usageLevel } from './usage-pace.js';
import { matchAccountPattern, parseEstimateMode } from './ui/usage.js';
import { attachEndLabels, buildEstimateSegments, buildSeriesPoints, chartRowOfPct, estimateCyclesMatch, estimatePctAt, formatEstimateSubLabel, formatSeriesLegendLabel, parseTimeArg, renderChart, seriesFor, snapChartHeight, visibleLength, workTimeMs } from './ui/usage-chart.js';
import { detectImageProtocol, encodeIterm2Png, encodeKittyDelete, encodeKittyPng, encodePng, offHoursBands, renderChartPng, renderPixelChart } from './ui/usage-chart-pixel.js';

const now = Date.UTC(2026, 0, 1);
const hour = 3600000;
function quota(windowLabel: string, usedPct: number, fetchedAt = now) {
  return { windowLabel, usedPct, fetchedAt,
    windowStart: new Date(now - 3 * hour).toISOString(), resetsAt: new Date(now + 3 * hour).toISOString() };
}

it('treats at-or-below estimate as ok, +10pp excess as warn, and above +10pp or 100% as danger', () => {
  for (const [actual, estimate, level] of [
    [49.99, 50, 'ok'], [50, 50, 'ok'], [50.01, 50, 'warn'], [60, 50, 'warn'], [60.01, 50, 'danger'],
    [100, 99, 'danger'], [100, 100, 'danger'], [100, null, 'danger'], [90, null, 'unknown'], [0, 0, 'ok'],
  ] as const) {
    expect(usageLevel(actual, estimate)).toBe(level);
    expect(windowBarLayout({ usedPct: actual, elapsedPct: estimate }).level).toBe(level);
  }
  const w = quota('5h', 25);
  expect(paceFor(w, now)).toMatchObject({ estimatePct: 50, deviation: -25, level: 'ok' });
  expect(paceFor(w, now + 10 * hour).estimatePct).toBe(100);
  expect(paceFor(w, now - 10 * hour).estimatePct).toBe(0);
  expect(paceFor({ ...w, windowStart: w.resetsAt }, now).level).toBe('unknown');
  expect(paceFor({ ...w, resetsAt: 'bad' }, now).estimatePct).toBeNull();
});

it('splits the usage bar at the estimate without changing the actual percentage', () => {
  for (const [used, estimate, fill, over] of [
    [25, 50, 25, null],
    [50, 50, 50, null],
    [55, 50, 50, { leftPct: 50, widthPct: 5 }],
    [80, 50, 50, { leftPct: 50, widthPct: 30 }],
    [45, null, 45, null],
  ] as const) {
    expect(windowBarLayout({ usedPct: used, elapsedPct: estimate })).toMatchObject({
      usedPct: used, elapsedWidthPct: estimate ?? 0, fillPct: fill, over,
    });
  }
});

it('uses one representative window for pace and remaining, excluding payments', () => {
  const amounts = [quota('Extra $25', 100), quota('credits $20', 100)];
  expect(representativeWindow(amounts, now)).toBeNull();
  const windows = [...amounts, quota('7d', 56), quota('5h', 69), quota('Opus', 75),
    { ...quota('monthly', 90), windowStart: null }];
  expect(representativeWindow(windows, now)).toMatchObject({ windowLabel: 'Opus', usedPct: 75, level: 'danger' });
});

it('stores changes, hourly heartbeats and resets atomically, including rename and removal', () => {
  const db = new StatsDb(':memory:');
  const points = () => readUsageHistory(db.db, { from: now, to: now + 4 * hour });
  try {
    const w = quota('7d', 10);
    db.replaceQuotas('test', 'codex', [w, quota('credits $3', 80), quota('Extra $1', 100)]);
    db.replaceQuotas('test', 'codex', [{ ...w, fetchedAt: now + 5000, resetsAt: new Date(now + 3 * hour + 5000).toISOString() }]);
    expect(points()).toHaveLength(1);
    // includeLatestQuotas appends the newer deduplicated quotas.fetched_at as the latest tail point
    const withTail = readUsageHistory(db.db, { from: now, to: now + 4 * hour, includeLatestQuotas: true });
    expect(withTail.map((p) => p.ts)).toEqual([now + 5000, now]);
    // Out-of-range fetchedAt is not injected when querying an earlier window
    expect(readUsageHistory(db.db, { from: now, to: now + 1000, includeLatestQuotas: true })).toHaveLength(1);
    db.replaceQuotas('test', 'codex', [{ ...w, fetchedAt: now + hour }]);
    db.replaceQuotas('test', 'codex', [{ ...w, fetchedAt: now + hour + 1000, usedPct: 11 }]);
    db.replaceQuotas('test', 'codex', [{ ...w, fetchedAt: now + hour + 2000, usedPct: 11, resetsAt: null }]);
    expect(points().map((p) => p.pct)).toEqual([11, 11, 10, 10]);
    db.db.exec("CREATE TRIGGER fail_sample BEFORE INSERT ON usage_history BEGIN SELECT RAISE(ABORT, 'test'); END");
    expect(() => db.replaceQuotas('test', 'codex', [quota('5h', 15)])).toThrow();
    expect(db.getQuotas('test')[0].usedPct).toBe(11);
    db.renameAccountData('test', 'renamed');
    expect(points().every((p) => p.account === 'renamed')).toBe(true);
    db.deleteAccountData('renamed');
    expect(points()).toHaveLength(0);
  } finally { db.close(); }
});

it('charts braille series with reset-aware breaks, 10k+1 height snapping, and aligned right panel', () => {
  const start: UsagePoint = { ts: now, account: 'a', provider: 'codex', label: '7d', pct: 20, resetsAt: null };
  const end = { ...start, ts: now + hour, pct: 35 };

  // Continuous within same window (including small resetsAt jitter)
  const withReset = { ...start, resetsAt: new Date(now + 4 * hour).toISOString() };
  const jittered = { ...end, resetsAt: new Date(now + 4 * hour + 3_000).toISOString() };
  expect(buildSeriesPoints([withReset, jittered], now, now + 4 * hour, 60)).toEqual([
    { x: now, y: 20 },
    { x: now + hour, y: 35 },
  ]);

  // Decrease with known resetsAt holds prior pct until reset, drops vertically to 0%, then climbs
  const resetTs = now + 2 * hour;
  const preReset: UsagePoint = { ...start, ts: now, pct: 60, resetsAt: new Date(resetTs).toISOString() };
  const postReset: UsagePoint = { ...start, ts: now + 3 * hour, pct: 15, resetsAt: new Date(now + 7 * 24 * hour).toISOString() };
  expect(buildSeriesPoints([preReset, postReset], now, now + 4 * hour, 60)).toEqual([
    { x: now, y: 60 },
    { x: resetTs, y: 60 },
    { x: resetTs, y: 0, resetDrop: true },
    { x: now + 3 * hour, y: 15 },
  ]);

  // Decrease with known resetsAt === next.ts holds prior pct to reset and drops cleanly to 0%
  const exactResetPost: UsagePoint = { ...start, ts: resetTs, pct: 0, resetsAt: new Date(now + 7 * 24 * hour).toISOString() };
  expect(buildSeriesPoints([preReset, exactResetPost], now, now + 4 * hour, 60)).toEqual([
    { x: now, y: 60 },
    { x: resetTs, y: 60 },
    { x: resetTs, y: 0, resetDrop: true },
  ]);

  // Samples at ts === to still render braille dots inside the rightmost column
  const atRightEdge = renderChart(
    [{ ...start, ts: now + 4 * hour, pct: 20 }, { ...start, ts: now + 4 * hour, pct: 60 }],
    now,
    now + 4 * hour,
    80,
    11,
  );
  expect(atRightEdge.join('\n')).toMatch(/[\u2801-\u28FF]/);

  // Out-of-range and NaN samples are ignored cleanly without phantom panels or NaN%
  expect(renderChart([{ ...start, ts: now - hour, pct: 50 }], now, now + 4 * hour, 80, 11)[0]).toContain('No quota history');
  const withNan = renderChart([start, { ...end, pct: Number.NaN }], now, now + 4 * hour, 80, 11).join('\n');
  expect(withNan).not.toContain('NaN');
  expect(withNan).toMatch(/[\u2801-\u28FF]/);

  // Float precision in chartRowOfPct (90% on 6 rows -> row 1, not row 0)
  expect(chartRowOfPct(90, 6)).toBe(1);

  // Small fluctuation within the exact same reset cycle stays smooth without a fake drop to 0%
  const sameReset = new Date(now + 7 * 24 * hour).toISOString();
  expect(buildSeriesPoints([
    { ...start, ts: now, pct: 21.5, resetsAt: sameReset },
    { ...start, ts: now + hour, pct: 20.6, resetsAt: sameReset },
  ], now, now + 4 * hour, 60)).toEqual([
    { x: now, y: 21.5 },
    { x: now + hour, y: 20.6 },
  ]);

  // Decrease without resetsAt holds prior pct until next.ts, drops vertically to 0%, then rises to next.pct
  expect(buildSeriesPoints([start, { ...end, pct: 10 }], now, now + 4 * hour, 60)).toEqual([
    { x: now, y: 20 },
    { x: now + hour, y: 20 },
    { x: now + hour, y: 0, resetDrop: true },
    { x: now + hour, y: 10 },
  ]);

  // Single point widens by 1 braille dot so it stays visible
  const single = buildSeriesPoints([start], now, now + 4 * hour, 60);
  expect(single).toHaveLength(2);
  expect(single[0]).toEqual({ x: now, y: 20 });

  // Height snaps to 10k+1 for uniform 10% marks
  expect(snapChartHeight(4)).toBe(11);
  expect(snapChartHeight(15)).toBe(21);
  expect(snapChartHeight(21)).toBe(21);
  expect(snapChartHeight(21, 15)).toBe(11);
  expect(snapChartHeight(21, 9)).toBe(9);

  // Rendered chart uses header, 10% ticks, braille glyphs, and right-side panel
  const lines = renderChart([end, start], now, now + 4 * hour, 100, 21);
  expect(lines).toHaveLength(23); // header + 21 plot rows + x-axis
  expect(lines[0]).toContain('usage %');
  expect(lines.join('\n')).toMatch(/[\u2801-\u28FF]/);
  expect(lines.join('\n')).toContain('100%');
  expect(lines.join('\n')).toContain('50%');
  expect(lines.join('\n')).toContain('■');
  expect(lines.join('\n')).toContain('a 35.0%(7d)');

  // Series grouping merges equivalent Gemini labels and prefers weekly windows
  expect(seriesFor([{ ...end, label: '5h' }, end, start, { ...start, account: 'b' }]))
    .toMatchObject([{ account: 'a', label: '7d', points: [start, end] }, { account: 'b' }]);
  expect(seriesFor([
    { ...start, account: 'agy1', provider: 'agy', label: 'gemini (5h)', pct: 5 },
    { ...start, account: 'agy1', provider: 'agy', label: 'gemini (7d)', pct: 2 },
    { ...start, account: 'agy1', provider: 'agy', label: 'claude (7d)', pct: 1 },
  ])).toMatchObject([{ account: 'agy1', label: 'gemini (7d)' }]);
  expect(seriesFor([
    { ...start, account: 'agy1', provider: 'agy', label: 'gemini', pct: 2 },
    { ...end, account: 'agy1', provider: 'agy', label: 'gemini (7d)', pct: 8 },
  ])).toMatchObject([{ account: 'agy1', label: 'gemini (7d)', points: [{ pct: 2 }, { pct: 8 }] }]);

  expect(parseTimeArg('2w', now)).toBe(now - 14 * 24 * hour);
  expect(parseTimeArg('90m', now)).toBe(now - 1.5 * hour);
  expect(parseTimeArg(String(now / 1000))).toBe(now);
  expect(parseTimeArg(String(now))).toBe(now);
  expect(parseTimeArg('2026-01-01')).toBe(now);
  expect(() => parseTimeArg('bad')).toThrow();
});

it('keeps <=estimate green and <=+10pp excess yellow in rendered CLI bars', () => {
  const result = Bun.spawnSync([process.execPath, '-e',
    `import { compactLines } from './src/ui/usage-live.ts';
     const okWin = { windowLabel:'5h', usedPct:50, windowStart:new Date(0).toISOString(), resetsAt:new Date(100).toISOString() };
     const warnWin = { windowLabel:'7d', usedPct:60, windowStart:new Date(0).toISOString(), resetsAt:new Date(100).toISOString() };
     console.log(compactLines([{ accountName:'test', provider:'codex', windows:[okWin, warnWin] }], 50, 80).join(''));`],
    { cwd: path.join(import.meta.dir, '..'), env: { ...process.env, FORCE_COLOR: '1', NO_COLOR: undefined } });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('\x1b[92m█');
  expect(result.stdout.toString()).toContain('\x1b[93m█');
});

it('reserves room for all chart legends in a standard 80x24 terminal and keeps usage order monotonic', () => {
  const samples = Array.from({ length: 10 }, (_, i) => ({
    account: 'account' + i, provider: 'codex', label: '7d', ts: now, pct: 10 + i, resetsAt: null,
  }));
  const chart = renderChart(samples, now - hour, now, 80, 10, 11);
  expect(chart.length).toBeLessThanOrEqual(11);
  for (const { account } of samples) expect(chart.join('\n')).toContain(account);
  // Multi-label rows must fit within the 80-column budget without overflowing
  for (const line of chart) expect(visibleLength(line)).toBeLessThanOrEqual(80);

  // Narrow terminal header and tiny available row cap stay within bounds
  const narrow = renderChart([samples[0]], now - hour, now, 30, 10, 4);
  expect(narrow.length).toBeLessThanOrEqual(4);
  expect(visibleLength(narrow[0])).toBeLessThanOrEqual(30);

  // Line SGR color matches right-side panel marker SGR color under truecolor/256/16
  const colorCheck = Bun.spawnSync([process.execPath, '-e',
    `import { renderChart } from './src/ui/usage-chart.ts';
     const out = renderChart([
       { account: 'a', provider: 'codex', label: '7d', ts: 0, pct: 50, resetsAt: null },
       { account: 'a', provider: 'codex', label: '7d', ts: 1000, pct: 80, resetsAt: null },
     ], 0, 1000, 80, 11).join('\\n');
     const lineColor = out.match(/(\\x1b\\[[0-9;]*m)[\\u2801-\\u28FF]/)?.[1];
     const markerColor = out.match(/(\\x1b\\[[0-9;]*m)■/)?.[1];
     console.log(JSON.stringify({ lineColor, markerColor }));`],
    { cwd: path.join(import.meta.dir, '..'), env: { ...process.env, FORCE_COLOR: '2', NO_COLOR: undefined } });
  expect(colorCheck.exitCode).toBe(0);
  const colors = JSON.parse(colorCheck.stdout.toString().trim());
  expect(colors.lineColor).toBeTruthy();
  expect(colors.markerColor).toBe(colors.lineColor);

  // Overlapping series alternate colors in 2-column stripes instead of one overwriting the other
  const overlapCheck = Bun.spawnSync([process.execPath, '-e',
    `import { renderChart } from './src/ui/usage-chart.ts';
     const out = renderChart([
       { account: 'a', provider: 'codex', label: '7d', ts: 0, pct: 50, resetsAt: null },
       { account: 'a', provider: 'codex', label: '7d', ts: 1000, pct: 50, resetsAt: null },
       { account: 'b', provider: 'claude', label: '7d', ts: 0, pct: 50, resetsAt: null },
       { account: 'b', provider: 'claude', label: '7d', ts: 1000, pct: 50, resetsAt: null },
     ], 0, 1000, 80, 11).join('\\n');
     const row50 = out.split('\\n').find((l) => l.includes('50%')) ?? '';
     const segColors = [...row50.matchAll(/(\\x1b\\[38;5;\\d+m)[\\u2801-\\u28FF]+/g)].map((m) => m[1]);
     console.log(JSON.stringify({ distinct: [...new Set(segColors)], count: segColors.length }));`],
    { cwd: path.join(import.meta.dir, '..'), env: { ...process.env, FORCE_COLOR: '2', NO_COLOR: undefined } });
  expect(overlapCheck.exitCode).toBe(0);
  const overlap = JSON.parse(overlapCheck.stdout.toString().trim());
  expect(overlap.distinct).toHaveLength(2);
  expect(overlap.count).toBeGreaterThan(4);

  // Verify panel stays sorted descending by usage even when bottom rows are packed
  const packed = renderChart([
    { account: 'high', provider: 'claude', label: '7d', ts: now, pct: 90, resetsAt: null },
    { account: 'mid1', provider: 'codex', label: '7d', ts: now, pct: 24, resetsAt: null },
    { account: 'mid2', provider: 'codex', label: '7d', ts: now, pct: 22, resetsAt: null },
    { account: 'low', provider: 'codex', label: '7d', ts: now, pct: 15, resetsAt: null },
    { account: 'zero', provider: 'grok', label: 'monthly', ts: now, pct: 0, resetsAt: null },
  ], now - hour, now, 80, 11);
  const rowOf = (name: string) => packed.findIndex((l) => l.includes(name));
  expect(rowOf('high')).toBeLessThan(rowOf('mid1'));
  expect(rowOf('mid1')).toBeLessThan(rowOf('mid2'));
  expect(rowOf('mid2')).toBeLessThan(rowOf('low'));
  expect(rowOf('low')).toBeLessThan(rowOf('zero'));
});

it('classifies reset coupon urgency at 24h (urgent) and 3d (soon) boundaries', () => {
  const coupon = (offsetMs: number | null, remaining = 1) => ({
    label: 'Full reset',
    remaining,
    expiresAt: offsetMs == null ? null : new Date(now + offsetMs).toISOString(),
  });
  expect(resetCouponUrgency(coupon(null), now)).toBe('normal');
  expect(resetCouponUrgency(coupon(-1), now)).toBe('normal');
  expect(resetCouponUrgency(coupon(0), now)).toBe('normal');
  expect(resetCouponUrgency(coupon(hour, 0), now)).toBe('normal');
  expect(resetCouponUrgency(coupon(hour), now)).toBe('urgent');
  expect(resetCouponUrgency(coupon(24 * hour), now)).toBe('urgent');
  expect(resetCouponUrgency(coupon(24 * hour + 1), now)).toBe('soon');
  expect(resetCouponUrgency(coupon(72 * hour), now)).toBe('soon');
  expect(resetCouponUrgency(coupon(72 * hour + 1), now)).toBe('normal');
  expect(resetCouponUrgency({ label: 'Full reset', remaining: 1, expiresAt: 'invalid' }, now)).toBe('normal');
  expect(resetCouponUrgency({ label: 'Weekly reset (paused)', remaining: 1, expiresAt: new Date(now + hour).toISOString() }, now)).toBe('normal');
});

it('matches account patterns with exact, prefix, partial, and glob precedence', () => {
  const names = ['demo1.claude', 'demo1.codex', 'demo2.codex', 'sample.team1', 'work', 'work-2'];
  expect(matchAccountPattern(names, 'work')).toEqual(['work']);
  expect(matchAccountPattern(names, 'WORK')).toEqual(['work']);
  expect(matchAccountPattern(names, 'demo1.')).toEqual(['demo1.claude', 'demo1.codex']);
  expect(matchAccountPattern(names, 'demo1')).toEqual(['demo1.claude', 'demo1.codex']);
  expect(matchAccountPattern(names, 'team1')).toEqual(['sample.team1']);
  expect(matchAccountPattern(names, 'codex')).toEqual(['demo1.codex', 'demo2.codex']);
  expect(matchAccountPattern(names, 'work*')).toEqual(['work', 'work-2']);
  expect(matchAccountPattern(names, 'demo?.codex')).toEqual(['demo1.codex', 'demo2.codex']);
  expect(matchAccountPattern(names, '*claude*')).toEqual(['demo1.claude']);
  expect(matchAccountPattern(names, 'missing')).toEqual([]);
});

it('detects terminal image protocols and renders valid PNG Kitty/iTerm2 chart payloads', () => {
  expect(detectImageProtocol({ isTTY: false }, { TERM_PROGRAM: 'ghostty' })).toBe('none');
  expect(detectImageProtocol({ isTTY: true }, { TERM: 'dumb', TERM_PROGRAM: 'ghostty' })).toBe('none');
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'ghostty' })).toBe('kitty');
  expect(detectImageProtocol({ isTTY: true }, { KITTY_WINDOW_ID: '1' })).toBe('kitty');
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'WezTerm' })).toBe('kitty');
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'iTerm.app' })).toBe('iterm2');
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'Apple_Terminal' })).toBe('none');
  // TERM_PROGRAM takes priority over stale inherited Ghostty/Kitty env vars
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'Apple_Terminal', GHOSTTY_RESOURCES_DIR: '/x' })).toBe('none');
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'vscode', KITTY_WINDOW_ID: '1' })).toBe('none');
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'iTerm.app', GHOSTTY_RESOURCES_DIR: '/x' })).toBe('iterm2');
  // Auto-detect disables inline images inside tmux/screen; SSH LC_TERMINAL=iterm2 works
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'ghostty', TMUX: '/tmp/tmux,1,0' })).toBe('none');
  expect(detectImageProtocol({ isTTY: true }, { TERM_PROGRAM: 'ghostty', STY: '123.pts' })).toBe('none');
  expect(detectImageProtocol({ isTTY: true }, { LC_TERMINAL: 'iTerm2' })).toBe('iterm2');
  // encodePng validates dimensions and buffer length
  expect(() => encodePng(10, 10, new Uint8Array(4))).toThrow(RangeError);
  expect(() => encodePng(0, 10, new Uint8Array(0))).toThrow(RangeError);

  const pts: UsagePoint[] = [
    { ts: now, account: 'a', provider: 'codex', label: '7d', pct: 20, resetsAt: null },
    { ts: now + hour, account: 'a', provider: 'codex', label: '7d', pct: 60, resetsAt: null },
    { ts: now, account: 'b', provider: 'claude', label: '7d', pct: 20, resetsAt: null },
    { ts: now + hour, account: 'b', provider: 'claude', label: '7d', pct: 60, resetsAt: null },
  ];
  const rendered = renderChartPng(pts, now, now + 2 * hour, 80, 11);
  expect(rendered).not.toBeNull();
  // PNG magic bytes + IHDR dimensions match
  expect(rendered!.png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(rendered!.png.readUInt32BE(16)).toBe(rendered!.pixelWidth);
  expect(rendered!.png.readUInt32BE(20)).toBe(rendered!.pixelHeight);

  const kitty = encodeKittyPng(rendered!.png, rendered!.cols, rendered!.rows, false);
  expect(kitty).toStartWith(`\x1b_Ga=T,f=100,c=${rendered!.cols},r=${rendered!.rows},q=2,m=`);
  expect(kitty).toContain('m=0,q=2;');

  const kittyLive = encodeKittyPng(rendered!.png, rendered!.cols, rendered!.rows, false, { id: 77, placementId: 1, noCursorMove: true });
  expect(kittyLive).toStartWith(`\x1b_Ga=T,f=100,c=${rendered!.cols},r=${rendered!.rows},i=77,p=1,C=1,q=2,m=`);
  expect(encodeKittyDelete(77, false)).toBe('\x1b_Ga=d,d=I,i=77,q=2;\x1b\\');

  // Huge heights are capped, available budget shrinks rows for live mode, and narrow cols do not exceed pane width
  const capped = renderChartPng(pts, now, now + 2 * hour, 25, 200)!;
  expect(capped.cols).toBe(25);
  expect(capped.rows).toBeLessThanOrEqual(63);
  const compactLive = renderChartPng(pts, now, now + 2 * hour, 80, 21, { available: 10 })!;
  expect(compactLive.rows).toBeLessThanOrEqual(10);

  // Many accounts fit cleanly within canvas without throwing or overflowing
  const manyPts: UsagePoint[] = Array.from({ length: 25 }, (_, i) => ({
    ts: now + hour, account: `acct-${i}`, provider: 'codex', label: '7d', pct: i * 4, resetsAt: null,
  }));
  expect(renderChartPng(manyPts, now, now + 2 * hour, 80, 11)).not.toBeNull();

  // Gridline-aligned values are enabled by default; `--no-values` (`showValues: false`) omits them
  const withoutValues = renderChartPng(pts, now, now + 2 * hour, 80, 11, { showValues: false });
  expect(withoutValues).not.toBeNull();
  expect(withoutValues!.png.equals(rendered!.png)).toBe(false);

  const kittyTmux = encodeKittyPng(rendered!.png, rendered!.cols, rendered!.rows, true);
  expect(kittyTmux).toStartWith('\x1bPtmux;\x1b\x1b_G');

  const iterm = encodeIterm2Png(rendered!.png, rendered!.cols, rendered!.rows, false);
  expect(iterm).toStartWith(`\x1b]1337;File=inline=1;size=${rendered!.png.length};width=${rendered!.cols};height=${rendered!.rows}`);
  expect(iterm.endsWith('\x07')).toBe(true);

  expect(renderPixelChart(pts, now, now + 2 * hour, 80, 11, 'none')).toBeNull();
  expect(renderPixelChart([], now, now + 2 * hour, 80, 11, 'kitty')).toBeNull();

  // Off-hours bands: Mon–Fri 10:00–19:00 are working hours; weekends & outside hours merge cleanly
  const fri08 = new Date(2026, 11, 11, 8, 0).getTime();
  const fri10 = new Date(2026, 11, 11, 10, 0).getTime();
  const fri19 = new Date(2026, 11, 11, 19, 0).getTime();
  const mon10 = new Date(2026, 11, 14, 10, 0).getTime();
  const mon12 = new Date(2026, 11, 14, 12, 0).getTime();
  expect(offHoursBands(fri08, mon12)).toEqual([
    { start: fri08, end: fri10 },
    { start: fri19, end: mon10 },
  ]);
  expect(offHoursBands(fri10, fri19)).toEqual([]);
});

it('computes linear and worktime estimate guidelines (flat during off-hours) and renders them on charts', () => {
  // CLI option parsing
  expect(parseEstimateMode(undefined)).toBeUndefined();
  expect(parseEstimateMode(false)).toBeUndefined();
  expect(parseEstimateMode(true)).toBe('linear');
  expect(parseEstimateMode('linear')).toBe('linear');
  expect(parseEstimateMode('work')).toBe('work');
  expect(parseEstimateMode('WORKTIME')).toBe('work');
  expect(parseEstimateMode('simple')).toBe('simple');
  expect(parseEstimateMode('text')).toBe('text');
  expect(() => parseEstimateMode('bogus')).toThrow(/Invalid --estimate mode/);

  // Compact line-1 legend formatting and line-2 estimate status formatting
  expect(formatSeriesLegendLabel('demo1.claude', '7d', 17.5)).toBe('demo1.claude 17.5%(7d)');
  expect(formatSeriesLegendLabel('demo1.agy', 'gemini (7d)', 17.5)).toBe('demo1.agy 17.5%(7d)');
  expect(formatSeriesLegendLabel('demo1.agy', 'gemini (5h)', 17.5)).toBe('demo1.agy 17.5%(5h)');
  expect(formatSeriesLegendLabel('demo1.agy', 'gemini (7d)', Number.NaN)).toBe('demo1.agy(7d) no data');
  expect(formatSeriesLegendLabel('demo1.claude', '', 17.5)).toBe('demo1.claude 17.5%');
  expect(formatEstimateSubLabel(17.5, 47.5)).toEqual({ text: 'est. 47.5%', alert: false });
  expect(formatEstimateSubLabel(84.0, 42.9)).toEqual({ text: 'est. 42.9% exceeded', alert: true });
  expect(formatEstimateSubLabel(100.0, 42.9)).toEqual({ text: 'est. 42.9% limited', alert: true });
  expect(formatEstimateSubLabel(50.0, null)).toBeNull();

  // 7d cycle starting Mon 2026-12-14 00:00 -> Mon 2026-12-21 00:00 has 5 * 9h = 45 work hours
  const mon00 = new Date(2026, 11, 14, 0, 0).getTime();
  const mon10 = new Date(2026, 11, 14, 10, 0).getTime();
  const mon1430 = new Date(2026, 11, 14, 14, 30).getTime();
  const mon19 = new Date(2026, 11, 14, 19, 0).getTime();
  const tue10 = new Date(2026, 11, 15, 10, 0).getTime();
  const fri19 = new Date(2026, 11, 18, 19, 0).getTime();
  const nextMon00 = new Date(2026, 11, 21, 0, 0).getTime();

  expect(workTimeMs(mon00, nextMon00)).toBe(45 * hour);
  expect(workTimeMs(mon19, tue10)).toBe(0);
  expect(workTimeMs(fri19, nextMon00)).toBe(0);

  // Work mode stays flat during off-hours (Mon 00->10 = 0%, Mon 19->Tue 10 = 20%, Fri 19->Mon 00 = 100%)
  expect(estimatePctAt(mon10, mon00, nextMon00, 'work')).toBeCloseTo(0, 6);
  expect(estimatePctAt(mon1430, mon00, nextMon00, 'work')).toBeCloseTo(10, 6);
  expect(estimatePctAt(mon19, mon00, nextMon00, 'work')).toBeCloseTo(20, 6);
  expect(estimatePctAt(tue10, mon00, nextMon00, 'work')).toBeCloseTo(20, 6);
  expect(estimatePctAt(fri19, mon00, nextMon00, 'work')).toBeCloseTo(100, 6);

  // Linear mode climbs uniformly regardless of off-hours
  expect(estimatePctAt(mon19, mon00, nextMon00, 'linear')).toBeCloseTo((19 / 168) * 100, 5);
  expect(estimatePctAt(tue10, mon00, nextMon00, 'linear')).toBeCloseTo((34 / 168) * 100, 5);

  // Weekend-only 5h cycle (0 work hours) gracefully falls back to linear
  const sat12 = new Date(2026, 11, 19, 12, 0).getTime();
  const sat17 = new Date(2026, 11, 19, 17, 0).getTime();
  expect(estimatePctAt(sat12 + 2.5 * hour, sat12, sat17, 'work')).toBeCloseTo(50, 6);

  // Piecewise-exact segments place knots at working-hour boundaries (10:00 & 19:00)
  const pts: UsagePoint[] = [
    { ts: mon10, account: 'demo1', provider: 'claude', label: '7d', pct: 5, resetsAt: new Date(nextMon00).toISOString() },
    { ts: tue10, account: 'demo1', provider: 'claude', label: '7d', pct: 24, resetsAt: new Date(nextMon00).toISOString() },
  ];
  const estWork = buildEstimateSegments(pts, '7d', mon00, tue10, 'work');
  expect(estWork.segments).toHaveLength(1);
  expect(estWork.segments[0]).toEqual([
    { ts: mon00, pct: 0 },
    { ts: mon10, pct: 0 },
    { ts: mon19, pct: 20 },
    { ts: tue10, pct: 20 },
  ]);

  const estLinear = buildEstimateSegments(pts, '7d', mon00, tue10, 'linear');
  expect(estLinear.segments).toHaveLength(1);
  expect(estLinear.segments[0]).toHaveLength(2);

  // Pixel PNG and Braille charts render distinctly across linear, work, simple, and text estimate modes
  const basePng = renderChartPng(pts, mon00, tue10, 80, 11)!;
  const linPng = renderChartPng(pts, mon00, tue10, 80, 11, { estimate: 'linear' })!;
  const workPng = renderChartPng(pts, mon00, tue10, 80, 11, { estimate: 'work' })!;
  const simplePng = renderChartPng(pts, mon00, tue10, 80, 11, { estimate: 'simple' })!;
  const textPng = renderChartPng(pts, mon00, tue10, 80, 11, { estimate: 'text' })!;
  expect(linPng.png.equals(basePng.png)).toBe(false);
  expect(workPng.png.equals(basePng.png)).toBe(false);
  expect(workPng.png.equals(linPng.png)).toBe(false);
  expect(simplePng.png.equals(linPng.png)).toBe(false);
  expect(simplePng.png.equals(textPng.png)).toBe(false);
  expect(textPng.png.equals(basePng.png)).toBe(false);

  const brailleWork = renderChart(pts, mon00, tue10, 80, 11, Infinity, undefined, 'work');
  expect(brailleWork[0]).toContain('[est: work 10-19]');
  const workLine1Idx = brailleWork.findIndex((line) => line.includes('demo1 24.0%(7d)'));
  expect(workLine1Idx).toBeGreaterThan(0);
  expect(brailleWork[workLine1Idx]).not.toContain('(est');
  expect(brailleWork[workLine1Idx + 1]).toContain('est. 20.0% exceeded');

  const brailleText = renderChart(pts, mon00, tue10, 80, 11, Infinity, undefined, 'text');
  expect(brailleText[0]).toContain('[est: text]');
  const textLine1Idx = brailleText.findIndex((line) => line.includes('demo1 24.0%(7d)'));
  expect(textLine1Idx).toBeGreaterThan(0);
  expect(brailleText[textLine1Idx]).not.toContain('(est');
  expect(brailleText[textLine1Idx + 1]).toContain('est. 20.2% exceeded');

  const brailleSimple = renderChart(pts, mon00, tue10, 80, 11, Infinity, undefined, 'simple');
  expect(brailleSimple[0]).toContain('[est: simple]');
  const simpleLine1Idx = brailleSimple.findIndex((line) => line.includes('demo1 24.0%(7d)'));
  expect(simpleLine1Idx).toBeGreaterThan(0);
  expect(brailleSimple[simpleLine1Idx]).not.toContain('(est');
  expect(brailleSimple[simpleLine1Idx + 1]).toContain('est. 20.2% exceeded');

  // Gemini weekly label renders as (7d) in legend while still computing 7d estimate duration
  const agyPts: UsagePoint[] = [
    { ts: mon10, account: 'demo1.agy', provider: 'agy', label: 'gemini (7d)', pct: 5, resetsAt: new Date(nextMon00).toISOString() },
    { ts: tue10, account: 'demo1.agy', provider: 'agy', label: 'gemini (7d)', pct: 24, resetsAt: new Date(nextMon00).toISOString() },
  ];
  const brailleAgy = renderChart(agyPts, mon00, tue10, 80, 11, Infinity, undefined, 'work');
  const agyLineIdx = brailleAgy.findIndex((line) => line.includes('demo1.agy 24.0%(7d)'));
  expect(agyLineIdx).toBeGreaterThan(0);
  expect(brailleAgy[agyLineIdx]).not.toContain('gemini');
  expect(brailleAgy[agyLineIdx + 1]).toContain('est. 20.0% exceeded');

  // ANSI color check for 2-line estimate legend: alert (exceeded/limited) uses red, on-pace uses dim
  const coloredPanel = attachEndLabels(
    ['', '', '', '', '', ''],
    10,
    6,
    new Map([
      [0, [{ row: 0, colorIndex: 0, name: 'a', pct: 100, text: 'a 100.0%(7d)' }]],
      [1, [{ row: 1, colorIndex: 0, name: 'a', pct: 100, text: 'est. 42.9% limited', isSubRow: true, alert: true }]],
      [2, [{ row: 2, colorIndex: 1, name: 'b', pct: 84, text: 'b 84.0%(7d)' }]],
      [3, [{ row: 3, colorIndex: 1, name: 'b', pct: 84, text: 'est. 42.9% exceeded', isSubRow: true, alert: true }]],
      [4, [{ row: 4, colorIndex: 2, name: 'c', pct: 22.5, text: 'c 22.5%(7d)' }]],
      [5, [{ row: 5, colorIndex: 2, name: 'c', pct: 22.5, text: 'est. 57.1%', isSubRow: true, alert: false }]],
    ]),
    ['\x1b[36m', '\x1b[32m', '\x1b[33m'],
    true,
    '16',
  );
  expect(coloredPanel[1]).toContain('\x1b[31mest. 42.9% limited\x1b[0m');
  expect(coloredPanel[3]).toContain('\x1b[31mest. 42.9% exceeded\x1b[0m');
  expect(coloredPanel[5]).toContain('\x1b[2mest. 57.1%\x1b[0m');

  // Wide Braille fallback when labels.length * 2 > plotRows stays within terminal width
  const sixPts: UsagePoint[] = Array.from({ length: 6 }, (_, i) => [
    { ts: mon10, account: `acct${i}.codex`, provider: 'codex', label: '7d', pct: 10 + i * 15, resetsAt: new Date(nextMon00).toISOString() },
    { ts: tue10, account: `acct${i}.codex`, provider: 'codex', label: '7d', pct: Math.min(100, 15 + i * 17), resetsAt: new Date(nextMon00).toISOString() },
  ]).flat();
  const sixBraille = renderChart(sixPts, mon00, tue10, 80, 11, Infinity, undefined, 'linear');
  for (const line of sixBraille) {
    expect(visibleLength(line)).toBeLessThanOrEqual(80);
  }

  // Pixel PNG with many accounts + estimate active handles 2-line panel overflow (+N more) cleanly
  const twelvePts: UsagePoint[] = Array.from({ length: 12 }, (_, i) => [
    { ts: mon10, account: `acct${i}.codex`, provider: 'codex', label: '7d', pct: i * 8, resetsAt: new Date(nextMon00).toISOString() },
    { ts: tue10, account: `acct${i}.codex`, provider: 'codex', label: '7d', pct: Math.min(100, 5 + i * 9), resetsAt: new Date(nextMon00).toISOString() },
  ]).flat();
  const overflowPng = renderChartPng(twelvePts, mon00, tue10, 80, 11, { estimate: 'simple' });
  expect(overflowPng).not.toBeNull();
  expect(overflowPng!.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

  // Early reset (overlapping observed cycles) clips previous cycle at next cycle's start without crossing overlap
  const earlyReset = new Date(2026, 11, 16, 0, 0).getTime(); // Wed 00:00 (2 days after Mon 00:00)
  const earlyResetEnd = earlyReset + 7 * 24 * hour;
  const overlapPts: UsagePoint[] = [
    { ts: mon10, account: 'demo1', provider: 'claude', label: '7d', pct: 30, resetsAt: new Date(nextMon00).toISOString() },
    { ts: earlyReset + hour, account: 'demo1', provider: 'claude', label: '7d', pct: 5, resetsAt: new Date(earlyResetEnd).toISOString() },
  ];
  const overlapEst = buildEstimateSegments(overlapPts, '7d', mon00, earlyReset + 24 * hour, 'linear');
  expect(overlapEst.segments).toHaveLength(2);
  // First segment ends cleanly at earlyReset (where second cycle starts) — no crossing overlap!
  expect(overlapEst.segments[0]![overlapEst.segments[0]!.length - 1]!.ts).toBe(earlyReset);
  expect(overlapEst.segments[1]![0]!.ts).toBe(earlyReset);
  expect(overlapEst.segments[1]![0]!.pct).toBe(0);

  // Deduplication checks all visible cycles (different earlier cycles must not collide)
  const aEst = buildEstimateSegments(
    [
      { ts: mon10, account: 'a', provider: 'codex', label: '5h', pct: 10, resetsAt: new Date(mon10 + 5 * hour).toISOString() },
      { ts: mon19 + hour, account: 'a', provider: 'codex', label: '5h', pct: 20, resetsAt: new Date(mon19 + 5 * hour).toISOString() },
    ],
    '5h',
    mon10,
    mon19 + 5 * hour,
    'linear',
  );
  const bEst = buildEstimateSegments(
    [
      { ts: mon10 + 2 * hour, account: 'b', provider: 'codex', label: '5h', pct: 10, resetsAt: new Date(mon10 + 7 * hour).toISOString() },
      { ts: mon19 + hour, account: 'b', provider: 'codex', label: '5h', pct: 20, resetsAt: new Date(mon19 + 5 * hour).toISOString() },
    ],
    '5h',
    mon10,
    mon19 + 5 * hour,
    'linear',
  );
  expect(estimateCyclesMatch(aEst.renderedCycles, bEst.renderedCycles)).toBe(false);
  expect(estimateCyclesMatch(aEst.renderedCycles, aEst.renderedCycles)).toBe(true);

  // Narrow pixel chart renders cleanly with estimate header & legend
  const narrowPng = renderChartPng(pts, mon00, tue10, 44, 11, { estimate: 'work' });
  expect(narrowPng).not.toBeNull();
});
