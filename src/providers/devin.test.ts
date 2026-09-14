import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ saved: null as string | null, accounts: [] as Array<{ name: string; email?: string }> }));

vi.mock('../storage/secure-store.js', () => ({
  getSecret: vi.fn(async () => state.saved),
  setSecret: vi.fn(async (_p: string, _n: string, value: string) => { state.saved = value; }),
}));

vi.mock('../storage/account-store.js', () => ({
  addAccount: vi.fn((a: { name: string; email?: string }) => { state.accounts.push(a); }),
  setActive: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

import { execFileSync } from 'node:child_process';

import {
  devinAdapter,
  devinApiKeyFromCred,
  devinServerUrlFromCred,
  devinModelsFromTeamSettings,
  uniqueDevinBaseModels,
  fetchDevinLegacyModelConfigs,
  formatDevinUsageSummary,
  parseDevinCredentialsToml,
  parseDevinUserStatus,
  snapshotDevinModelCache,
  readDevinTeamSettings,
} from './devin.js';

const TOML = [
  'windsurf_api_key = "devin-session-test-key"',
  'api_server_url = "https://server.codeium.com"',
  'devin_webapp_host = "app.devin.ai"',
  'devin_api_url = "https://api.devin.ai"',
  '',
].join('\n');

function statusBody(over: Record<string, any> = {}) {
  return {
    userStatus: {
      name: 'enif.lee',
      email: 'enif.lee@gmail.com',
      planStatus: {
        planInfo: { planName: 'Pro', teamsTier: 'TEAMS_TIER_DEVIN_PRO', isDevin: true },
        availablePromptCredits: -1,
        dailyQuotaRemainingPercent: 100,
        weeklyQuotaRemainingPercent: 96,
        dailyQuotaResetAtUnix: '1789286400',
        weeklyQuotaResetAtUnix: '1789286400',
        ...over,
      },
    },
  };
}

describe('devin credentials file', () => {
  const tmpDirs: string[] = [];
  const prevXdgData = process.env.XDG_DATA_HOME;
  afterEach(() => {
    state.saved = null;
    state.accounts = [];
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    vi.restoreAllMocks();
  });

  it('parses flat TOML credentials', () => {
    expect(parseDevinCredentialsToml(TOML)).toMatchObject({
      windsurf_api_key: 'devin-session-test-key',
      api_server_url: 'https://server.codeium.com',
    });
    expect(parseDevinCredentialsToml('# comment\n[section]\nkey = \'v\'')).toEqual({ key: 'v' });
  });

  it('extracts api key and server url from stored secrets', () => {
    expect(devinApiKeyFromCred(TOML)).toBe('devin-session-test-key');
    expect(devinApiKeyFromCred('devin-session-bare')).toBe('devin-session-bare');
    expect(devinApiKeyFromCred('')).toBe('');
    expect(devinServerUrlFromCred(TOML)).toBe('https://server.codeium.com');
    expect(devinServerUrlFromCred('bare')).toBe('https://server.codeium.com');
    expect(devinServerUrlFromCred('api_server_url = "https://x.example.com///"')).toBe('https://x.example.com');
  });

  it('loads the native credentials file honoring XDG_DATA_HOME', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-devin-'));
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'devin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'devin', 'credentials.toml'), TOML);
    process.env.XDG_DATA_HOME = dir;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(statusBody()), { status: 200 }));
    try {
      await devinAdapter.loadCurrent('personal.devin');
      expect(state.saved).toBe(TOML);
      expect(state.accounts[0]).toMatchObject({ name: 'personal.devin', email: 'enif.lee@gmail.com' });
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/exa.seat_management_pb.SeatManagementService/GetUserStatus'),
        expect.any(Object),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('fails loudly when not logged in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-devin-'));
    tmpDirs.push(dir);
    process.env.XDG_DATA_HOME = dir;
    await expect(devinAdapter.loadCurrent('x.devin')).rejects.toThrow(/devin auth login/);
  });

  it('uses devin auth login as the CLI login command', () => {
    expect(devinAdapter.getLoginCommand?.()).toEqual(['devin', 'auth', 'login']);
  });

  it('never reports expiry (rejected sessions surface login hints)', async () => {
    await expect(devinAdapter.isExpired!('x')).resolves.toBe(false);
  });
});

describe('devin usage', () => {
  afterEach(() => {
    state.saved = null;
    state.accounts = [];
    vi.restoreAllMocks();
  });

  it('parses remaining percents into used quota windows', () => {
    const snap = parseDevinUserStatus(statusBody());
    expect(snap.planName).toBe('Pro');
    expect(snap.teamsTier).toBe('DEVIN_PRO');
    expect(snap.email).toBe('enif.lee@gmail.com');
    expect(snap.daily).toEqual({ usedPct: 0, resetAtMs: 1789286400 * 1000 });
    expect(snap.weekly).toEqual({ usedPct: 4, resetAtMs: 1789286400 * 1000 });
    expect(snap.promptCredits).toBeNull(); // -1 means unlimited
  });

  it('tolerates missing windows', () => {
    expect(parseDevinUserStatus({})).toMatchObject({ daily: null, weekly: null });
    expect(parseDevinUserStatus(statusBody({ dailyQuotaRemainingPercent: undefined })).daily).toBeNull();
  });

  it('formats daily/weekly bars with reset lines', () => {
    const out = formatDevinUsageSummary(
      {
        planName: 'Pro',
        teamsTier: 'DEVIN_PRO',
        daily: { usedPct: 0, resetAtMs: Date.parse('2026-09-14T00:00:00Z') },
        weekly: { usedPct: 4, resetAtMs: Date.parse('2026-09-14T00:00:00Z') },
        promptCredits: null,
      },
      Date.parse('2026-09-13T12:00:00Z'),
    );
    expect(out).toContain('plan=Pro tier=DEVIN_PRO');
    expect(out).toContain('daily:');
    expect(out).toContain('used 0.0%');
    expect(out).toContain('weekly:');
    expect(out).toContain('used 4.0%');
    expect(out).toMatch(/12h 0m left/);
    expect(out).not.toMatch(/resets \d{4}/);
  });

  it('fetches live status for getUsage', async () => {
    state.saved = TOML;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(statusBody()), { status: 200 }));
    try {
      const usage = await devinAdapter.getUsage!('personal.devin');
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus');
      expect(JSON.parse(String(init.body))).toMatchObject({ metadata: { apiKey: 'devin-session-test-key', ideName: 'devin' } });
      expect(usage).toContain('plan=Pro');
      expect(usage).toContain('daily:');
      expect(usage).toContain('weekly:');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('surfaces a login hint when the session is rejected', async () => {
    state.saved = TOML;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    try {
      await expect(devinAdapter.getUsage!('a')).resolves.toMatch(/devin auth login/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('exposes structured quotas with day/week-derived starts', async () => {
    state.saved = TOML;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(statusBody()), { status: 200 }));
    try {
      await expect(devinAdapter.getQuotas!('personal.devin')).resolves.toEqual([
        { label: 'daily', used: 0, limit: 100, resetsAt: new Date(1789286400 * 1000).toISOString(), windowStart: new Date((1789286400 - 86400) * 1000).toISOString() },
        { label: 'weekly', used: 4, limit: 100, resetsAt: new Date(1789286400 * 1000).toISOString(), windowStart: new Date((1789286400 - 7 * 86400) * 1000).toISOString() },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns empty quotas without a usable key', async () => {
    state.saved = null;
    await expect(devinAdapter.getQuotas!('a')).resolves.toEqual([]);
  });
});

describe('devin refresh', () => {
  afterEach(() => {
    state.saved = null;
    state.accounts = [];
    vi.restoreAllMocks();
    vi.mocked(execFileSync).mockReset();
  });

  function liveStatus() {
    return new Response(JSON.stringify({
      userStatus: {
        email: 'enif.lee@gmail.com',
        planStatus: {
          planInfo: { planName: 'Pro' },
          dailyQuotaRemainingPercent: 100,
          weeklyQuotaRemainingPercent: 100,
          dailyQuotaResetAtUnix: '1789286400',
          weeklyQuotaResetAtUnix: '1789286400',
        },
      },
    }), { status: 200 });
  }

  it('detects expiry only on auth rejection', async () => {
    state.saved = TOML;
    let fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    await expect(devinAdapter.isExpired!('a')).resolves.toBe(true);
    fetchSpy.mockRestore();

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(liveStatus());
    await expect(devinAdapter.isExpired!('a')).resolves.toBe(false);
    fetchSpy.mockRestore();

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    await expect(devinAdapter.isExpired!('a')).resolves.toBe(false);
    fetchSpy.mockRestore();

    state.saved = null;
    await expect(devinAdapter.isExpired!('a')).resolves.toBe(false);
  });

  it('validates the staged session via the CLI and reports alive', async () => {
    state.saved = TOML;
    const seen: Array<{ file: string; args: string[]; env: any }> = [];
    vi.mocked(execFileSync).mockImplementation(((file: string, args: string[], opts: any) => {
      seen.push({ file, args, env: opts?.env });
      return '';
    }) as any);
    const before = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('asx-devin-refresh-'));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(liveStatus());
    try {
      const r = await devinAdapter.refresh!('a');
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/alive/);
      expect(seen).toHaveLength(1);
      expect(seen[0].file).toBe('devin');
      expect(seen[0].args).toEqual(['auth', 'status']);
      expect(seen[0].env.XDG_DATA_HOME).toContain('asx-devin-refresh-');
      // Staged credential home is cleaned up.
      const after = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('asx-devin-refresh-'));
      expect(after).toEqual(before);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('adopts a key rotated by the CLI trigger', async () => {
    state.saved = TOML;
    vi.mocked(execFileSync).mockImplementation(((file: string, args: string[], opts: any) => {
      const staged = path.join(opts.env.XDG_DATA_HOME, 'devin', 'credentials.toml');
      fs.writeFileSync(staged, TOML.replace('devin-session-test-key', 'devin-session-rotated'));
      return '';
    }) as any);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(liveStatus());
    try {
      const r = await devinAdapter.refresh!('a');
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/adopted rotated/);
      expect(state.saved).toContain('devin-session-rotated');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reports disconnected when the session is rejected', async () => {
    state.saved = TOML;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    try {
      const r = await devinAdapter.refresh!('a');
      expect(r.ok).toBe(false);
      expect(r.needsRelogin).toBe(true);
      expect(r.message).toMatch(/disconnected/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('stays resilient when the CLI binary is missing', async () => {
    state.saved = TOML;
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(liveStatus());
    try {
      const r = await devinAdapter.refresh!('a');
      expect(r.ok).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('fetches account model configs and skips legacy MODEL_ ids', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      clientModelConfigs: [
        { label: 'Adaptive', modelOrAlias: { model: 'adaptive' } },
        { label: 'Legacy', modelOrAlias: { model: 'MODEL_PRIVATE_2' } },
      ],
    }), { status: 200 }));
    try {
      await expect(fetchDevinLegacyModelConfigs('key')).resolves.toEqual({
        status: 200,
        models: [{ id: 'adaptive', label: 'Adaptive' }],
      });
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect(String(fetchSpy.mock.calls[0][0])).toContain('/exa.api_server_pb.ApiServerService/GetCliModelConfigs');
      expect((init.headers as any)['Connect-Protocol-Version']).toBe('1');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('collapses Devin reasoning variants to unique base model ids', () => {
    expect(uniqueDevinBaseModels([
      { id: 'grok-4-6-low' },
      { id: 'grok-4-6-high' },
      { id: 'glm-5-2' },
      { id: 'fusion-claude-opus-5-high-sidekick-swe-2-medium' },
      { id: 'subagent-default' },
    ]).map((m) => m.id)).toEqual(['grok-4-6', 'glm-5-2']);
  });

  it('collapses effort-priority and effort-fast catalog ids onto the base', () => {
    expect(uniqueDevinBaseModels([
      { id: 'gpt-5-6-sol' },
      { id: 'gpt-5-6-sol-high-priority' },
      { id: 'gpt-5-6-sol-xhigh-priority' },
      { id: 'gpt-5-6-sol-none-priority' },
      { id: 'gpt-5-6-sol-max-priority' },
      { id: 'gpt-5-6-sol-medium-priority' },
      { id: 'claude-opus-4-8-high-fast' },
      { id: 'claude-opus-4-8' },
      { id: 'glm-5-2-max-1m' },
      { id: 'glm-5-2-1m' },
      { id: 'swe-1-6-fast' },
      { id: 'swe-1-6' },
    ]).map((m) => m.id)).toEqual([
      'gpt-5-6-sol',
      'claude-opus-4-8',
      'glm-5-2-1m',
      'swe-1-6-fast',
      'swe-1-6',
    ]);
  });

  it('parses cached Devin team settings model ids and filters internal ids', async () => {
    const payload = Buffer.from('3a0e61646170746976652d6d6f64656c3a0d4d4f44454c5f50524956415445', 'hex');
    const doc = { payload: payload.toString('base64') };
    expect(devinModelsFromTeamSettings(doc)).toEqual([{ id: 'adaptive-model' }]);
    expect(devinModelsFromTeamSettings(null)).toEqual([]);
    expect(devinModelsFromTeamSettings({ payload: '!' })).toEqual([]);
  });

  it('copies vault team_settings via exec stdout into team_settings.<user>.bin', async () => {
    const prevConfig = process.env.ASX_CONFIG_DIR;
    const prevXdg = process.env.XDG_CACHE_HOME;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-devin-cache-'));
    process.env.ASX_CONFIG_DIR = dir;
    process.env.XDG_CACHE_HOME = path.join(dir, 'xdg-cache');
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(dir);
    const payload = Buffer.from('3a0e61646170746976652d6d6f64656c3a0d4d4f44454c5f50524956415445', 'hex');
    const raw = JSON.stringify({ payload: payload.toString('base64') });
    const containerPath = '/home/enif/.cache/devin/cli/team_settings.abc.bin';
    const calls: string[][] = [];
    const exec = async (command: string[]) => {
      calls.push(command);
      if (command[0] === 'bash') return { code: 0, stdout: `${containerPath}\n`, stderr: '' };
      if (command[0] === 'cat' && command[1] === containerPath) return { code: 0, stdout: raw, stderr: '' };
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    try {
      await snapshotDevinModelCache('enif', exec);
      const dest = path.join(dir, 'devin-model-caches', 'team_settings.enif.bin');
      expect(fs.existsSync(dest)).toBe(true);
      expect(fs.existsSync(path.join(dir, 'devin-model-caches', 'enif.bin'))).toBe(false);
      expect(fs.readFileSync(dest, 'utf8')).toBe(raw);
      expect(calls.some((c) => c[0] === 'cat' && c[1] === containerPath)).toBe(true);
      expect(readDevinTeamSettings()).toEqual(JSON.parse(raw));
      expect(devinModelsFromTeamSettings(readDevinTeamSettings())).toEqual([{ id: 'adaptive-model' }]);
    } finally {
      homeSpy.mockRestore();
      if (prevConfig === undefined) delete process.env.ASX_CONFIG_DIR;
      else process.env.ASX_CONFIG_DIR = prevConfig;
      if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdg;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails fast without a stored credential', async () => {
    state.saved = null;
    const r = await devinAdapter.refresh!('a');
    expect(r.ok).toBe(false);
  });
});
