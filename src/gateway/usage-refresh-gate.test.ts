import { describe, it, expect, beforeEach } from 'vitest';
import { resetUsageRefreshGate, runUsageRefresh, usageRefreshDueForTest } from './server.js';
import { USAGE_CACHE_TTL_MS } from './quota-cache.js';

// The server-side refresh gate for /api/usage: one provider refresh per TTL
// window no matter how many clients (dashboard, menubar, local and remote
// CLIs) poll, and a refresh already in flight is shared, not restarted.
describe('usage refresh gate (/api/usage)', () => {
  beforeEach(() => resetUsageRefreshGate());

  it('shares one in-flight refresh among concurrent polls', async () => {
    let refreshes = 0;
    const one = () => new Promise<void>((r) => setTimeout(r, 30));
    const results = await Promise.all([
      runUsageRefresh(async () => { refreshes++; await one(); }),
      runUsageRefresh(async () => { refreshes++; await one(); }),
      runUsageRefresh(async () => { refreshes++; await one(); }),
    ]);
    expect(results).toHaveLength(3);
    expect(refreshes).toBe(1);
  });

  it('is not due again inside the TTL, and due again after it', async () => {
    await runUsageRefresh(async () => {});
    expect(usageRefreshDueForTest(false)).toBe(false);
    expect(usageRefreshDueForTest(true)).toBe(true); // forced polls still pass the gate
    // Simulate TTL expiry.
    const later = Date.now() + USAGE_CACHE_TTL_MS + 1;
    expect(usageRefreshDueForTest(false, later)).toBe(true);
  });

  it('allows a new refresh after the in-flight one settles', async () => {
    let refreshes = 0;
    await runUsageRefresh(async () => { refreshes++; });
    await runUsageRefresh(async () => { refreshes++; });
    expect(refreshes).toBe(2);
  });

  it('keeps the gate open when a refresh fails, so a non-forced poll retries', async () => {
    let refreshes = 0;
    await runUsageRefresh(async () => { refreshes++; throw new Error('upstream down'); }).catch(() => {});
    expect(usageRefreshDueForTest(false)).toBe(true);
    await runUsageRefresh(async () => { refreshes++; });
    expect(refreshes).toBe(2);
    expect(usageRefreshDueForTest(false)).toBe(false);
  });
});
