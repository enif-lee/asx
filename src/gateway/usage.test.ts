import { describe, expect, it } from 'vitest';
import { buildUsageRows } from './usage.js';
import type { AccountUsageStats } from './types.js';

describe('buildUsageRows', () => {
  it('does not treat request/token counters as a quota limit', () => {
    const rows = buildUsageRows(
      [{ accountName: 'work.codex', provider: 'codex' }],
      [{
        accountName: 'work.codex',
        provider: 'codex',
        requestCount: 12,
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        lastUsedAt: new Date().toISOString(),
      }],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].na).toBe(true);
    expect(rows[0].windows).toEqual([]);
    expect(rows[0].requestCount).toBe(12);
    expect(rows[0].totalTokens).toBe(150);
  });

  it('projects one view per quota window with pace and reset labels', () => {
    const now = 1_700_000_000_000;
    const windowStart = now - 60 * 60 * 1000;
    const resetsAt = new Date(windowStart + 10 * 60 * 60 * 1000).toISOString();
    const stats: AccountUsageStats[] = [{
      accountName: 'work.codex',
      provider: 'codex',
      requestCount: 3,
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      lastUsedAt: new Date(now).toISOString(),
      quotas: [
        { label: '5h', used: 50, limit: 100, resetsAt, windowStart: new Date(windowStart).toISOString() },
        { label: '7d', used: 10, limit: 100 },
      ],
    }];
    const rows = buildUsageRows(
      [{ accountName: 'work.codex', provider: 'codex' }],
      stats,
      now,
    );
    expect(rows[0].na).toBe(false);
    expect(rows[0].windows).toHaveLength(2);
    expect(rows[0].windows[0]).toMatchObject({ label: '5h', usedPct: 50, elapsedPct: 10 });
    expect(rows[0].windows[0].resetLabel).toBe('9h 0m left');
    expect(rows[0].windows[0].note).toContain('Limit');
    expect(rows[0].windows[1]).toMatchObject({ label: '7d', usedPct: 10, elapsedPct: null });
    expect(rows[0].windows[1].resetLabel).toBe('');
  });
});
