import { describe, it, expect } from 'vitest';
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
    expect(rows[0].quota).toBeNull();
    expect(rows[0].pace).toBeNull();
    expect(rows[0].barPct).toBe(0);
    expect(rows[0].requestCount).toBe(12);
  });

  it('projects pace from an explicit quota window', () => {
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
      quota: { used: 50, limit: 100, resetsAt, windowStart: new Date(windowStart).toISOString() },
    }];
    const rows = buildUsageRows(
      [{ accountName: 'work.codex', provider: 'codex' }],
      stats,
      now,
    );
    expect(rows[0].na).toBe(false);
    expect(rows[0].quota?.limit).toBe(100);
    expect(rows[0].pace?.verdict).toBe('early-depletion');
    expect(rows[0].barPct).toBe(50);
    expect(rows[0].resetLabel).toMatch(/^Resets in /);
  });
});
