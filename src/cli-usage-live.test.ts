import { describe, it, expect } from 'vitest';
import Table from 'cli-table3';
import { chartHeightFor, columnizeTable, composeLiveFrame, truncateAnsi } from './cli-usage-live.js';

const strip = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
const base = { rows: 10, cols: 60, now: 1_000_000, intervalMs: 5 * 60_000 };

describe('truncateAnsi', () => {
  it('counts only visible characters and closes styling when it cuts', () => {
    expect(truncateAnsi('\u001b[32mhello\u001b[0m world', 7)).toBe('\u001b[32mhello\u001b[0m w\u001b[0m');
    expect(strip(truncateAnsi('\u001b[32mhello\u001b[0m world', 6))).toBe('hello ');
    expect(truncateAnsi('short', 10)).toBe('short');
    expect(strip(truncateAnsi('[█████░░░░░] 50%', 8))).toBe('[█████░░');
  });
});

describe('columnizeTable', () => {
  const table = () => {
    const t = new Table({ head: ['Account', 'Usage'], style: { head: [], border: [], compact: false } });
    for (let i = 0; i < 6; i++) t.push([`acct${i}`, `5h: ${i}0%\n7d: ${i}5%`]);
    return [...t.toString().split('\n'), 'legend'];
  };

  it('packs whole account rows into side-by-side tables that fit the height', () => {
    const lines = table(); // 3 header + 6×2 rows + 5 separators + bottom + legend = 22
    const width = strip(lines[0]).length;
    const out = columnizeTable(lines, width * 2 + 2, 13);
    expect(out.length).toBeLessThanOrEqual(13);
    expect(out[out.length - 1]).toBe('legend');
    const [left, right] = [out.map((l) => l.slice(0, width)), out.map((l) => l.slice(width + 2))];
    expect(left[1]).toContain('Account');
    expect(right[1]).toContain('Account');
    expect(left.join('\n')).toContain('acct0');
    expect(right.join('\n')).toContain('acct5');
    // Every account appears exactly once, with both of its lines.
    for (let i = 0; i < 6; i++) {
      expect(out.join('\n').match(new RegExp(`acct${i}`, 'g'))).toHaveLength(1);
      expect(out.join('\n')).toContain(`7d: ${i}5%`);
    }
    expect(strip(left[left.length - 2]).startsWith('└') || strip(left[left.length - 3]).startsWith('└')).toBe(true);
  });

  it('keeps the single table when it fits or the terminal is too narrow', () => {
    const lines = table();
    expect(columnizeTable(lines, 500, 40)).toBe(lines);
    expect(columnizeTable(lines, strip(lines[0]).length + 5, 13)).toBe(lines);
    expect(columnizeTable(['plain', 'text'], 200, 1)).toEqual(['plain', 'text']);
  });
});

describe('composeLiveFrame', () => {
  it('fills exactly the terminal height with header, body and footer', () => {
    const lines = composeLiveFrame({ ...base, cols: 100, body: ['row a', 'row b'], updatedAt: base.now, nextAt: base.now + 272_000, scope: 'codex' });
    expect(lines).toHaveLength(10);
    expect(strip(lines[0])).toMatch(/^asx usage live · codex {2}updated \d\d:\d\d:\d\d · next refresh in 4:32$/);
    expect(lines.slice(2, 4).map(strip)).toEqual(['row a', 'row b']);
    expect(strip(lines[9])).toBe('r refresh · q quit · every 5m');
  });

  it('shows refresh progress and failures in the header', () => {
    expect(strip(composeLiveFrame({ ...base, body: [], fetching: 'pc' })[0])).toContain('refreshing pc…');
    expect(strip(composeLiveFrame({ ...base, body: [], fetching: '' })[0])).toContain('refreshing…');
    expect(strip(composeLiveFrame({ ...base, body: [], error: 'boom' })[0])).toContain('refresh failed: boom');
    expect(strip(composeLiveFrame({ ...base, body: [] })[2])).toBe('Loading usage…');
  });

  it('adds the chart under the body only when it fits', () => {
    const chart = ['usage %', 'plot 1', 'plot 2'];
    const lines = composeLiveFrame({ ...base, body: ['row a'], chart });
    expect(lines.slice(2, 7).map(strip)).toEqual(['row a', '', 'usage %', 'plot 1', 'plot 2']);
    const full = composeLiveFrame({ ...base, body: Array.from({ length: 6 }, (_, i) => `r${i}`), chart });
    expect(full.map(strip)).not.toContain('usage %');
  });

  it('sizes the chart to the rows left (10k+1 plot rows)', () => {
    expect(chartHeightFor(40, 12)).toBe(21);
    expect(chartHeightFor(30, 12)).toBe(11);
    expect(chartHeightFor(24, 12)).toBeNull();
    expect(chartHeightFor(60, 5)).toBe(41);
  });

  it('clips a tall body with a hint and clips wide lines', () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i} ${'x'.repeat(100)}`);
    const lines = composeLiveFrame({ ...base, body });
    expect(lines).toHaveLength(10);
    expect(strip(lines[8])).toBe('… 14 more lines — enlarge the terminal');
    expect(lines.every((l) => strip(l).length <= 60)).toBe(true);
  });
});
