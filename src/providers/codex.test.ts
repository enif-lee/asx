import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  stored: JSON.stringify({ tokens: { access_token: 'expired', refresh_token: 'refresh' } }),
  refreshed: JSON.stringify({ tokens: { access_token: 'fresh', refresh_token: 'refresh' } }),
  vaultRead: null as string | null,
  vaultUser: 'personal.codex',
  execCalls: [] as Array<{ cmd: string[]; user?: string }>,
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn(),
  getAccountByName: vi.fn((_name: string) => (
    state.vaultUser
      ? { provider: 'codex', name: _name, profileType: 'vault', vaultUser: state.vaultUser }
      : null
  )),
}));

vi.mock('../docker/credentials.js', () => ({
  readVaultCredential: vi.fn(async () => state.vaultRead),
  writeVaultCredential: vi.fn(async () => {}),
}));

vi.mock('../docker/container.js', () => ({
  execInVault: vi.fn(async (cmd: string[], opts: any = {}) => {
    state.execCalls.push({ cmd, user: opts.user });
    // In-vault Codex refreshes auth.json in place.
    state.vaultRead = state.refreshed;
    return { code: 0, stdout: '', stderr: '' };
  }),
}));

import { codexAdapter, codexWindowLabel, mapCodexQuotas } from './codex.js';

describe('codex login command', () => {
  it('uses device-auth so vault login does not need a browser on the container', () => {
    expect(codexAdapter.getLoginCommand?.()).toEqual(['codex', 'login', '--device-auth']);
  });

  it('exposes no host snapshot APIs', () => {
    expect(codexAdapter.loadCurrent).toBeUndefined();
    expect(codexAdapter.getCurrentCredential).toBeUndefined();
    expect(codexAdapter.clearCurrent).toBeUndefined();
  });
});

describe('codex refresh (in-vault, container auth.json is the SSOT)', () => {
  afterEach(() => {
    state.vaultRead = state.stored;
    state.vaultUser = 'personal.codex';
    state.execCalls = [];
    vi.unstubAllGlobals();
  });

  it('refreshes inside the vault container as the vault user', async () => {
    state.vaultRead = state.stored;

    const result = await codexAdapter.refresh!('acct');

    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/in-vault/);
    expect(state.execCalls).toHaveLength(1);
    expect(state.execCalls[0].cmd).toEqual(['codex', 'doctor', '--summary']);
    expect(state.execCalls[0].user).toBe('personal.codex');
    expect(state.vaultRead).toBe(state.refreshed);
  });

  it('fails cleanly when the vault has no credential', async () => {
    state.vaultRead = null;

    const result = await codexAdapter.refresh!('acct');

    expect(result.ok).toBe(false);
    expect(result.needsRelogin).toBe(true);
    expect(state.execCalls).toHaveLength(0);
  });

  it('fails cleanly for accounts without a vault user', async () => {
    state.vaultRead = state.stored;
    state.vaultUser = null;

    const result = await codexAdapter.refresh!('acct');

    expect(result.ok).toBe(false);
  });
});

describe('codex window labels (from limit_window_seconds)', () => {
  afterEach(() => {
    state.vaultRead = state.stored;
    state.vaultUser = 'personal.codex';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('labels 18000s as 5h and 604800s as 7d', () => {
    expect(codexWindowLabel({ limit_window_seconds: 18000 }, 'x')).toBe('5h');
    expect(codexWindowLabel({ limit_window_seconds: 604800 }, 'x')).toBe('7d');
    expect(codexWindowLabel({}, 'fallback')).toBe('fallback');
    expect(codexWindowLabel({ limit_window_seconds: 86400 }, 'x')).toBe('1d');
  });

  it('renders Pro shape (weekly primary, null secondary) as 7d only', async () => {
    state.vaultRead = state.stored;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      plan_type: 'pro',
      rate_limit: {
        limit_reached: false,
        primary_window: { used_percent: 22, limit_window_seconds: 604800, reset_after_seconds: 533263 },
        secondary_window: null,
      },
    }), { status: 200 }));
    try {
      const usage = await codexAdapter.getUsage!('acct');
      expect(usage).toContain('plan=pro');
      expect(usage).toContain('7d:');
      expect(usage).toContain('used 22.0%');
      expect(usage).not.toContain('5h:');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('renders Plus shape (5h primary + 7d secondary) as both windows', async () => {
    state.vaultRead = state.stored;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      plan_type: 'plus',
      rate_limit: {
        limit_reached: false,
        primary_window: { used_percent: 33, limit_window_seconds: 18000, reset_after_seconds: 7200 },
        secondary_window: { used_percent: 12, limit_window_seconds: 604800, reset_after_seconds: 432000 },
      },
    }), { status: 200 }));
    try {
      const usage = await codexAdapter.getUsage!('acct');
      expect(usage).toContain('5h:');
      expect(usage).toContain('used 33.0%');
      expect(usage).toContain('7d:');
      expect(usage).toContain('used 12.0%');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reports no stored credential when the vault is empty', async () => {
    state.vaultRead = null;
    const usage = await codexAdapter.getUsage!('acct');
    expect(usage).toBe('No stored credential for this account.');
  });

  it('maps payloads to structured quotas with real window starts', () => {
    const week = 604800;
    const resetAt = 1_789_807_385; // epoch seconds
    const qs = mapCodexQuotas({
      rate_limit: {
        primary_window: { used_percent: 22, limit_window_seconds: week, reset_at: resetAt },
        secondary_window: null,
      },
    });
    expect(qs).toEqual([{
      label: '7d',
      used: 22,
      limit: 100,
      resetsAt: new Date(resetAt * 1000).toISOString(),
      windowStart: new Date(resetAt * 1000 - week * 1000).toISOString(),
    }]);
    expect(mapCodexQuotas({ rate_limit: { primary_window: null, secondary_window: null } })).toEqual([]);
  });

  it('maps additional_rate_limits and credits balance into quota rows', () => {
    const resetAt = 1_789_807_385;
    const qs = mapCodexQuotas({
      rate_limit: {
        primary_window: { used_percent: 22, limit_window_seconds: 604800, reset_at: resetAt },
        secondary_window: null,
      },
      additional_rate_limits: [
        {
          limit_name: 'GPT-5.3-Codex-Spark',
          metered_feature: 'spark',
          rate_limit: {
            primary_window: { used_percent: 55, limit_window_seconds: 18000, reset_at: resetAt },
            secondary_window: { used_percent: 9, limit_window_seconds: 604800, reset_at: resetAt },
          },
        },
        { limit_name: 'no-windows', rate_limit: {} }, // tolerated, produces nothing
      ],
      credits: { has_credits: true, balance: 12.5 },
    });
    expect(qs).toHaveLength(4);
    expect(qs[0]).toMatchObject({ label: '7d', used: 22, limit: 100 });
    expect(qs[1]).toMatchObject({ label: 'GPT-5.3-Codex-Spark 5h', used: 55, limit: 100 });
    expect(qs[1].resetsAt).toBe(new Date(resetAt * 1000).toISOString());
    expect(qs[2]).toMatchObject({ label: 'GPT-5.3-Codex-Spark 7d', used: 9, limit: 100 });
    // Credits balance rides the label as remaining dollars; used stays 0 so the
    // row never reads as an exhausted quota.
    expect(qs[3]).toMatchObject({ label: 'credits $12.50', used: 0, limit: 100 });
  });

  it('tolerates object-form additional_rate_limits and missing credit fields', () => {
    const qs = mapCodexQuotas({
      additional_rate_limits: {
        'code-review': { primary_window: { used_percent: 40, limit_window_seconds: 86400, reset_after_seconds: 3600 } },
      },
      credits: { has_credits: false },
    });
    expect(qs).toHaveLength(2);
    expect(qs[0]).toMatchObject({ label: 'code-review 1d', used: 40, limit: 100 });
    expect(qs[1]).toMatchObject({ label: 'credits $0.00', used: 0 });
    // No additional/credits at all — unchanged behavior.
    expect(mapCodexQuotas({ rate_limit: {} })).toEqual([]);
    expect(mapCodexQuotas({})).toEqual([]);
  });

  it('exposes structured quotas from the live endpoint', async () => {
    state.vaultRead = state.stored;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      plan_type: 'pro',
      rate_limit: {
        primary_window: { used_percent: 22, limit_window_seconds: 604800, reset_at: 1_789_807_385 },
        secondary_window: null,
      },
    }), { status: 200 }));
    try {
      const qs = await codexAdapter.getQuotas!('acct');
      expect(qs).toHaveLength(1);
      expect(qs[0]).toMatchObject({ label: '7d', used: 22, limit: 100 });
      expect(qs[0].resetsAt).toBe(new Date(1_789_807_385_000).toISOString());
      expect(qs[0].windowStart).toBe(new Date((1_789_807_385 - 604800) * 1000).toISOString());
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
