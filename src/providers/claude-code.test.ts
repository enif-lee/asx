import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  execFileCalls: 0,
  vaultUser: 'personal.claude' as string | null,
}));

vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => ''),
  execFileSync: vi.fn((_cmd: string, _args: string[], opts: any) => {
    state.execFileCalls += 1;
    const input = String(opts?.input || '');
    if (input.includes('/api/oauth/profile')) {
      return 'HTTP/2 200\r\n\r\n' + JSON.stringify({ account: { has_claude_max: true }, organization: { organization_type: 'pro' } }) + '\nASX_HTTP_STATUS:200';
    }
    return 'HTTP/2 200\r\n\r\n' + JSON.stringify({ five_hour: { utilization: 25 } }) + '\nASX_HTTP_STATUS:200';
  }),
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn(),
  setActive: vi.fn(),
  getAccountByName: vi.fn((_name: string) => (
    state.vaultUser
      ? { provider: 'claude', name: _name, profileType: 'vault', vaultUser: state.vaultUser }
      : null
  )),
}));

const vaultCreds = vi.hoisted(() => ({ read: null as string | null, written: [] as Array<{ user: string; content: string }> }));

vi.mock('../docker/credentials.js', () => ({
  readVaultCredential: vi.fn(async () => vaultCreds.read),
  writeVaultCredential: vi.fn(async (user: string, _provider: string, content: string) => {
    vaultCreds.written.push({ user, content });
  }),
}));

import {
  claudeCodeAdapter,
  getClaudeCodeOAuthToken,
  isClaudeCodeLongLivedToken,
  makeLongLivedTokenCredential,
  normalizeClaudeCodeOAuthToken,
  parseClaudeOauthUsage,
  resetOAuthUsageState,
} from './claude-code.js';
import { QuotaFetchError } from '../gateway/quota-cache.js';

describe('claude long-lived token credentials', () => {
  afterEach(() => {
    state.execFileCalls = 0;
    state.vaultUser = 'personal.claude';
    vaultCreds.read = null;
    vaultCreds.written.length = 0;
    vi.unstubAllGlobals();
    resetOAuthUsageState();
  });

  it('parses long-lived token credentials', () => {
    const raw = JSON.stringify({ type: 'claude-code-oauth-token', token: 'tok' });
    expect(isClaudeCodeLongLivedToken(raw)).toBe(true);
    expect(getClaudeCodeOAuthToken(raw)).toBe('tok');
    expect(getClaudeCodeOAuthToken(JSON.stringify({ claudeAiOauth: { accessToken: 'oauth' } }))).toBe('oauth');
  });

  it('builds a long-lived credential blob for vault login', () => {
    expect(JSON.parse(makeLongLivedTokenCredential(' long-token '))).toEqual({
      type: 'claude-code-oauth-token',
      token: 'long-token',
    });
  });

  it('normalizes setup-token export snippets', () => {
    expect(normalizeClaudeCodeOAuthToken('export CLAUDE_CODE_OAUTH_TOKEN="tok"')).toBe('tok');
    expect(getClaudeCodeOAuthToken(JSON.stringify({ type: 'claude-code-oauth-token', token: 'CLAUDE_CODE_OAUTH_TOKEN=tok' }))).toBe('tok');
  });

  it('exposes no host snapshot APIs', () => {
    expect(claudeCodeAdapter.loadCurrent).toBeUndefined();
    expect(claudeCodeAdapter.loadLongLivedToken).toBeUndefined();
    expect(claudeCodeAdapter.getCurrentCredential).toBeUndefined();
    expect(claudeCodeAdapter.clearCurrent).toBeUndefined();
  });

  it('falls back to curl for usage when fetch fails', async () => {
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }));

    const usage = await claudeCodeAdapter.getUsage!('acct.claude');

    expect(usage).toContain('5h:');
    expect(usage).toContain('used 25.0%');
    expect(state.execFileCalls).toBe(1);
  });

  it('shows retry-after when Claude usage is rate limited', async () => {
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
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
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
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

  it('shares one usage call between the text view and quotas, and remembers a 429', async () => {
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
    }));
    const [text, quotas] = await Promise.allSettled([
      claudeCodeAdapter.getUsage!('acct.claude'),
      claudeCodeAdapter.getQuotas!('acct.claude'),
    ]);
    expect(calls).toBe(1);
    expect(text.status === 'fulfilled' && text.value).toContain('rate limited (HTTP 429)');
    expect(quotas.status).toBe('rejected');
    const err = (quotas as PromiseRejectedResult).reason;
    expect(err).toBeInstanceOf(QuotaFetchError);
    expect(err.retryAfterMs).toBe(120_000);
    // Still limited: no second call until Retry-After passes.
    await expect(claudeCodeAdapter.getQuotas!('acct.claude')).rejects.toBeInstanceOf(QuotaFetchError);
    expect(calls).toBe(1);
  });

  it('returns empty quotas when usage is unauthorized', async () => {
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));

    await expect(claudeCodeAdapter.getQuotas!('acct.claude')).resolves.toEqual([]);
  });

  it('sends the Claude Code User-Agent so usage avoids the generic 429 bucket', async () => {
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
    const seen: Array<Record<string, string>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: any) => {
      seen.push({ ...(init?.headers as Record<string, string>) });
      return new Response(JSON.stringify({ five_hour: { utilization: 1 } }), { status: 200 });
    }));

    await claudeCodeAdapter.getUsage!('acct.claude');

    const usageHeaders = seen.find((h) => Object.keys(h).some((k) => k.toLowerCase() === 'user-agent'));
    expect(usageHeaders).toBeDefined();
    const ua = Object.entries(usageHeaders!).find(([k]) => k.toLowerCase() === 'user-agent')![1];
    expect(ua).toMatch(/^claude-code\//);
  });

  it('parses Sonnet, scoped-model, and extra-usage windows', async () => {
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      five_hour: { utilization: 25, resets_at: '2026-09-13T20:00:00.000Z' },
      seven_day: { utilization: 10, resets_at: '2026-09-20T00:00:00.000Z' },
      seven_day_sonnet: null,
      limits: [
        {
          kind: 'weekly_scoped', group: 'weekly', percent: 7,
          resets_at: '2026-09-21T00:00:00.000Z',
          scope: { model: { display_name: 'Fable', id: null }, surface: null },
        },
      ],
      extra_usage: { is_enabled: true, used_credits: 500, monthly_limit: 1000 },
    }), { status: 200 })));

    const usage = await claudeCodeAdapter.getUsage!('acct.claude');
    expect(usage).toContain('5h:');
    expect(usage).toContain('7d:');
    expect(usage).toContain('Fable:');
    expect(usage).toContain('Extra: used $5.00/$10.00');
    expect(usage).not.toContain('Sonnet:');

    const qs = await claudeCodeAdapter.getQuotas!('acct.claude');
    expect(qs.map((q) => q.label)).toEqual(['5h', '7d', 'Fable', 'Extra']);
    expect(qs.find((q) => q.label === 'Extra')).toMatchObject({ used: 5, limit: 10 });
    expect(qs.find((q) => q.label === 'Fable')).toMatchObject({ used: 7, limit: 100 });
  });

  it('explains setup-token 403 as a scope problem, not expiry', async () => {
    vaultCreds.read = JSON.stringify({ type: 'claude-code-oauth-token', token: 'long-token' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));

    const usage = await claudeCodeAdapter.getUsage!('acct.claude');
    expect(usage).toMatch(/no profile scope|setup-token/i);
  });
});

describe('vault-account credential resolution', () => {
  const vaultOauth = JSON.stringify({
    claudeAiOauth: { accessToken: 'vault-token', refreshToken: 'vault-refresh', expiresAt: Date.now() + 3600_000 },
  });

  afterEach(() => {
    state.vaultUser = 'personal.claude';
    vaultCreds.read = null;
    vaultCreds.written.length = 0;
    vi.unstubAllGlobals();
    resetOAuthUsageState();
  });

  it('reads usage from the container credential', async () => {
    vaultCreds.read = vaultOauth;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization || '';
      expect(auth).toBe('Bearer vault-token');
      return new Response(JSON.stringify({ five_hour: { utilization: 33 } }), { status: 200 });
    }));

    const usage = await claudeCodeAdapter.getUsage!('acct.claude');
    expect(usage).toContain('used 33.0%');
  });

  it('reports no stored credential when the container has none (no host fallback)', async () => {
    vaultCreds.read = null;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ five_hour: { utilization: 11 } }), { status: 200 })));

    const usage = await claudeCodeAdapter.getUsage!('acct.claude');
    expect(usage).toBe('No stored credential for this account.');
    await expect(claudeCodeAdapter.getQuotas!('acct.claude')).resolves.toEqual([]);
  });

  it('reports no stored credential for accounts without a vault user', async () => {
    state.vaultUser = null;
    vaultCreds.read = vaultOauth;

    await expect(claudeCodeAdapter.getUsage!('acct.claude')).resolves.toBe('No stored credential for this account.');
    await expect(claudeCodeAdapter.refresh!('acct.claude')).resolves.toMatchObject({ ok: false });
  });

  it('writes refreshed credentials back to the container only', async () => {
    vaultCreds.read = vaultOauth;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      access_token: 'fresh-token',
      refresh_token: 'fresh-refresh',
      expires_in: 3600,
    }), { status: 200 })));

    const res = await claudeCodeAdapter.refresh!('acct.claude');
    expect(res.ok).toBe(true);
    expect(res.message).toContain('[vault synced]');
    expect(vaultCreds.written).toHaveLength(1);
    expect(vaultCreds.written[0].user).toBe('personal.claude');
    expect(JSON.parse(vaultCreds.written[0].content).claudeAiOauth.accessToken).toBe('fresh-token');
  });

  it('refreshes against platform.claude.com and retains account_uuid/organization (L6)', async () => {
    vaultCreds.read = vaultOauth;
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      urls.push(String(input));
      return new Response(JSON.stringify({
        access_token: 'fresh-token',
        refresh_token: 'fresh-refresh',
        expires_in: 3600,
        account: { uuid: 'acct-uuid-42', email_address: 'x@y.z' },
        organization: { uuid: 'org-uuid-7' },
      }), { status: 200 });
    }));

    const res = await claudeCodeAdapter.refresh!('acct.claude');
    expect(res.ok).toBe(true);
    expect(urls).toEqual(['https://platform.claude.com/v1/oauth/token']);
    const o = JSON.parse(vaultCreds.written[0].content).claudeAiOauth;
    expect(o.accountUuid).toBe('acct-uuid-42');
    expect(o.organizationUuid).toBe('org-uuid-7');
    expect(o.organization).toEqual({ uuid: 'org-uuid-7' });
  });
});

describe('parseClaudeOauthUsage', () => {
  it('coerces string utilization and epoch resets', () => {
    const out = parseClaudeOauthUsage({
      five_hour: { utilization: '88.8', resets_at: 1789286400 },
      seven_day: { utilization: 10, resets_at: '2026-09-20T00:00:00.000Z' },
    });
    expect(out[0]).toMatchObject({ label: '5h', used: 88.8, limit: 100 });
    expect(out[0].resetsAt).toBe(new Date(1789286400 * 1000).toISOString());
    expect(out[1]).toMatchObject({ label: '7d', used: 10 });
  });

  it('ignores empty payloads', () => {
    expect(parseClaudeOauthUsage(null)).toEqual([]);
    expect(parseClaudeOauthUsage({})).toEqual([]);
    expect(parseClaudeOauthUsage({ five_hour: { utilization: 'n/a' } })).toEqual([]);
    expect(parseClaudeOauthUsage({ extra_usage: { is_enabled: false, used_credits: 500 } })).toEqual([]);
  });
});
