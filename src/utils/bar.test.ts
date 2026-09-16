import { describe, expect, it } from 'vitest';
import chalk from 'chalk';
import { elapsedFromEndAndWindow, elapsedFromRange, formatReset, renderUsageBar, toMs } from './bar.js';

const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

describe('renderUsageBar', () => {
  it('fills from the left by used percent', () => {
    expect(strip(renderUsageBar(25))).toBe('[█████░░░░░░░░░░░░░░░]');
    expect(strip(renderUsageBar(0))).toBe('[░░░░░░░░░░░░░░░░░░░░]');
    expect(strip(renderUsageBar(100))).toBe('[████████████████████]');
  });

  it('shades elapsed-but-unspent time as dim gray ▒', () => {
    // used 20% (4 filled), elapsed 50% → ▒ band on indices 4..9
    expect(strip(renderUsageBar(20, 0.5))).toBe('[████▒▒▒▒▒▒░░░░░░░░░░]');
  });

  it('clamps elapsed to the bar', () => {
    expect(strip(renderUsageBar(10, 1))).toBe('[██▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒]');
    expect(strip(renderUsageBar(10, 0))).toBe('[██░░░░░░░░░░░░░░░░░░]');
  });

  it('omits shading when elapsed is unknown', () => {
    expect(strip(renderUsageBar(20))).not.toContain('▒');
    expect(strip(renderUsageBar(20, null))).not.toContain('▒');
    expect(strip(renderUsageBar(20, Number.NaN))).not.toContain('▒');
  });

  it('colors the fill by pace level (elapsed is the denominator)', () => {
    const prev = chalk.level;
    chalk.level = 3;
    try {
      // used 20 vs elapsed 50% (40% of estimate) → green; 40/50 (80%) → yellow; 60/50 → red
      expect(renderUsageBar(20, 0.5)).toContain('92m█');
      expect(renderUsageBar(40, 0.5)).toContain('93m█');
      expect(renderUsageBar(60, 0.5)).toContain('91m█');
      // no elapsed → absolute fallback bands still apply
      expect(renderUsageBar(80)).toContain('91m█');
    } finally {
      chalk.level = prev;
    }
  });

  it('dims the estimate and keeps the excess bright when over pace', () => {
    const prev = chalk.level;
    chalk.level = 3; // force ANSI so dim codes are observable
    try {
      const dimCount = (s: string) => s.split('\u001b[2m').length - 1;
      // used 80, elapsed 50%: 10 estimate █ + 4 future ░ are dim, 6 excess █ stay bright
      expect(dimCount(renderUsageBar(80, 0.5))).toBe(14);
      // the 6 excess cells are undimmed bright red: color opens straight onto █ (dimmed cells interleave a 2m code)
      expect(renderUsageBar(80, 0.5).split('91m█').length - 1).toBe(6);
      // no elapsed info: only the 4 future ░ are dim
      expect(dimCount(renderUsageBar(80))).toBe(4);
      // elapsed band is dim gray: used 20, elapsed 50% → 6 ▒ + 10 ░ are dim
      expect(dimCount(renderUsageBar(20, 0.5))).toBe(16);
    } finally {
      chalk.level = prev;
    }
  });
});

describe('toMs', () => {
  it('coerces dates, epochs and strings', () => {
    expect(toMs(new Date('2026-07-23T00:00:00Z'))).toBe(Date.parse('2026-07-23T00:00:00Z'));
    expect(toMs(1_783_000_000_000)).toBe(1_783_000_000_000); // ms epoch
    expect(toMs(1_783_000_000)).toBe(1_783_000_000_000); // seconds epoch
    expect(toMs('2026-07-23T00:00:00Z')).toBe(Date.parse('2026-07-23T00:00:00Z'));
  });

  it('rejects relative durations and garbage', () => {
    expect(toMs(533263)).toBeNull(); // looks like reset_after_seconds
    expect(toMs('not a date')).toBeNull();
    expect(toMs(null)).toBeNull();
    expect(toMs(undefined)).toBeNull();
  });
});

describe('elapsed helpers', () => {
  const s = Date.parse('2026-07-07T00:00:00Z');
  const e = Date.parse('2026-07-14T00:00:00Z');

  it('elapsedFromRange measures window progress', () => {
    expect(elapsedFromRange(s, s, e)).toBe(0);
    expect(elapsedFromRange((s + e) / 2, s, e)).toBe(0.5);
    expect(elapsedFromRange(e + 1000, s, e)).toBe(1); // clamped
    expect(elapsedFromRange(s, null, e)).toBeNull();
    expect(elapsedFromRange(s, e, s)).toBeNull(); // inverted
  });

  it('elapsedFromEndAndWindow derives progress from end + length', () => {
    const week = 7 * 86400;
    expect(elapsedFromEndAndWindow((s + e) / 2, e, week)).toBeCloseTo(0.5, 10);
    expect(elapsedFromEndAndWindow(e, e, week)).toBe(1);
    expect(elapsedFromEndAndWindow(s, e, week)).toBe(0);
    expect(elapsedFromEndAndWindow(s, e, null)).toBeNull();
    expect(elapsedFromEndAndWindow(s, null, week)).toBeNull();
  });
});

describe('formatReset', () => {
  it('renders only compact remaining time in days, hours, and minutes', () => {
    const now = Date.UTC(2026, 8, 14, 12, 0, 0);
    expect(formatReset(now + ((3 * 24 + 2) * 60 + 30) * 60_000, now)).toBe('3d 2h left');
    expect(formatReset(now + (2 * 60 + 5) * 60_000, now)).toBe('2h 5m left');
    expect(formatReset(now + 5 * 60_000, now)).toBe('5m left');
    expect(formatReset(now - 60_000, now)).toBe('resets now');
  });

  it('returns empty on bad input', () => {
    expect(formatReset('garbage')).toBe('');
  });
});

