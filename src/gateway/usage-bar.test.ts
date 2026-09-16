import { describe, expect, it } from 'vitest';
import { usageLevel, windowBarLayout } from './usage-bar.js';

describe('windowBarLayout', () => {
  it('uses absolute bands only when elapsed is unknown', () => {
    expect(usageLevel(0)).toBe('ok');
    expect(usageLevel(10)).toBe('ok');
    expect(usageLevel(10.1)).toBe('warn');
    expect(usageLevel(30)).toBe('warn');
    expect(usageLevel(30.1)).toBe('danger');
  });

  it('levels against the elapsed estimate: 70% warns, over pace is danger', () => {
    expect(usageLevel(20, 40)).toBe('ok');      // 50% of estimate
    expect(usageLevel(28, 40)).toBe('warn');    // exactly 70% of estimate
    expect(usageLevel(39, 40)).toBe('warn');    // under but within 70%
    expect(usageLevel(41, 40)).toBe('danger');  // over pace
    expect(usageLevel(1, 0)).toBe('danger');    // any use before the window starts
    expect(usageLevel(0, 0)).toBe('ok');
  });

  it('fills the full used width when elapsed is unknown', () => {
    const b = windowBarLayout({ usedPct: 42.36, elapsedPct: null });
    expect(b.fillPct).toBeCloseTo(42.36);
    expect(b.elapsedWidthPct).toBe(0);
    expect(b.over).toBeNull();
    expect(b.usedLabel).toBe('used 42.4%');
    expect(b.level).toBe('danger');
  });

  it('clips fill to elapsed and exposes a bright over-pace segment', () => {
    const b = windowBarLayout({ usedPct: 80, elapsedPct: 50 });
    expect(b.fillPct).toBe(50);
    expect(b.elapsedWidthPct).toBe(50);
    expect(b.over).toEqual({ leftPct: 50, widthPct: 30 });
    expect(b.level).toBe('danger');
  });

  it('hides over-pace when usage is at or under elapsed', () => {
    const b = windowBarLayout({ usedPct: 20, elapsedPct: 40 });
    expect(b.fillPct).toBe(20);
    expect(b.elapsedWidthPct).toBe(40);
    expect(b.over).toBeNull();
    expect(b.level).toBe('ok');
  });
});
