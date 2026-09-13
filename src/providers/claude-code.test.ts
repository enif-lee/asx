import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  saved: null as null | { provider: string; name: string; value: string },
  account: null as any,
  active: null as null | { provider: string; name: string },
  execCalls: 0,
  execFileCalls: 0,
}));

vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => {
    state.execCalls += 1;
    return '';
  }),
  execFileSync: vi.fn((_cmd: string, _args: string[], opts: any) => {
    state.execFileCalls += 1;
    const input = String(opts?.input || '');
    if (input.includes('/api/oauth/profile')) {
      return 'HTTP/2 200\r\n\r\n' + JSON.stringify({ account: { has_claude_max: true }, organization: { organization_type: 'pro' } }) + '\nASX_HTTP_STATUS:200';
    }
    return 'HTTP/2 200\r\n\r\n' + JSON.stringify({ five_hour: { utilization: 25 } }) + '\nASX_HTTP_STATUS:200';
  }),
}));

vi.mock('../storage/secure-store.js', () => ({
  setSecret: vi.fn(async (provider: string, name: string, value: string) => {
    state.saved = { provider, name, value };
  }),
  getSecret: vi.fn(async () => state.saved?.value ?? null),
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((account: any) => {
    state.account = account;
  }),
  setActive: vi.fn((provider: string, name: string) => {
    state.active = { provider, name };
  }),
}));

import {
  claudeCodeAdapter,
  getClaudeCodeOAuthToken,
  isClaudeCodeLongLivedToken,
  normalizeClaudeCodeOAuthToken,
} from './claude-code.js';

describe('claude long-lived token credentials', () => {
  afterEach(() => {
    state.saved = null;
    state.account = null;
    state.active = null;
    state.execCalls = 0;
    state.execFileCalls = 0;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    vi.unstubAllGlobals();
  });

  it('parses long-lived token credentials', () => {
    const raw = JSON.stringify({ type: 'claude-code-oauth-token', token: 'tok' });
    expect(isClaudeCodeLongLivedToken(raw)).toBe(true);
    expect(getClaudeCodeOAuthToken(raw)).toBe('tok');
    expect(getClaudeCodeOAuthToken(JSON.stringify({ claudeAiOauth: { accessToken: 'oauth' } }))).toBe('oauth');
  });

  it('normalizes setup-token export snippets', () => {
    expect(normalizeClaudeCodeOAuthToken('export CLAUDE_CODE_OAUTH_TOKEN="tok"')).toBe('tok');
    expect(getClaudeCodeOAuthToken(JSON.stringify({ type: 'claude-code-oauth-token', token: 'CLAUDE_CODE_OAUTH_TOKEN=tok' }))).toBe('tok');
  });

  it('stores a long-lived token without native keychain credentials', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ email: 'claude@example.com' }), { status: 200 })));

    await claudeCodeAdapter.loadLongLivedToken!('acct.claude', ' long-token ');

    expect(state.saved).toEqual({
      provider: 'claude',
      name: 'acct.claude',
      value: JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' }),
    });
    expect(state.account?.email).toBe('claude@example.com');
  });

  it('loads CLAUDE_CODE_OAUTH_TOKEN as a long-lived token account', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'env-token';

    await claudeCodeAdapter.loadCurrent('env.claude');

    expect(state.saved).toEqual({
      provider: 'claude',
      name: 'env.claude',
      value: JSON.stringify({ type: 'claude-code-oauth-token', token: 'env-token' }),
    });
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });

  it('switches long-lived token accounts without writing native credentials', async () => {
    state.saved = {
      provider: 'claude',
      name: 'acct.claude',
      value: JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' }),
    };

    await claudeCodeAdapter.switchTo('acct.claude');

    expect(state.active).toEqual({ provider: 'claude', name: 'acct.claude' });
    expect(state.execCalls).toBe(0);
  });

  it('falls back to curl for usage when fetch fails', async () => {
    state.saved = {
      provider: 'claude',
      name: 'acct.claude',
      value: JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' }),
    };
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }));

    const usage = await claudeCodeAdapter.getUsage!('acct.claude');

    expect(usage).toContain('5h:');
    expect(usage).toContain('used 25.0%');
    expect(state.execFileCalls).toBe(2);
  });

  it('shows retry-after when Claude usage is rate limited', async () => {
    state.saved = {
      provider: 'claude',
      name: 'acct.claude',
      value: JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' }),
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.includes('/api/oauth/profile')) {
        return new Response(JSON.stringify({ account: { has_claude_max: true }, organization: { organization_type: 'pro' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { type: 'rate_limit_error' } }), {
        status: 429,
        headers: { 'retry-after': '83' },
      });
    }));

    const usage = await claudeCodeAdapter.getUsage!('acct.claude');

    expect(usage).toContain('rate limited (HTTP 429), retry after 83s');
  });

  it('exposes structured quotas with 5h/7d-derived window starts', async () => {
    state.saved = {
      provider: 'claude',
      name: 'acct.claude',
      value: JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' }),
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      five_hour: { utilization: 25, resets_at: '2026-09-13T20:00:00.000Z' },
      seven_day: { utilization: 10, resets_at: '2026-09-20T00:00:00.000Z' },
    }), { status: 200 })));

    const qs = await claudeCodeAdapter.getQuotas!('acct.claude');

    expect(qs).toEqual([
      {
        label: '5h',
        used: 25,
        limit: 100,
        resetsAt: '2026-09-13T20:00:00.000Z',
        windowStart: new Date(Date.parse('2026-09-13T20:00:00.000Z') - 5 * 3600 * 1000).toISOString(),
      },
      {
        label: '7d',
        used: 10,
        limit: 100,
        resetsAt: '2026-09-20T00:00:00.000Z',
        windowStart: new Date(Date.parse('2026-09-20T00:00:00.000Z') - 7 * 86400 * 1000).toISOString(),
      },
    ]);
  });

  it('returns empty quotas when usage is unauthorized', async () => {
    state.saved = {
      provider: 'claude',
      name: 'acct.claude',
      value: JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' }),
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));

    await expect(claudeCodeAdapter.getQuotas!('acct.claude')).resolves.toEqual([]);
  });
});
