import { describe, it, expect } from 'vitest';
import { backoffMs, parseRetryAfter, QuotaFetchError, UsageQuotaCache } from './quota-cache.js';

const acct = { accountName: 'ed.claude', provider: 'claude' };
const q = (used: number) => [{ label: '5h', used, limit: 100 }];

describe('usage refresh after wake', () => {
  it('shares one provider call among concurrent refreshes', async () => {
    const cache = new UsageQuotaCache();
    let calls = 0;
    const fetchFn = async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return q(1); };
    const out = await Promise.all([cache.quotaForStructured(acct, fetchFn), cache.quotaForStructured(acct, fetchFn), cache.quotaForStructured(acct, fetchFn, true)]);
    expect(calls).toBe(1);
    expect(out.every((o) => o[0].used === 1)).toBe(true);
  });

  it('keeps the last quotas on a 429 and waits out Retry-After, even for a forced refresh', async () => {
    let now = 1_000_000;
    const cache = new UsageQuotaCache(5 * 60_000, () => now);
    await cache.quotaForStructured(acct, async () => q(40));
    now += 6 * 60_000;
    let calls = 0;
    const limited = async () => { calls++; throw new QuotaFetchError('429', 429, 120_000); };
    expect(await cache.quotaForStructured(acct, limited)).toEqual(q(40));
    expect(cache.state('ed.claude')).toMatchObject({ stale: true, backoffUntil: now + 120_000 });
    expect(cache.backingOff('ed.claude')).toBe(true);
    expect(await cache.quotaForStructured(acct, limited, true)).toEqual(q(40));
    expect(calls).toBe(1);
    now += 121_000;
    expect(await cache.quotaForStructured(acct, async () => q(45))).toEqual(q(45));
    expect(cache.state('ed.claude')).toEqual({ stale: false, backoffUntil: undefined, lastError: undefined });
  });

  it('still clears on an empty result (no credential), and backs off exponentially without Retry-After', async () => {
    const cache = new UsageQuotaCache();
    await cache.quotaForStructured(acct, async () => q(1));
    expect(await cache.quotaForStructured(acct, async () => [], true)).toEqual([]);
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(3)).toBe(240_000);
    expect(backoffMs(20)).toBe(30 * 60_000);
    expect(backoffMs(1, 5_000)).toBe(30_000);
    expect(parseRetryAfter('90')).toBe(90_000);
    expect(parseRetryAfter(new Date(Date.now() + 60_000).toUTCString())).toBeGreaterThan(50_000);
    expect(parseRetryAfter(undefined)).toBeUndefined();
  });

  it('counts a backoff in the refresh countdown, keeps it through invalidate, and drops a past retryAt', async () => {
    let now = 5_000_000;
    const cache = new UsageQuotaCache(5 * 60_000, () => now);
    await cache.quotaForStructured(acct, async () => q(10));
    now += 6 * 60_000;
    await cache.quotaForStructured(acct, async () => { throw new QuotaFetchError('429', 429, 90_000); });
    expect(cache.nextRefreshIn()).toBe(90_000);
    cache.invalidate('ed.claude');
    expect(cache.backingOff('ed.claude')).toBe(true);
    let calls = 0;
    expect(await cache.quotaForStructured(acct, async () => { calls++; return q(11); }, true)).toEqual(q(10));
    expect(calls).toBe(0);
    now += 91_000;
    expect(cache.state('ed.claude').backoffUntil).toBeUndefined();
    expect(cache.state('ed.claude').stale).toBe(true);
    expect(await cache.quotaForStructured(acct, async () => q(12))).toEqual(q(12));
  });
});
