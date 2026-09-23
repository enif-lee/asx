import { describe, it, expect } from 'vitest';
import chalk from 'chalk';
import { renderUsageBar } from './utils/bar.js';
import {
  isMinorWindow, parseCompactAccount, parseUsageWindowLine, recolorUsageLine, renderCompactUsage, renderWindowBar, windowSecsFromLabel,
} from './cli-usage-compact.js';

const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');
chalk.level = 1;

const line = (label: string, used: number, elapsed: number | null, reset = '4h 10m left') =>
  `${label}:  ${renderUsageBar(used, elapsed)} used ${used.toFixed(1)}%${reset ? ` - ${reset}` : ''}`;

describe('parseUsageWindowLine', () => {
  it('reads label, used %, elapsed and a compact reset', () => {
    const w = parseUsageWindowLine(line('5h', 9, 0.2))!;
    expect(w.label).toBe('5h');
    expect(w.usedPct).toBe(9);
    expect(w.elapsed).toBeCloseTo(0.2);
    expect(w.reset).toBe('4h10m');
    expect(parseUsageWindowLine(line('gemini (7d)', 25.7, null, '1d 0h left'))).toMatchObject({ label: 'gemini (7d)', reset: '1d0h' });
    expect(parseUsageWindowLine(line('7d', 100, null, 'resets now'))!.reset).toBe('now');
    expect(parseUsageWindowLine(`monthly: ${renderUsageBar(20)} used 20.0% ($29.31/$150.00) - 5d 0h left`)).toMatchObject({ usedPct: 20, reset: '5d0h' });
    expect(parseUsageWindowLine(line('5h', 0, null, ''))!.reset).toBe('');
    expect(parseUsageWindowLine('plan=pro')).toBeNull();
  });
});

describe('pace colors survive the uncolored usage cache', () => {
  it('recovers elapsed from colored over-pace bars, ▒ shading, or label + time left', () => {
    expect(parseUsageWindowLine(line('7d', 80, 0.5))!.elapsed).toBeCloseTo(0.5); // dim █ estimate
    expect(parseUsageWindowLine(strip(line('7d', 20, 0.5)))!.elapsed).toBeCloseTo(0.5); // ▒ survives stripping
    // Uncolored over-pace bar: only the window label + time left tell elapsed.
    const plain = strip(line('5h', 80, 0.5, '2h 30m left'));
    expect(parseUsageWindowLine(plain, 'claude')!.elapsed).toBeCloseTo(0.5);
    // Providers that never shade elapsed keep absolute bands.
    expect(parseUsageWindowLine(plain, 'zai')!.elapsed).toBeNull();
    expect(windowSecsFromLabel('gemini (7d)')).toBe(7 * 86400);
    expect(windowSecsFromLabel('weekly')).toBe(7 * 86400);
    expect(windowSecsFromLabel('web/mo')).toBe(30 * 86400);
    expect(windowSecsFromLabel('total')).toBeNull();
  });

  it('compact bars use renderUsageBar colors even from an uncolored line', () => {
    for (const [used, elapsed] of [[9, 0.2], [60, 0.5], [95, null], [5, null]] as const) {
      const w = parseUsageWindowLine(strip(line('5h', used, elapsed, elapsed == null ? '' : '4h 0m left')), 'zai')!;
      w.elapsed = elapsed;
      expect(renderWindowBar(w, 10)).toBe(renderUsageBar(used, elapsed, 10).slice(1, -1));
    }
    const over = parseUsageWindowLine(strip(line('5h', 80, 0.5, '2h 30m left')), 'claude')!;
    expect(renderWindowBar(over, 10)).toBe(renderUsageBar(80, 0.5, 10).slice(1, -1));
  });

  it('recolors uncolored table lines and leaves colored or non-bar lines alone', () => {
    const colored = line('5h', 60, 0.5, '2h 30m left');
    expect(recolorUsageLine(strip(colored), 'claude')).toBe(colored);
    expect(recolorUsageLine(colored, 'claude')).toBe(colored);
    expect(recolorUsageLine('plan=pro', 'codex')).toBe('plan=pro');
  });
});

describe('parseCompactAccount', () => {
  it('pulls plan, limit flag and windows; keeps a note when there are no bars', () => {
    const a = parseCompactAccount({ name: 'x', provider: 'codex', usage: ['plan=pro (limit reached)', line('7d', 100, 0.5)].join('\n') });
    expect(a).toMatchObject({ plan: 'pro', limitReached: true, note: '' });
    expect(a.windows).toHaveLength(1);
    expect(parseCompactAccount({ name: 'y', provider: 'zai', usage: 'plan: max' }).plan).toBe('max');
    expect(parseCompactAccount({ name: 'z', provider: 'agy', usage: 'token expired — run asx login' }).note).toBe('token expired — run asx login');
  });

  it('leaves out minor windows per provider', () => {
    const labels = (provider: string, ls: string[]) =>
      parseCompactAccount({ name: 'a', provider, usage: ls.map((l) => line(l, 10, null)).join('\n') }).windows.map((w) => w.label);
    expect(labels('agy', ['gemini (5h)', 'gemini (7d)', 'claude (5h)', 'claude (7d)'])).toEqual(['gemini (5h)', 'gemini (7d)']);
    expect(labels('claude', ['5h', '7d', 'Fable', 'Extra'])).toEqual(['5h', '7d']);
    expect(labels('codex', ['7d', 'credits $0.00'])).toEqual(['7d']);
    expect(labels('cursor', ['total', 'auto', 'api'])).toEqual(['total', 'auto']);
    expect(labels('zai', ['5h', 'web/mo'])).toEqual(['5h', 'web/mo']);
  });
});

describe('renderCompactUsage', () => {
  const rows = [
    { name: 'ed.claude', provider: 'claude', usage: ['subscription=max', line('5h', 0, null, ''), line('7d', 100, 0.5, '3d 13h left'), line('Sonnet', 83, 0.5, '3d 13h left')].join('\n') },
    { name: 'pz', provider: 'zai', usage: ['plan: max', line('5h', 1, 0.1, '2h 44m left')].join('\n') },
    { name: 'pd', provider: 'devin', usage: '' },
  ];

  it('prints one aligned line per account', () => {
    const out = renderCompactUsage(rows, { cols: 200 }).map(strip);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatch(/^ed\.claude {2}claude {2}max {3}5h {5}░{10} {3}0% {6} {3}7d {5}█{10} 100% 3d13h {3}Sonnet █{8}░{2} {2}83% 3d13h$/);
    expect(out[1].indexOf('5h')).toBe(out[0].indexOf('5h'));
    expect(out[2]).toBe(`${'pd'.padEnd(9)}  ${'devin'.padEnd(6)}  ${''.padEnd(3)}  —`);
  });

  it('wraps at window boundaries onto the same grid', () => {
    const out = renderCompactUsage(rows, { cols: 90 }).map(strip);
    expect(out).toHaveLength(4);
    expect(out[1].trimStart().startsWith('Sonnet')).toBe(true);
    expect(out[1].indexOf('Sonnet')).toBe(out[0].indexOf('5h'));
    expect(out.every((l) => l.length <= 90)).toBe(true);
  });
});
