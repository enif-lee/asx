import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RequestLog } from './request-log.js';
import { GatewayStatsManager } from './stats.js';

function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-stats-'));
  return path.join(dir, 'stats.sqlite');
}

describe('RequestLog', () => {
  let dbPath = '';
  let log: RequestLog;
  beforeEach(() => {
    dbPath = tmpDb();
    log = new RequestLog(dbPath);
    expect(log.ready).toBe(true);
  });
  afterEach(() => log.close());

  it('records requests and aggregates totals', () => {
    log.recordRequest({ account: 'a', provider: 'claude', model: 'm1', source: 'codex', stream: true, input: 100, output: 20, cached: 60 });
    log.recordRequest({ account: 'a', provider: 'claude', model: 'm1', input: 50, output: 10 });
    log.recordRequest({ account: 'b', provider: 'grok', model: 'g1', input: 30, output: 5, reasoning: 3, status: 'ok' });
    expect(log.getTotals()).toEqual({ requests: 3, input: 180, output: 35, cached: 60, reasoning: 3 });
    expect(log.getByAccount()).toMatchObject([
      { key: 'a', requests: 2, input: 150, output: 30, cached: 60, reasoning: 0, errors: 0 },
      { key: 'b', requests: 1, input: 30, output: 5, cached: 0, reasoning: 3, errors: 0 },
    ]);
    expect(log.getByModel().map((g) => g.key).sort()).toEqual(['g1', 'm1']);
  });

  it('filters by time window and fields', () => {
    const now = Date.now();
    log.recordRequest({ account: 'a', provider: 'p', ts: now - 10 * 86400_000, input: 10, output: 1 });
    log.recordRequest({ account: 'a', provider: 'p', ts: now, input: 20, output: 2 });
    expect(log.getTotals(now - 86400_000)).toEqual({ requests: 1, input: 20, output: 2, cached: 0, reasoning: 0 });
    expect(log.getTotals(undefined, { provider: 'nope' })).toEqual({ requests: 0, input: 0, output: 0, cached: 0, reasoning: 0 });
  });

  it('returns recent rows newest-first and a daily series', () => {
    log.recordRequest({ account: 'a', provider: 'p', input: 7, output: 1, status: 'upstream_error', error: 'boom' });
    const recent = log.getRecent(10);
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ account: 'a', input: 7, output: 1, status: 'upstream_error', error: 'boom' });
    const daily = log.getDailySeries(7);
    expect(daily).toHaveLength(1);
    expect(daily[0]).toMatchObject({ requests: 1, input: 7, output: 1 });
    expect(daily[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('keeps counters and quota windows for the usage views', () => {
    log.recordRequest({ account: 'a', provider: 'claude', input: 100, output: 20 });
    log.setQuotas('a', 'claude', [{ label: '5h', used: 2, limit: 100 }]);
    const counters = log.getCounters();
    expect(counters).toHaveLength(1);
    expect(counters[0]).toMatchObject({
      accountName: 'a', provider: 'claude', requestCount: 1,
      promptTokens: 100, completionTokens: 20, totalTokens: 120,
    });
    expect(counters[0].quotas).toEqual([{ label: '5h', used: 2, limit: 100 }]);
    log.clearQuotas('a');
    expect(log.getCounters()[0].quotas).toBeUndefined();
  });

  it('records usage snapshots with per-label dedup + heartbeat', () => {
    const t0 = 1_700_000_000_000;
    const win = (used: number, resetsAt?: string) => [{ label: '7d', used, limit: 100, resetsAt }];

    log.recordUsageSnapshot('a', 'claude', win(40, '2026-09-20T00:00:00Z'), t0);
    // Identical re-poll inside the heartbeat window writes nothing.
    log.recordUsageSnapshot('a', 'claude', win(40, '2026-09-20T00:00:00Z'), t0 + 60_000);
    expect(log.getUsageHistory({ account: 'a' })).toHaveLength(1);

    // A real change records.
    log.recordUsageSnapshot('a', 'claude', win(41, '2026-09-20T00:00:00Z'), t0 + 120_000);
    // Unchanged but past the heartbeat still lands a point (flat-line charts).
    log.recordUsageSnapshot('a', 'claude', win(41, '2026-09-20T00:00:00Z'), t0 + 120_000 + 3_700_000);
    // A reset rollover (same used, new resetsAt) records too.
    log.recordUsageSnapshot('a', 'claude', win(41, '2026-09-27T00:00:00Z'), t0 + 4_000_000);
    const rows = log.getUsageHistory({ account: 'a' });
    expect(rows.map((r) => [r.used, r.resetsAt])).toEqual([
      [40, '2026-09-20T00:00:00.000Z'],
      [41, '2026-09-20T00:00:00.000Z'],
      [41, '2026-09-20T00:00:00.000Z'],
      [41, '2026-09-27T00:00:00.000Z'],
    ]);
    expect(rows[0].pct).toBe(40);
  });

  it('setQuotas writes history and getUsageHistory filters + caps', () => {
    const t0 = Date.now() - 10 * 86_400_000;
    log.recordUsageSnapshot('a', 'claude', [{ label: '5h', used: 10, limit: 100 }], t0);
    log.recordUsageSnapshot('a', 'claude', [{ label: '7d', used: 55, limit: 100 }], t0 + 1);
    log.recordUsageSnapshot('b', 'grok', [{ label: 'credits', used: 30, limit: 150 }], t0 + 2);
    // setQuotas routes through the same recorder.
    log.setQuotas('a', 'claude', [{ label: '7d', used: 56, limit: 100 }]);

    expect(log.getUsageHistory({ account: 'a' })).toHaveLength(3);
    expect(log.getUsageHistory({ account: 'a', label: '7d' })).toHaveLength(2);
    expect(log.getUsageHistory({ provider: 'grok' })).toHaveLength(1);
    const grok = log.getUsageHistory({ provider: 'grok' })[0];
    expect(grok.pct).toBeCloseTo(20);
    expect(log.getUsageHistory({ sinceMs: t0 + 2 })).toHaveLength(2);
    expect(log.getUsageHistory({ untilMs: t0 })).toHaveLength(1);
    // limit keeps the LATEST N rows, returned oldest-first.
    const capped = log.getUsageHistory({ limit: 2 });
    expect(capped).toHaveLength(2);
    expect(capped[1].id).toBeGreaterThan(capped[0].id);
  });

  it('survives close + reopen (restart durability)', () => {
    log.recordRequest({ account: 'a', provider: 'p', input: 11, output: 2 });
    log.setQuotas('a', 'p', [{ used: 1, limit: 100 }]);
    log.close();
    const reopened = new RequestLog(dbPath);
    try {
      expect(reopened.ready).toBe(true);
      expect(reopened.getTotals()).toMatchObject({ requests: 1, input: 11, output: 2 });
      expect(reopened.getQuotas('a')).toEqual([{ used: 1, limit: 100 }]);
    } finally {
      reopened.close();
    }
  });

  it('resets everything', () => {
    log.recordRequest({ account: 'a', provider: 'p', input: 1, output: 1 });
    log.reset();
    expect(log.getTotals().requests).toBe(0);
    expect(log.getCounters()).toEqual([]);
  });

  it('recovers from a corrupt (non-sqlite) db file by moving it aside', () => {
    log.close();
    // Zero-filled file — what a crashed/preallocated write leaves behind.
    fs.writeFileSync(dbPath, Buffer.alloc(4096));
    const recovered = new RequestLog(dbPath);
    try {
      expect(recovered.ready).toBe(true);
      recovered.recordRequest({ account: 'a', provider: 'p', input: 5, output: 1 });
      expect(recovered.getTotals().requests).toBe(1);
      const asides = fs.readdirSync(path.dirname(dbPath)).filter((f) => f.includes('.corrupt-'));
      expect(asides.length).toBeGreaterThanOrEqual(1);
    } finally {
      recovered.close();
      log = new RequestLog(tmpDb()); // fresh handle for afterEach
    }
  });

  it('never moves aside a file that still has the SQLite header', () => {
    log.close();
    // A torn read of a concurrent writer: real header, garbage after it.
    const torn = Buffer.alloc(4096, 0xff);
    Buffer.from('SQLite format 3\0', 'latin1').copy(torn);
    fs.writeFileSync(dbPath, torn);
    const opened = new RequestLog(dbPath);
    try {
      expect(opened.ready).toBe(false);
      expect(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.includes('.corrupt-'))).toEqual([]);
      expect(fs.readFileSync(dbPath).equals(torn)).toBe(true);
    } finally {
      opened.close();
      log = new RequestLog(tmpDb());
    }
  });

  it('migrates the legacy gateway-stats.json once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-legacy-'));
    const legacy = path.join(dir, 'gateway-stats.json');
    fs.writeFileSync(legacy, JSON.stringify([
      {
        accountName: 'old', provider: 'claude', requestCount: 3,
        promptTokens: 30, completionTokens: 6, totalTokens: 36,
        lastUsedAt: new Date('2026-09-01T00:00:00Z').toISOString(),
        quotas: [{ label: '5h', used: 2, limit: 100 }],
      },
    ]));
    process.env.ASX_STATS_LEGACY_JSON = legacy;
    try {
      const fresh = new RequestLog(tmpDb());
      try {
        expect(fresh.getCounters()).toMatchObject([
          { accountName: 'old', requestCount: 3, promptTokens: 30, completionTokens: 6, totalTokens: 36 },
        ]);
        expect(fresh.getQuotas('old')).toEqual([{ label: '5h', used: 2, limit: 100 }]);
        expect(fs.existsSync(`${legacy}.migrated`)).toBe(true);
      } finally {
        fresh.close();
      }
    } finally {
      delete process.env.ASX_STATS_LEGACY_JSON;
    }
  });
});

describe('GatewayStatsManager facade', () => {
  let log: RequestLog;
  let mgr: GatewayStatsManager;
  beforeEach(() => {
    log = new RequestLog(tmpDb());
    mgr = new GatewayStatsManager(log.dbPath);
  });
  afterEach(() => log.close());

  it('keeps the legacy recordUsage/getAll API working', () => {
    mgr.recordUsage('a', 'claude', 10, 4);
    mgr.recordUsage('a', 'claude');
    const all = mgr.getAll();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ accountName: 'a', requestCount: 2, promptTokens: 10, completionTokens: 4, totalTokens: 14 });
    expect(mgr.getForAccount('a')?.requestCount).toBe(2);
  });

  it('exposes summary + recent for the stats page', () => {
    mgr.recordRequest({ account: 'a', provider: 'claude', model: 'm', input: 10, output: 2, cached: 5 });
    const summary = mgr.getSummary(7);
    expect(summary.totals).toMatchObject({ requests: 1, input: 10, output: 2, cached: 5 });
    expect(summary.byAccount[0].key).toBe('a');
    expect(summary.daily).toHaveLength(1);
    expect(mgr.getRecent(5)).toHaveLength(1);
  });
});
