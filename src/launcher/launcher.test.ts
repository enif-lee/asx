import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addEnvKeyAccount } from '../providers/env-provider.js';
import { upsertAccount } from '../store/accounts.js';
import { getProfileDir } from '../store/paths.js';
import { StatsDb } from '../store/sqlite.js';
import { desktopAccount, desktopPlan } from './desktop.js';
import { buildLaunchPlan, launchModes, resolveLaunchAccount } from './run.js';
import { listLaunchCandidates, primaryQuota, selectBestAccount } from './select.js';

let tmpHome: string;
const origAsxHome = process.env.ASX_HOME;
const origAgySecret = process.env.ASX_AGY_OAUTH_CLIENT_SECRET;
const origApiKey = process.env.ANTHROPIC_API_KEY;
const origOauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const origSecureDir = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-v2-launch-'));
  process.env.ASX_HOME = tmpHome;
  process.env.ASX_AGY_OAUTH_CLIENT_SECRET = 'test-only';
  process.env.ANTHROPIC_API_KEY = 'sk-leaked-ambient-key';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat-leaked';
  process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = '/tmp/wrong-store';
});

afterEach(() => {
  if (origAsxHome === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = origAsxHome;
  if (origAgySecret === undefined) delete process.env.ASX_AGY_OAUTH_CLIENT_SECRET;
  else process.env.ASX_AGY_OAUTH_CLIENT_SECRET = origAgySecret;
  if (origApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = origApiKey;
  if (origOauthToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = origOauthToken;
  if (origSecureDir === undefined) delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  else process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = origSecureDir;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('Phase 3 launcher, selection, env injection', () => {
  it('scrubs conflicting Claude env vars and sets isolated CLAUDE_CONFIG_DIR', () => {
    const profileDir = getProfileDir('claude', 'work');
    const acct = upsertAccount({
      name: 'work',
      provider: 'claude',
      kind: 'native_profile',
      profileDir,
    });

    const plan = buildLaunchPlan('claude', acct, ['--version'], { shareSettings: false });
    expect(plan.binary).toBe('claude');
    expect(plan.env.CLAUDE_CONFIG_DIR).toBe(profileDir);
    expect(plan.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(plan.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(plan.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
  });

  it('injects Z.AI env vars into Claude harness while scrubbing ambient OAuth/API keys', () => {
    const zai = addEnvKeyAccount({
      provider: 'zai',
      name: 'zai-pro',
      apiKey: 'sk-zai-secret',
      targetHarness: 'claude',
      model: 'glm-4.7',
    });

    const plan = buildLaunchPlan('claude', zai, [], { shareSettings: false });
    expect(plan.binary).toBe('claude');
    expect(plan.env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(plan.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-zai-secret');
    expect(plan.env.ANTHROPIC_MODEL).toBe('glm-4.7');
    expect(plan.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(plan.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('rejects cross-harness native account launches', () => {
    upsertAccount({ name: 'codex-work', provider: 'codex', kind: 'native_profile' });
    expect(() => resolveLaunchAccount('claude', 'codex-work')).toThrow(/not supported/i);
  });

  it('selects best account at launch time using cached quotas', () => {
    upsertAccount({ name: 'c1', provider: 'claude', kind: 'native_profile' });
    upsertAccount({ name: 'c2', provider: 'claude', kind: 'native_profile' });

    const db = new StatsDb();
    try {
      db.replaceQuotas('c1', 'claude', [
        { windowLabel: '5h', usedPct: 92, resetsAt: null, windowStart: null, fetchedAt: Date.now() },
      ]);
      db.replaceQuotas('c2', 'claude', [
        { windowLabel: '5h', usedPct: 15, resetsAt: null, windowStart: null, fetchedAt: Date.now() },
      ]);
      const picked = selectBestAccount('claude', db);
      expect(picked?.name).toBe('c2');
    } finally {
      db.close();
    }
  });

  it('keeps desktop state and Codex home paired per native account', () => {
    for (const name of ['work', 'home']) {
      upsertAccount({ name, provider: 'codex', kind: 'native_profile' });
      const plan = desktopPlan(desktopAccount(name));
      const profile = getProfileDir('codex', name);
      const data = path.join(profile, 'desktop-user-data');
      expect(plan.env.ASX_AGY_OAUTH_CLIENT_SECRET).toBeUndefined();
      expect(plan.env.CODEX_HOME).toBe(profile);
      expect(plan.env.CODEX_ELECTRON_USER_DATA_PATH).toBe(data);
      expect(plan.args).toEqual([`--user-data-dir=${data}`]);
      expect(fs.statSync(data).isDirectory()).toBe(true);
    }
  });

  it('pairs Claude Desktop data with the selected config and scrubs inherited credentials', () => {
    for (const name of ['personal', 'work']) {
      upsertAccount({ name, provider: 'claude', kind: 'native_profile' });
      const plan = desktopPlan(desktopAccount(name));
      const profile = getProfileDir('claude', name);
      expect(plan.env.CLAUDE_CONFIG_DIR).toBe(profile);
      expect(plan.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(plan.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(plan.args).toEqual([`--user-data-dir=${path.join(profile, 'desktop-user-data')}`]);
    }
  });

  it('rejects unsupported desktop accounts before preparing profiles', () => {
    upsertAccount({ name: 'inactive', provider: 'codex', kind: 'native_profile', disabled: true });
    upsertAccount({ name: 'other', provider: 'grok', kind: 'native_profile' });
    addEnvKeyAccount({ name: 'custom', provider: 'zai', apiKey: 'test', targetHarness: 'codex' });
    for (const name of ['inactive', 'missing']) expect(() => desktopAccount(name)).toThrow(/No enabled account/);
    for (const name of ['other', 'custom']) expect(() => desktopAccount(name)).toThrow(/native Codex/);
  });

  it('keeps agy permission bypass independent of Agent Mode', () => {
    const account = upsertAccount({ name: 'google', provider: 'agy', kind: 'single_slot' });
    expect(buildLaunchPlan('agy', account, ['-c'], { mode: 'bypass' }).args)
      .toEqual(['--dangerously-skip-permissions', '-c']);
    expect(buildLaunchPlan('agy', account, [], { mode: 'auto' }).args).toEqual(['--mode', 'auto']);
  });

  it('injects per-harness bypass flags ahead of user args', () => {
    upsertAccount({ name: 'cx', provider: 'codex', kind: 'native_profile' });
    upsertAccount({ name: 'cl', provider: 'claude', kind: 'native_profile' });
    upsertAccount({ name: 'p1', provider: 'pi', kind: 'native_profile' });

    const codex = buildLaunchPlan('codex', resolveLaunchAccount('codex', 'cx'), ['exec', 'hi'], { mode: 'bypass' });
    expect(codex.args).toEqual(['--yolo', 'exec', 'hi']);
    const claude = buildLaunchPlan('claude', resolveLaunchAccount('claude', 'cl'), [], { mode: 'bypass' });
    expect(claude.args).toEqual(['--dangerously-skip-permissions']);
    expect(buildLaunchPlan('claude', resolveLaunchAccount('claude', 'cl'), ['-p']).args).toEqual(['-p']);
    const auto = buildLaunchPlan('codex', resolveLaunchAccount('codex', 'cx'), ['exec', 'hi'], { mode: 'auto' });
    expect(auto.args).toEqual(['--approve-for-me', 'exec', 'hi']);
    expect(launchModes('claude')).toEqual(['default', 'auto', 'bypass']);
    expect(launchModes('pi')).toEqual(['default']);
    expect(() => buildLaunchPlan('pi', resolveLaunchAccount('pi', 'p1'), [], { mode: 'bypass' })).toThrow(/not supported/);
  });

  it('lists launch candidates: native + env_key for the harness, minus disabled', () => {
    upsertAccount({ name: 'c1', provider: 'claude', kind: 'native_profile' });
    upsertAccount({ name: 'c2', provider: 'claude', kind: 'native_profile', disabled: true });
    upsertAccount({ name: 'cx', provider: 'codex', kind: 'native_profile' });
    addEnvKeyAccount({ provider: 'zai', name: 'zai-main', apiKey: 'k', targetHarness: 'claude' });

    expect(listLaunchCandidates('claude').map((c) => c.account.name)).toEqual(['c1', 'zai-main']);
    expect(listLaunchCandidates('codex').map((c) => c.account.name)).toEqual(['cx']);
  });

  it('ranks by remaining quota relative to time left until reset and picks one headline window', () => {
    for (const name of ['low', 'roomy', 'expiring', 'spent']) {
      upsertAccount({ name, provider: 'claude', kind: 'native_profile' });
    }
    const now = Date.now();
    const day = 86_400_000;
    const win = (usedPct: number, daysLeft: number) => ({
      windowLabel: '7d',
      usedPct,
      resetsAt: new Date(now + daysLeft * day).toISOString(),
      windowStart: new Date(now + (daysLeft - 7) * day).toISOString(),
      fetchedAt: now,
    });

    const db = new StatsDb();
    try {
      db.replaceQuotas('low', 'claude', [win(95, 1.5)]); // 5% left, 1.5d to go
      db.replaceQuotas('roomy', 'claude', [win(20, 6)]); // 80% left, 6d to go
      db.replaceQuotas('expiring', 'claude', [win(40, 0.5)]); // 60% left, resets in 12h
      db.replaceQuotas('spent', 'claude', [win(100, 0.2)]);
      upsertAccount({ name: 'dregs', provider: 'claude', kind: 'native_profile' });
      // 3% left right before reset must not beat accounts with real capacity; the no-reset row is ignored
      db.replaceQuotas('dregs', 'claude', [
        win(97, 0.1),
        { windowLabel: 'Extra', usedPct: 100, resetsAt: null, windowStart: null, fetchedAt: now },
      ]);

      const ranked = listLaunchCandidates('claude', db);
      expect(ranked.map((c) => c.account.name)).toEqual(['expiring', 'roomy', 'low', 'dregs', 'spent']);
      expect(selectBestAccount('claude', db)?.name).toBe('expiring');
      expect(primaryQuota(ranked[1]!.windows, now)).toEqual({ label: '7d', leftPct: 80, reset: '6d 0h' });
      const multi = [{ ...win(10, 3), windowLabel: '5h' }, win(55, 3)];
      expect(primaryQuota(multi, now)?.label).toBe('7d');
      expect(primaryQuota([], now)).toBeNull();
      const blocked = [{ ...win(100, 0.1), windowLabel: '5h' }, win(20, 6)];
      expect(primaryQuota(blocked, now)).toMatchObject({ label: '5h', leftPct: 0 });
    } finally {
      db.close();
    }
  });
});
