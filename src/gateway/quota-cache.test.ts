import { describe, expect, it } from 'vitest';
import { isCachedUsageRequest, parseQuotaFromUsageText, UsageQuotaCache, USAGE_CACHE_TTL_MS } from './quota-cache.js';

describe('parseQuotaFromUsageText', () => {
  it('reads remaining%/used% windows from Claude/Codex getUsage lines', () => {
    const q = parseQuotaFromUsageText('subscription=pro\n  5h: ████ 40.0% / 60.0% — Resets in 3h', 1_700_000_000_000);
    expect(q).toMatchObject({ used: 60, limit: 100, label: '5h' });
  });

  it('prefers absolute used/limit from Grok credits lines', () => {
    const q = parseQuotaFromUsageText('credits: ██ 10.0% / 90.0% (90/100)\nbillingPeriodEnd=2026-10-01T00:00:00Z');
    expect(q?.used).toBe(90);
    expect(q?.limit).toBe(100);
    expect(q?.resetsAt).toBe('2026-10-01T00:00:00.000Z');
    expect(q?.label).toBe('credits');
  });

  it('reads Cursor total/auto/api usage-summary lines', () => {
    const q = parseQuotaFromUsageText(
      'plan=pro\ntotal: [██] used 94.0% - resets 2026-07-23 17:36 (2h 0m left)\nauto: [██] used 100.0% - resets 2026-07-23 17:36 (2h 0m left)',
    );
    expect(q).toMatchObject({ used: 94, limit: 100, label: 'total' });
    expect(q?.resetsAt).toBe(new Date('2026-07-23 17:36').toISOString());
  });

  it('prefers Grok weekly over monthly allowance lines', () => {
    const q = parseQuotaFromUsageText(
      '7d: [██] used 74.0% - resets 2026-07-14 10:46 (1h 0m left)\nmonthly: [██] used 20.0% ($29.31/$150.00) - resets 2026-08-01 00:00 (5d left)',
    );
    expect(q).toMatchObject({ used: 74, limit: 100, label: '7d' });
  });

  it('returns null when there is no quota window', () => {
    expect(parseQuotaFromUsageText('API key (no live quota data)')).toBeNull();
  });
});

describe('UsageQuotaCache', () => {
  it('reuses a fetch for 5 minutes then refreshes', async () => {
    let now = 1_000;
    let calls = 0;
    const cache = new UsageQuotaCache(USAGE_CACHE_TTL_MS, () => now);
    const fetchFn = async () => {
      calls += 1;
      return `5h: xx 50.0% / ${40 + calls}.0%`;
    };
    const a = { accountName: 'personal.codex', provider: 'codex' };
    const first = await cache.quotaFor(a, fetchFn);
    now += 60_000;
    const second = await cache.quotaFor(a, fetchFn);
    expect(calls).toBe(1);
    expect(first).toEqual(second);
    expect(cache.peek('personal.codex')?.[0]?.used).toBe(41);
    expect(cache.peek('personal.codex')?.[0]?.label).toBe('5h');
    now += USAGE_CACHE_TTL_MS;
    const third = await cache.quotaFor(a, fetchFn);
    expect(calls).toBe(2);
    expect(third[0]?.used).toBe(42);
  });

  it('force refresh bypasses ttl', async () => {
    let calls = 0;
    const cache = new UsageQuotaCache(USAGE_CACHE_TTL_MS, () => 1);
    const fetchFn = async () => {
      calls += 1;
      return '5h: xx 1.0% / 2.0%';
    };
    const a = { accountName: 'x', provider: 'grok' };
    await cache.quotaFor(a, fetchFn);
    await cache.quotaFor(a, fetchFn, true);
    expect(calls).toBe(2);
  });

  it('caches structured adapter quotas with the same ttl', async () => {
    let now = 1_000;
    let calls = 0;
    const cache = new UsageQuotaCache(USAGE_CACHE_TTL_MS, () => now);
    const quotas = [
      { label: '7d', used: 22, limit: 100, resetsAt: '2026-09-19T00:00:00Z', windowStart: '2026-09-12T00:00:00Z' },
      { label: '5h', used: 5, limit: 100, resetsAt: '2026-09-13T20:00:00Z', windowStart: '2026-09-13T15:00:00Z' },
    ];
    const fetchFn = async () => {
      calls += 1;
      return quotas;
    };
    const a = { accountName: 'personal.codex', provider: 'codex' };
    expect(await cache.quotaForStructured(a, fetchFn)).toEqual(quotas);
    now += 60_000;
    expect(await cache.quotaForStructured(a, fetchFn)).toEqual(quotas);
    expect(calls).toBe(1);
    expect(cache.peek('personal.codex')).toEqual(quotas);
  });
});

describe('isCachedUsageRequest', () => {
  it('is only the menubar cache read', () => {
    expect(isCachedUsageRequest('/api/usage?cached=1')).toBe(true);
    expect(isCachedUsageRequest('/api/usage?cached=1&x=2')).toBe(true);
    expect(isCachedUsageRequest('/api/usage')).toBe(false);
    expect(isCachedUsageRequest('/api/usage?refresh=1')).toBe(false);
    expect(isCachedUsageRequest('/api/usage?cached=0')).toBe(false);
    expect(isCachedUsageRequest('/api/usage?notcached=1')).toBe(false);
  });
});
