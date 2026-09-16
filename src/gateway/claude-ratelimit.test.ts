// L2 coverage: unified anthropic-ratelimit-* header parsing, per-account
// cooldown bookkeeping, and resolveTarget failover to a non-cooled claude
// account.
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  claudeAccountCooledUntil,
  claudeHeadersReject,
  claudeRateLimitResetMs,
  clearClaudeCooldowns,
  noteClaudeRateLimit,
} from './claude-ratelimit.js';

afterEach(() => {
  clearClaudeCooldowns();
  vi.useRealTimers();
});

const headers = (entries: Record<string, string>) => new Headers(entries);

describe('claudeRateLimitResetMs', () => {
  const now = Date.parse('2026-09-16T12:00:00Z');

  it('picks the latest reset across rejected windows', () => {
    const r5 = Math.floor(now / 1000) + 3600;   // +1h
    const r7 = Math.floor(now / 1000) + 86400;  // +1d
    const ms = claudeRateLimitResetMs(headers({
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-reset': String(r5),
      'anthropic-ratelimit-unified-7d-status': 'rejected',
      'anthropic-ratelimit-unified-7d-reset': String(r7),
    }), now);
    expect(ms).toBe(r7 * 1000);
  });

  it('honors Retry-After seconds and HTTP dates', () => {
    expect(claudeRateLimitResetMs(headers({
      'retry-after': '120',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
    }), now)).toBe(now + 120_000);
    const when = new Date(now + 300_000).toUTCString();
    expect(claudeRateLimitResetMs(headers({
      'retry-after': when,
      'anthropic-ratelimit-unified-5h-status': 'rejected',
    }), now)).toBe(now + 300_000);
  });

  it('uses the blanket unified-reset on a bare rejection', () => {
    const reset = new Date(now + 60_000).toISOString();
    expect(claudeRateLimitResetMs(headers({
      'anthropic-ratelimit-unified-reset': reset,
    }), now)).toBe(Date.parse(reset));
  });

  it('ignores resets for windows that were not rejected', () => {
    const r5 = Math.floor(now / 1000) + 3600;
    // 5h allowed → its reset must not cool the account.
    const ms = claudeRateLimitResetMs(headers({
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-5h-reset': String(r5),
      'anthropic-ratelimit-unified-7d-status': 'allowed',
    }), now);
    expect(ms).toBeUndefined();
  });

  it('treats a Fable-only 7d_oi rejection as model-scoped (no account cooldown)', () => {
    const roi = Math.floor(now / 1000) + 86400;
    const h = headers({
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
      'anthropic-ratelimit-unified-7d_oi-reset': String(roi),
    });
    expect(claudeHeadersReject(h)).toBe(false);
    expect(claudeRateLimitResetMs(h, now)).toBeUndefined();
  });

  it('detects account-wide rejections', () => {
    expect(claudeHeadersReject(headers({ 'anthropic-ratelimit-unified-5h-status': 'rejected' }))).toBe(true);
    expect(claudeHeadersReject(headers({ 'anthropic-ratelimit-unified-status': 'rejected' }))).toBe(true);
    expect(claudeHeadersReject(headers({ 'anthropic-ratelimit-unified-5h-status': 'allowed_warning' }))).toBe(false);
    expect(claudeHeadersReject(headers({}))).toBe(false);
  });
});

describe('noteClaudeRateLimit / claudeAccountCooledUntil', () => {
  const now = Date.now();

  it('cools until the latest reset + fuzz on a 429', () => {
    const reset = Math.floor(now / 1000) + 600;
    const until = noteClaudeRateLimit('a.claude', 429, headers({
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-reset': String(reset),
    }));
    expect(until).toBeGreaterThanOrEqual(reset * 1000);
    expect(until).toBeLessThan(reset * 1000 + 60_000);
    expect(claudeAccountCooledUntil('a.claude')).toBe(until);
    expect(claudeAccountCooledUntil('b.claude')).toBe(0);
  });

  it('applies a short default cooldown for a bare 429', () => {
    const until = noteClaudeRateLimit('a.claude', 429, headers({}));
    expect(until).toBeGreaterThanOrEqual(now + 60_000);
    expect(claudeAccountCooledUntil('a.claude')).toBe(until);
  });

  it('cools on rejected headers even without a 429 status', () => {
    const until = noteClaudeRateLimit('a.claude', 200, headers({
      'anthropic-ratelimit-unified-7d-status': 'rejected',
      'anthropic-ratelimit-unified-7d-reset': new Date(now + 3600_000).toISOString(),
    }));
    expect(until).toBeGreaterThan(now);
  });

  it('ignores healthy responses and expires old cooldowns', () => {
    expect(noteClaudeRateLimit('a.claude', 200, headers({ 'anthropic-ratelimit-unified-5h-status': 'allowed' }))).toBe(0);
    expect(claudeAccountCooledUntil('a.claude')).toBe(0);
    noteClaudeRateLimit('a.claude', 429, headers({}), now - 120_000);
    // The default cooldown from two minutes ago has elapsed.
    expect(claudeAccountCooledUntil('a.claude')).toBe(0);
  });
});

describe('fetchUpstreamWithRetry onAuthRefresh (L1)', () => {
  it('rebuilds once on a 401 and retries with the fresh credential', async () => {
    const { fetchUpstreamWithRetry } = await import('../proxy/server.js');
    const authHeaders: string[] = [];
    const fetchImpl = vi.fn(async (_url: any, init?: any) => {
      authHeaders.push(String((init?.headers as any)?.authorization || ''));
      return authHeaders.length === 1
        ? new Response('{"error":{"type":"authentication_error"}}', { status: 401 })
        : new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const onAuthRefresh = vi.fn(async () => ({
      url: 'https://api.anthropic.com/v1/messages?beta=true',
      headers: { authorization: 'Bearer fresh' },
      body: '{}',
    }));
    const { res, errText } = await fetchUpstreamWithRetry(
      { url: 'https://api.anthropic.com/v1/messages?beta=true', headers: { authorization: 'Bearer stale' }, body: '{}' },
      undefined,
      { fetchImpl: fetchImpl as any, sleep: async () => {}, onAuthRefresh },
    );
    expect(res.status).toBe(200);
    expect(errText).toBeUndefined();
    expect(authHeaders).toEqual(['Bearer stale', 'Bearer fresh']);
    expect(onAuthRefresh).toHaveBeenCalledTimes(1);
  });

  it('surfaces the 401 when refresh yields nothing, and refreshes at most once', async () => {
    const { fetchUpstreamWithRetry } = await import('../proxy/server.js');
    const fetchImpl = vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 }));
    const onAuthRefresh = vi.fn(async () => null);
    const first = await fetchUpstreamWithRetry(
      { url: 'https://x', headers: {}, body: '{}' }, undefined,
      { fetchImpl: fetchImpl as any, sleep: async () => {}, onAuthRefresh },
    );
    expect(first.res.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Refresh returns a rebuilt request that also 401s → retried exactly once.
    fetchImpl.mockClear();
    const second = await fetchUpstreamWithRetry(
      { url: 'https://x', headers: {}, body: '{}' }, undefined,
      {
        fetchImpl: fetchImpl as any,
        sleep: async () => {},
        onAuthRefresh: async () => ({ url: 'https://x', headers: { authorization: 'Bearer new' }, body: '{}' }),
      },
    );
    expect(second.res.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('resolveTarget cooldown failover', () => {
  it('routes to another claude account when the routed one is cooled', async () => {
    vi.doMock('../storage/account-store.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../storage/account-store.js')>();
      return {
        ...actual,
        listAccounts: () => [
          { provider: 'claude', name: 'a.claude', addedAt: 'x' },
          { provider: 'claude', name: 'b.claude', addedAt: 'x' },
          { provider: 'codex', name: 'c.codex', addedAt: 'x' },
        ],
        getActive: (p: string) => (p === 'claude' ? 'a.claude' : undefined),
      };
    });
    const { resolveTarget } = await import('./server.js');
    const getCredential = async (accountName: string) => ({
      token: `tok-${accountName}`,
      provider: accountName.endsWith('codex') ? 'codex' : 'claude',
    });

    const first = await resolveTarget({ getCredential }, 'a.claude--test-model-xyz');
    expect(first.targetAccount).toBe('a.claude');
    expect(first.cred?.token).toBe('tok-a.claude');

    noteClaudeRateLimit('a.claude', 429, new Headers({ 'retry-after': '300' }));
    const second = await resolveTarget({ getCredential }, 'a.claude--test-model-xyz');
    expect(second.targetAccount).toBe('b.claude');
    expect(second.cred?.token).toBe('tok-b.claude');

    // All claude accounts cooled → fall back to the originally routed account.
    noteClaudeRateLimit('b.claude', 429, new Headers({ 'retry-after': '300' }));
    const third = await resolveTarget({ getCredential }, 'a.claude--test-model-xyz');
    expect(third.targetAccount).toBe('a.claude');
    expect(third.cred?.token).toBe('tok-a.claude');
  });
});
