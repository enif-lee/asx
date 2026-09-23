import { describe, expect, it } from 'vitest';
import {
  annotateChartFrame,
  buildChartSeries,
  buildLineGraphSpec,
  chartRowOfPct,
  parseTimeArg,
  pickWindowLabel,
  renderChartWithPanel,
  resampleSeries,
} from './cli-usage.js';
import type { UsageHistoryRow } from './gateway/stats.js';

const row = (ts: number, account: string, label: string, pct: number, provider = 'p'): UsageHistoryRow => ({
  id: 0, ts, account, provider, label, used: pct, limit: 100, pct, resetsAt: null,
});

describe('parseTimeArg', () => {
  const now = 1_800_000_000_000;
  it('parses relative durations', () => {
    expect(parseTimeArg('14d', now)).toBe(now - 14 * 86_400_000);
    expect(parseTimeArg('24h', now)).toBe(now - 24 * 3_600_000);
    expect(parseTimeArg('2w', now)).toBe(now - 2 * 604_800_000);
    expect(parseTimeArg('90m', now)).toBe(now - 90 * 60_000);
  });
  it('parses epochs and dates', () => {
    expect(parseTimeArg('1800000000', now)).toBe(1_800_000_000_000); // s epoch
    expect(parseTimeArg('1800000000000', now)).toBe(1_800_000_000_000); // ms epoch
    expect(parseTimeArg('2026-09-01', now)).toBe(Date.parse('2026-09-01'));
  });
  it('rejects junk', () => {
    expect(() => parseTimeArg('yesterdayish', now)).toThrow(/invalid time/);
    expect(parseTimeArg(undefined, now)).toBeUndefined();
  });
});

describe('pickWindowLabel', () => {
  it('prefers weekly windows, then monthly/total, then most common', () => {
    expect(pickWindowLabel(['5h', '7d'])).toBe('7d');
    expect(pickWindowLabel(['weekly', '5h'])).toBe('weekly');
    expect(pickWindowLabel(['5h', 'monthly'])).toBe('monthly');
    expect(pickWindowLabel(['total', 'auto'])).toBe('total');
    expect(pickWindowLabel(['credits'])).toBe('credits');
    expect(pickWindowLabel(['claude (7d)', 'gemini (7d)'])).toBe('gemini (7d)');
    expect(pickWindowLabel(['gemini (5h)', 'gemini (7d)'])).toBe('gemini (7d)');
    expect(pickWindowLabel(['claude', 'gemini'])).toBe('gemini');
    expect(pickWindowLabel(['claude', 'Session'])).toBe('Session');
    expect(pickWindowLabel(['claude', 'Session', 'gemini'])).toBe('gemini');
    expect(pickWindowLabel([])).toBeUndefined();
  });
});

describe('buildChartSeries', () => {
  it('groups one series per account, alpha-sorted, weekly label preferred', () => {
    const rows = [
      row(3, 'b.acct', '7d', 30), row(1, 'b.acct', '7d', 10), row(2, 'b.acct', '5h', 90),
      row(1, 'a.acct', '5h', 5), row(2, 'a.acct', '5h', 15),
    ];
    const series = buildChartSeries(rows);
    expect(series.map((s) => s.name)).toEqual(['a.acct', 'b.acct']);
    expect(series[0].label).toBe('5h');
    expect(series[0].points.map((p) => p.pct)).toEqual([5, 15]);
    expect(series[1].label).toBe('7d');
    expect(series[1].points.map((p) => p.ts)).toEqual([1, 3]); // sorted by ts
  });
  it('honors an explicit window and drops accounts without it', () => {
    const rows = [row(1, 'a', '5h', 5), row(1, 'b', '7d', 9)];
    const series = buildChartSeries(rows, '5h');
    expect(series).toHaveLength(1);
    expect(series[0].name).toBe('a');
  });
  it('prefers gemini (7d) over Claude and joins historical Session/gemini snapshots', () => {
    const rows = [
      row(1, 'my.agy', 'claude (7d)', 20),
      row(1, 'my.agy', 'gemini (7d)', 40),
      row(2, 'my.agy', 'gemini (5h)', 85),
      row(2, 'my.agy', 'gemini (7d)', 50),
    ];
    const series = buildChartSeries(rows);
    expect(series).toHaveLength(1);
    expect(series[0].name).toBe('my.agy');
    expect(series[0].label).toBe('gemini (7d)');
    expect(series[0].points.map((p) => p.pct)).toEqual([40, 50]);
  });
});

describe('resampleSeries', () => {
  const pts = [{ ts: 0, pct: 0 }, { ts: 100, pct: 100 }];
  it('linearly interpolates onto a uniform grid', () => {
    const v = resampleSeries(pts, 0, 100, 5);
    expect(v).toEqual([0, 25, 50, 75, 100]);
  });
  it('zero-fills columns with no observed data', () => {
    const v = resampleSeries([{ ts: 40, pct: 20 }, { ts: 60, pct: 80 }], 0, 100, 11);
    expect(v.slice(0, 4)).toEqual([0, 0, 0, 0]); // before first sample
    expect(v[4]).toBe(20);                        // t=40: first sample
    expect(v[5]).toBe(50);                        // t=50: midpoint lerp
    expect(v[6]).toBe(80);                        // t=60: last sample
    expect(v.slice(7)).toEqual([0, 0, 0, 0]);     // after last sample
  });
  it('clamps to 0..100 and leaves a single point as a lone spike', () => {
    expect(resampleSeries([{ ts: 0, pct: 140 }], 0, 100, 4)).toEqual([100, 0, 0, 0]);
  });
  it('never draws a sloped line into a reset: holds, then drops at the next sample', () => {
    const v = resampleSeries([{ ts: 0, pct: 90 }, { ts: 100, pct: 10 }], 0, 100, 5);
    expect(v).toEqual([90, 90, 90, 90, 10]);
  });
  it('drops to 0 at a known reset time, then climbs to the next sample', () => {
    const v = resampleSeries([{ ts: 0, pct: 90, resetsAt: 50 }, { ts: 100, pct: 20 }], 0, 100, 5);
    expect(v).toEqual([90, 90, 0, 10, 20]);
    // A reset time outside the gap is ignored (fallback step).
    expect(resampleSeries([{ ts: 0, pct: 90, resetsAt: 500 }, { ts: 100, pct: 20 }], 0, 100, 3)).toEqual([90, 90, 20]);
  });
  it('keeps interpolating rising and flat segments', () => {
    expect(resampleSeries([{ ts: 0, pct: 10, resetsAt: 50 }, { ts: 100, pct: 30 }], 0, 100, 3)).toEqual([10, 20, 30]);
  });
});

describe('buildLineGraphSpec', () => {
  const opts = { fromMs: 0, toMs: 100_000, width: 40, height: 11 };

  it('produces one series per account with legend and range-fit x labels', () => {
    const spec = buildLineGraphSpec([
      { name: 'a.acct', label: '7d', points: [{ ts: 0, pct: 0 }, { ts: 100_000, pct: 100 }] },
      { name: 'b.acct', label: '7d', points: [{ ts: 0, pct: 50 }, { ts: 100_000, pct: 50 }] },
      { name: 'empty', label: '7d', points: [] },
    ], opts);
    expect(spec).not.toBeNull();
    // 2 real series (empty dropped) + 9 faint guide series at each 10%.
    expect(spec!.props.data).toHaveLength(11);
    expect(spec!.props.data[0].values).toHaveLength(40);
    spec!.props.data.slice(2).forEach((g, i) => {
      expect(g.values.every((v) => v === (i + 1) * 10)).toBe(true); // guides = 10..90%
    });
    expect(spec!.props.yDomain).toEqual([0, 100]);
    expect(spec!.props.yLabels).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(spec!.props.xLabels.length).toBeGreaterThanOrEqual(2);
    expect(spec!.endLabels.map((l) => l.text)).toEqual(['a.acct (7d) — 100.0%', 'b.acct (7d) — 50.0%']);
    expect(spec!.endLabels.map((l) => l.row)).toEqual([0, 5]); // 100% → top row, 50% → middle row
  });

  it('snaps height up to a 10k+1 row count so per-10% y labels space evenly', () => {
    // ink-chart puts each numeric label at round((1 - v/100) * (h-1)); only
    // h = 10k+1 gives the 11 marks a uniform row gap (k rows each).
    const s = [{ name: 'a', label: '7d', points: [{ ts: 0, pct: 1 }] }];
    const h = (height: number) => buildLineGraphSpec(s, { fromMs: 0, toMs: 100_000, height })!.props.height;
    expect(h(15)).toBe(21);
    expect(h(21)).toBe(21);
    expect(h(22)).toBe(31);
    expect(h(4)).toBe(11);   // below the minimum uniform height → floor 11
    expect(h(10.7)).toBe(11);
  });

  it('returns null for empty input or a zero range', () => {
    expect(buildLineGraphSpec([], opts)).toBeNull();
    expect(buildLineGraphSpec(
      [{ name: 'x', label: 't', points: [{ ts: 0, pct: 1 }] }],
      { fromMs: 5, toMs: 5 },
    )).toBeNull();
  });
});

describe('chartRowOfPct', () => {
  it('maps 100% to the top row and 0% to the bottom row', () => {
    expect(chartRowOfPct(100, 15)).toBe(0);
    expect(chartRowOfPct(0, 15)).toBe(14);
    expect(chartRowOfPct(50, 11)).toBe(5);
  });
  it('clamps out-of-range values', () => {
    expect(chartRowOfPct(140, 10)).toBe(0);
    expect(chartRowOfPct(-5, 10)).toBe(9);
  });
});

describe('annotateChartFrame', () => {
  const frame = '100│      \n   │      \n  0│------\n   └------\n    a    b\n';
  it('appends labels on their target rows; same-row collisions nudge to a free row', () => {
    const out = annotateChartFrame(frame, 3, [
      { row: 0, color: '', name: 'a.acct', pct: 100, text: 'a.acct — 100.0%' },
      { row: 2, color: '', name: 'b.acct', pct: 50, text: 'b.acct — 50.0%' },
      { row: 2, color: '', name: 'c.acct', pct: 51, text: 'c.acct — 51.0%' },
    ]);
    const lines = out.split('\n');
    expect(lines[0]).toContain('a.acct — 100.0%');
    expect(lines[2]).toContain('c.acct — 51.0%'); // higher pct keeps the row
    expect(lines[1]).toContain('b.acct — 50.0%'); // row 2 taken → nudged up (no room below)
    expect(lines[3]).toBe('   └------'); // axis untouched
    expect(lines[4]).toBe('    a    b\n'.trimEnd()); // x labels untouched
  });
  it('nudges down when a lower row is free', () => {
    const out = annotateChartFrame(frame, 3, [
      { row: 0, color: '', name: 'a', pct: 90, text: 'a' },
      { row: 0, color: '', name: 'b', pct: 91, text: 'b' },
    ]);
    const lines = out.split('\n');
    expect(lines[0]).toContain('b'); // higher pct keeps the row
    expect(lines[1]).toContain('a');
  });
  it('ignores labels outside the plot rows', () => {
    const out = annotateChartFrame(frame, 3, [{ row: 4, color: '', name: 'x', pct: 1, text: 'x' }]);
    expect(out.split('\n')[4]).not.toContain('x —');
  });
});

describe('renderChartWithPanel', () => {
  it('places each entry at its series row right of the chart, nudging collisions down', () => {
    const frame = '100│----\n   │    \n  0│----\n   └----\n';
    const out = renderChartWithPanel(frame, 8, 3, [
      { row: 0, color: '', name: 'a', pct: 95, text: 'a (7d) — 95.0%' },
      { row: 0, color: '', name: 'b', pct: 94, text: 'b (7d) — 94.0%' },
      { row: 2, color: '', name: 'c', pct: 5, text: 'c (7d) — 5.0%' },
    ]);
    const lines = out.split('\n');
    expect(lines[0]).toContain('■ a (7d) — 95.0%');
    expect(lines[1]).toContain('■ b (7d) — 94.0%'); // same row → nudged down
    expect(lines[2]).toContain('■ c (7d) — 5.0%');
    expect(lines[3]).toBe('   └----'); // axis untouched
  });
});
