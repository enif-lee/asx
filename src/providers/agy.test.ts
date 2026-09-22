import { describe, it, expect, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
  accounts: {} as Record<string, any>,
  active: {} as Record<string, string>,
  vaultUser: null as string | null,
  vaultRead: null as string | null,
  buckets: null as any[] | null,
  summary: null as any,
  project: 'default-cli-project',
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((account: any) => {
    state.accounts[`${account.provider}/${account.name}`] = account;
  }),
  setActive: vi.fn((provider: string, name: string) => {
    state.active[provider] = name;
  }),
  getAccountByName: vi.fn((_name: string) => (
    state.vaultUser
      ? { provider: 'agy', name: _name, profileType: 'vault', vaultUser: state.vaultUser }
      : null
  )),
}));

const vaultWrites = vi.hoisted(() => [] as Array<{ user: string; provider?: string; relPath?: string; content: string }>);

vi.mock('../docker/credentials.js', () => ({
  readVaultCredential: vi.fn(async () => state.vaultRead),
  writeVaultCredential: vi.fn(async (user: string, provider: string, content: string) => {
    vaultWrites.push({ user, provider, content });
  }),
  writeVaultHomeFile: vi.fn(async (user: string, relPath: string, content: string) => {
    vaultWrites.push({ user, relPath, content });
  }),
}));

vi.mock('../proxy/agy-codeassist.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../proxy/agy-codeassist.js')>();
  return {
    ...actual,
    resolveAgyProject: vi.fn(async () => state.project),
    retrieveAgyUserQuota: vi.fn(async () => state.buckets),
    retrieveAgyUserQuotaSummary: vi.fn(async () => state.summary),
  };
});

import { agyAdapter, agyQuotaRows, agyQuotaSummaryRows } from './agy.js';

const OAUTH_CRED = JSON.stringify({
  token: {
    access_token: 'ya29.test',
    refresh_token: 'rt.test',
    token_type: 'Bearer',
    expiry: '2099-01-01T00:00:00Z',
  },
  auth_method: 'oauth',
  id_token: 'id.test',
});

describe('agyAdapter (vault-only)', () => {
  afterEach(() => {
    state.accounts = {};
    state.active = {};
    state.vaultUser = null;
    state.vaultRead = null;
    state.buckets = null;
    state.summary = null;
    vaultWrites.length = 0;
    vi.unstubAllGlobals();
  });

  it('reports not expired for API keys and missing creds', async () => {
    state.vaultUser = 'u';
    state.vaultRead = 'AIzaSyKey';
    expect(await agyAdapter.isExpired!('any')).toBe(false);
    state.vaultRead = null;
    expect(await agyAdapter.isExpired!('any')).toBe(false);
  });

  it('reports expired when the OAuth expiry is in the past', async () => {
    state.vaultUser = 'u';
    state.vaultRead = JSON.stringify({
      token: { access_token: 't', expiry: '2020-01-01T00:00:00.123456789Z' },
    });
    expect(await agyAdapter.isExpired!('any')).toBe(true);
    state.vaultRead = JSON.stringify({
      token: { access_token: 't', expiry: '2099-01-01T00:00:00Z' },
    });
    expect(await agyAdapter.isExpired!('any')).toBe(false);
  });

  it('renders live quota buckets for OAuth credentials', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = OAUTH_CRED;
    state.buckets = [
      { modelId: 'gemini-2.5-pro', remainingFraction: 0.5, resetTime: '2099-01-01T00:00:00Z' },
      { modelId: 'chat_20706', remainingFraction: 1 },
      { modelId: 'claude-sonnet-4-6', remainingFraction: 1, resetTime: '2099-01-01T00:00:00Z' },
    ];

    const usage = await agyAdapter.getUsage('work');
    expect(usage).toContain('Antigravity OAuth');
    expect(usage).toContain('gemini:');
    expect(usage).toContain('50.0%');
    expect(usage).toContain('claude:');
    expect(usage).not.toContain('more at 100%');
    expect(usage).not.toContain('chat_20706');
  });

  it('getQuotas returns pooled rows (gemini/claude) with the worst member', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = OAUTH_CRED;
    state.buckets = [
      { modelId: 'gemini-2.5-flash', remainingFraction: 0.9, resetTime: '2099-01-01T00:00:00Z' },
      { modelId: 'gemini-2.5-pro', remainingFraction: 0.5, resetTime: '2099-01-01T00:00:00Z' },
      { modelId: 'tab_flash_lite_preview', remainingFraction: 0.1 },
    ];
    const quotas = await agyAdapter.getQuotas!('work');
    expect(quotas).toEqual([{ label: 'gemini', used: 50, limit: 100, resetsAt: '2099-01-01T00:00:00Z' }]);
  });

  it('masks API keys from the vault', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = 'AIzaSyDdEeFfGgHh';

    const usage = await agyAdapter.getUsage('work');
    expect(usage).toContain('API Key (AIza...GgHh)');
  });

  it('reports no credential when the vault has none', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = null;
    expect(await agyAdapter.getUsage('work')).toBe('No credential');
    state.vaultUser = null;
    expect(await agyAdapter.getUsage('work')).toBe('No credential');
    expect(await agyAdapter.getUsage()).toBe('No credential');
  });

  it('refreshes OAuth tokens and writes back the merged token file', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = OAUTH_CRED;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      access_token: 'ya29.new',
      expires_in: 3599,
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await agyAdapter.refresh!('work');
    expect(res.ok).toBe(true);
    expect(res.message).toContain('refreshed');

    const [url, init] = fetchMock.mock.calls[0] as any[];
    expect(String(url)).toBe('https://oauth2.googleapis.com/token');
    const body = String(init.body);
    expect(body).toContain('grant_type=refresh_token');
    expect(body).toContain('refresh_token=rt.test');
    expect(body).toContain('client_id=1071006060591-');

    const write = vaultWrites.find((w) => w.relPath === '.gemini/antigravity-cli/antigravity-oauth-token');
    expect(write).toBeTruthy();
    const file = JSON.parse(write!.content);
    expect(file.token.access_token).toBe('ya29.new');
    expect(file.token.refresh_token).toBe('rt.test'); // preserved when not rotated
    expect(file.auth_method).toBe('oauth');
    expect(file.id_token).toBe('id.test');
    expect(Date.parse(file.token.expiry)).toBeGreaterThan(Date.now());
  });

  it('needsRelogin when the refresh grant is rejected', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = OAUTH_CRED;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: 'invalid_grant',
    }), { status: 400 })));

    const res = await agyAdapter.refresh!('work');
    expect(res.ok).toBe(false);
    expect(res.needsRelogin).toBe(true);
  });

  it('skips refresh for API-key credentials', async () => {
    state.vaultUser = 'work-agy';
    state.vaultRead = 'AIzaSyKey';
    const res = await agyAdapter.refresh!('work');
    expect(res.ok).toBe(true);
    expect(res.message).toContain('API key');
  });

  it('agyQuotaRows pools per-model buckets like OpenUsage (gemini / claude)', () => {
    const rows = agyQuotaRows([
      { modelId: 'gemini-2.5-flash', remainingFraction: 0.9 },
      { modelId: 'gemini-3.1-pro-high', remainingFraction: 0.75 }, // worst Gemini member
      { modelId: 'claude-sonnet-4-6', remainingFraction: 0.5 },
      { modelId: 'gpt-oss-120b-medium', remainingFraction: 2 }, // defensive clamp
      { modelId: 'chat_1', remainingFraction: 0 }, // internal — dropped
      { modelId: 'tab_x', remainingFraction: 0 }, // internal — dropped
      { modelId: 'gemini-2.5-pro' }, // no fraction — dropped
    ]);
    expect(rows).toEqual([
      { label: 'gemini', used: 25, limit: 100 },
      { label: 'claude', used: 50, limit: 100 },
    ]);
  });

  it('agyQuotaRows keeps the earliest reset and splits distinct tokenTypes', () => {
    const rows = agyQuotaRows([
      { modelId: 'gemini-2.5-flash', remainingFraction: 1, resetTime: '2030-01-02T00:00:00Z' },
      { modelId: 'gemini-2.5-pro', remainingFraction: 1, resetTime: '2030-01-01T00:00:00Z' },
      { modelId: 'gemini-3.1-pro-high', remainingFraction: 0.5, tokenType: 'WTUS' },
      { modelId: 'gemini-3.1-pro-low', remainingFraction: 0.5, tokenType: 'WEEKLY' },
    ]);
    expect(rows).toEqual([
      { label: 'gemini', used: 0, limit: 100, resetsAt: '2030-01-01T00:00:00Z' },
      { label: 'gemini (WEEKLY)', used: 50, limit: 100 },
      { label: 'gemini (WTUS)', used: 50, limit: 100 },
    ]);
  });


  it("agyQuotaSummaryRows parses groups with Weekly and Five-Hour windows", () => {
    const summary = {
      groups: [
        {
          displayName: "GEMINI MODELS",
          description: "Models within this group: Gemini Flash, Gemini Pro",
          buckets: [
            { displayName: "Weekly Limit Remaining", window: "WEEKLY", remainingFraction: 0.9674, resetTime: "2026-09-24T12:00:00Z" },
            { displayName: "Five Hour Limit Remaining", window: "FIVE_HOUR", remainingFraction: 0.8508, resetTime: "2026-09-22T14:30:00Z" },
          ],
        },
        {
          displayName: "CLAUDE AND GPT MODELS",
          description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
          buckets: [
            { displayName: "Weekly Limit Remaining", window: "WEEKLY", remainingFraction: 1.0, resetTime: "2026-09-24T12:00:00Z" },
            { displayName: "Five Hour Limit Remaining", window: "FIVE_HOUR", remainingFraction: 1.0, resetTime: "2026-09-22T14:30:00Z" },
          ],
        },
      ],
    };
    const rows = agyQuotaSummaryRows(summary);
    expect(rows).toEqual([
      { label: "gemini (5h)", used: 14.9, limit: 100, resetsAt: "2026-09-22T14:30:00Z" },
      { label: "gemini (7d)", used: 3.3, limit: 100, resetsAt: "2026-09-24T12:00:00Z" },
      { label: "claude (5h)", used: 0, limit: 100, resetsAt: "2026-09-22T14:30:00Z" },
      { label: "claude (7d)", used: 0, limit: 100, resetsAt: "2026-09-24T12:00:00Z" },
    ]);
  });

  it("prefers retrieveUserQuotaSummary over legacy retrieveUserQuota", async () => {
    state.vaultUser = "work-agy";
    state.vaultRead = OAUTH_CRED;
    state.summary = {
      groups: [
        {
          displayName: "GEMINI MODELS",
          buckets: [
            { displayName: "Weekly Limit Remaining", remainingFraction: 0.9, resetTime: "2026-09-24T00:00:00Z" },
            { displayName: "Five Hour Limit Remaining", remainingFraction: 0.8, resetTime: "2026-09-22T15:00:00Z" },
          ],
        },
      ],
    };
    const quotas = await agyAdapter.getQuotas!("work");
    expect(quotas).toEqual([
      { label: "gemini (5h)", used: 20, limit: 100, resetsAt: "2026-09-22T15:00:00Z" },
      { label: "gemini (7d)", used: 10, limit: 100, resetsAt: "2026-09-24T00:00:00Z" },
    ]);
  });

  it('exposes no host snapshot APIs', () => {
    expect((agyAdapter as any).loadCurrent).toBeUndefined();
    expect((agyAdapter as any).getCurrentCredential).toBeUndefined();
    expect((agyAdapter as any).clearCurrent).toBeUndefined();
  });
});
