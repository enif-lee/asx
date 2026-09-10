import { describe, it, expect } from 'vitest';
import { projectPace, formatResetRemaining } from './pace.js';

describe('OpenUsage projectPace', () => {
  const now = 1_700_000_000_000;

  it('marks a half-full bar burning too fast as early-depletion and projects run-out before reset', () => {
    const windowStart = now - 60 * 60 * 1000; // 1h elapsed
    const resetsAt = windowStart + 10 * 60 * 60 * 1000; // 10h window
    const p = projectPace({ used: 50, limit: 100, windowStart, resetsAt, now });
    expect(p.verdict).toBe('early-depletion');
    expect(p.empty).toBe(false);
    expect(p.tooYoung).toBe(false);
    expect(p.remainingAtResetPct).toBeLessThan(0);
    expect(p.runOutAt).toBeDefined();
    expect(p.runOutAt!).toBeLessThan(resetsAt);
    expect(p.note).toMatch(/^Limit in /);
  });

  it('marks a slow-burn nearly empty bar as on-course with spare at reset', () => {
    const windowStart = now - 9 * 60 * 60 * 1000;
    const resetsAt = windowStart + 10 * 60 * 60 * 1000; // 90% elapsed, 10% used
    const p = projectPace({ used: 10, limit: 100, windowStart, resetsAt, now });
    expect(p.verdict).toBe('on-course');
    expect(p.remainingAtResetPct).toBeGreaterThanOrEqual(10);
    expect(p.note).toMatch(/% left at reset/);
  });

  it('uses level coloring when there is no reset window', () => {
    const ok = projectPace({ used: 50, limit: 100, now });
    expect(ok.hasReset).toBe(false);
    expect(ok.tooYoung).toBe(true);
    expect(ok.verdict).toBe('on-course');

    const caution = projectPace({ used: 85, limit: 100, now });
    expect(caution.verdict).toBe('last-10');

    const low = projectPace({ used: 95, limit: 100, now });
    expect(low.verdict).toBe('early-depletion');
    expect(low.remainingPct).toBe(5);
  });

  it('treats an actually empty window as early-depletion even with a gentle burn', () => {
    const windowStart = now - 9 * 60 * 60 * 1000;
    const resetsAt = windowStart + 10 * 60 * 60 * 1000;
    const p = projectPace({ used: 100, limit: 100, windowStart, resetsAt, now });
    expect(p.empty).toBe(true);
    expect(p.verdict).toBe('early-depletion');
    expect(p.note).toBe('Limit reached');
  });

  it('lands in last-10 when projected spare is inside the final 10% with a cushion', () => {
    const windowStart = now - 5 * 60 * 60 * 1000;
    const resetsAt = windowStart + 10 * 60 * 60 * 1000; // 50% elapsed
    const p = projectPace({ used: 48, limit: 100, windowStart, resetsAt, now });
    expect(p.verdict).toBe('last-10');
    expect(p.remainingAtResetPct).toBeGreaterThanOrEqual(1);
    expect(p.remainingAtResetPct).toBeLessThan(10);
    expect(p.note).toMatch(/% spare/);
  });

  it('formats reset remaining from resetsAt', () => {
    expect(formatResetRemaining(now + 3 * 60 * 60 * 1000 + 25 * 60 * 1000, now)).toBe('Resets in 3h 25m');
    expect(formatResetRemaining(now - 1000, now)).toBe('Resets now');
    expect(formatResetRemaining(undefined, now)).toBe('');
  });
});
