import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeKeychainService } from '../platform/macos-keychain.js';
import { getLiveProfilePids, registerProfilePid } from '../platform/process.js';
import {
  getAccount,
  getActiveAccountName,
  listAccounts,
  removeAccount,
  renameAccount,
  setActiveAccount,
  upsertAccount,
} from './accounts.js';
import { withClaudeCredentialLocks, withDirLock } from './lock.js';
import { getAccountsPath, getAsxHome, getProfileDir } from './paths.js';
import { StatsDb } from './sqlite.js';
import {
  findStashedSuccessor,
  retireStashedSuccessor,
  sha256Hex,
  stashSuccessor,
} from './unclaimed.js';

let tmpHome: string;
const origAsxHome = process.env.ASX_HOME;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-v2-test-'));
  process.env.ASX_HOME = tmpHome;
});

afterEach(() => {
  if (origAsxHome === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = origAsxHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('Phase 1 core storage, locks, SQLite, FTS5', () => {
  it('resolves ~/.asx override via ASX_HOME and enforces 0600 on accounts.json', () => {
    expect(getAsxHome()).toBe(path.resolve(tmpHome));
    upsertAccount({
      name: 'work',
      provider: 'claude-code',
      kind: 'native_profile',
      profileDir: getProfileDir('claude', 'work'),
      identity: { email: 'work@example.com' },
    });

    const accounts = listAccounts('claude');
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.provider).toBe('claude');
    expect(getActiveAccountName('claude')).toBe('work');

    const mode = fs.statSync(getAccountsPath()).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('enforces global account name uniqueness across providers and supports rename/remove', () => {
    upsertAccount({ name: 'main', provider: 'claude', kind: 'native_profile' });
    expect(() =>
      upsertAccount({ name: 'main', provider: 'codex', kind: 'native_profile' }),
    ).toThrow(/globally unique/i);

    upsertAccount({ name: 'alt', provider: 'claude', kind: 'native_profile' });
    setActiveAccount('claude', 'alt');
    expect(getActiveAccountName('claude')).toBe('alt');

    renameAccount('alt', 'alt2');
    expect(getActiveAccountName('claude')).toBe('alt2');
    expect(getAccount('alt2')?.name).toBe('alt2');

    removeAccount('alt2');
    expect(getActiveAccountName('claude')).toBe('main');
  });

  it('keeps an alias on re-registration and rename and releases it on removal', () => {
    const account = { name: 'demo1.codex', provider: 'codex', kind: 'native_profile' } as const;
    upsertAccount({ ...account, alias: 'dx' });
    expect(upsertAccount(account).alias).toBe('dx');
    expect(() => upsertAccount({ ...account, name: 'dx' })).toThrow(/already in use/);
    expect(() => renameAccount(account.name, 'dx')).toThrow(/already in use/);
    expect(renameAccount(account.name, 'home').alias).toBe('dx');
    removeAccount('home');
    expect(upsertAccount({ ...account, name: 'dx' }).alias).toBeUndefined();
  });

  it('rejects path-traversal account names and refuses to overwrite malformed accounts.json', () => {
    expect(() => upsertAccount({ name: '..', provider: 'claude', kind: 'native_profile' })).toThrow();
    expect(() => upsertAccount({ name: '.', provider: 'claude', kind: 'native_profile' })).toThrow();
    expect(() => upsertAccount({ name: 'a..b', provider: 'claude', kind: 'native_profile' })).toThrow();

    fs.writeFileSync(getAccountsPath(), '{not-valid-json', { mode: 0o600 });
    expect(() => listAccounts()).toThrow(/Failed to parse/i);
    expect(() => upsertAccount({ name: 'safe', provider: 'claude', kind: 'native_profile' })).toThrow(/Failed to parse/i);
  });

  it('serializes directory locks and takes over stale locks', async () => {
    const lockDir = path.join(tmpHome, 'locks', 'test.lock');
    fs.mkdirSync(lockDir, { recursive: true });
    // Backdate mtime to make it stale
    const old = new Date(Date.now() - 30_000);
    fs.utimesSync(lockDir, old, old);

    const val = await withDirLock(lockDir, () => 'acquired', {
      timeoutMs: 2_000,
      stalenessMs: 5_000,
    });
    expect(val).toBe('acquired');
    expect(fs.existsSync(lockDir)).toBe(false);

    // Claude 2-stage lock
    const profileDir = path.join(tmpHome, 'profiles', 'claude', 'work');
    fs.mkdirSync(profileDir, { recursive: true });
    const res = await withClaudeCredentialLocks(profileDir, () => 42, 2_000);
    expect(res).toBe(42);
  });

  it('stashes and adopts unclaimed refresh successors', () => {
    const oldFp = sha256Hex('old-rt');
    const id = stashSuccessor('work', 'claude', oldFp, '{"claudeAiOauth":{"refreshToken":"new-rt"}}', 'keychain-locked');
    const found = findStashedSuccessor('work', 'claude', oldFp);
    expect(found?.id).toBe(id);
    expect(found?.credentials).toContain('new-rt');

    retireStashedSuccessor(id);
    expect(findStashedSuccessor('work', 'claude', oldFp)).toBeNull();
  });

  it('includes Claude cache reads once and leaves inclusive Codex input unchanged', () => {
    const db = new StatsDb();
    try {
      for (const [accountName, provider, msgId] of [
        ['native', 'claude', 'msg_native'], ['custom', 'proxy', 'msg_proxy'],
        ['codex', 'codex', 'codex:native'], ['custom-codex', 'proxy', 'codex:proxy'],
      ] as const) {
        const claude = msgId.startsWith('msg_');
        db.recordRequest({ accountName, provider, msgId, ts: Date.now(), model: 'sample',
          inputTokens: claude ? 2 : 100, cachedTokens: 90, cacheWriteTokens: claude ? 8 : 0,
          outputTokens: 5, reasoningTokens: 0 });
      }
      expect(db.getStatsSummary().totals.inputTokens).toBe(400);
      for (const row of db.getCounters()) expect(row.totalInput).toBe(100);
      for (const window of Object.values(db.getAccountTokenWindows().windows)) {
        for (const row of Object.values(window)) expect(row.cached / row.input).toBe(0.9);
      }
      db.recordRequest({ accountName: 'native', provider: 'codex', msgId: 'codex:reused', ts: Date.now(),
        model: 'sample', inputTokens: 100, cachedTokens: 90, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 });
      expect(db.getCounters().find(r => r.accountName === 'native')?.totalInput).toBe(200);
    } finally {
      db.close();
    }
  });

  it('records deduplicated requests, quotas, and FTS5 session search in bun:sqlite', () => {
    const db = new StatsDb();
    try {
      const inserted1 = db.recordRequest({
        msgId: 'msg_1',
        ts: Date.now(),
        accountName: 'work',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        inputTokens: 1000,
        outputTokens: 200,
        cachedTokens: 500,
        cacheWriteTokens: 100,
        reasoningTokens: 0,
      });
      const inserted2 = db.recordRequest({
        msgId: 'msg_1',
        ts: Date.now(),
        accountName: 'work',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        inputTokens: 1000,
        outputTokens: 200,
        cachedTokens: 500,
        cacheWriteTokens: 100,
        reasoningTokens: 0,
      });
      expect(inserted1).toBe(true);
      expect(inserted2).toBe(false);

      const summary = db.getStatsSummary(7);
      expect(summary.totals.requests).toBe(1);
      expect(summary.totals.inputTokens).toBe(1600);
      expect(summary.daily[0]?.inputTokens).toBe(1600);
      expect(summary.byAccount[0]?.inputTokens).toBe(1600);
      expect(db.getRecentRequests()[0]?.inputTokens).toBe(1600);
      expect(db.getCounters()[0]?.totalInput).toBe(1600);
      expect(db.getAccountTokenWindows().windows.daily.work).toMatchObject({ input: 1600, cached: 500 });

      db.replaceQuotas('work', 'claude', [
        { windowLabel: '5h', usedPct: 35, resetsAt: null, windowStart: null, fetchedAt: Date.now() },
      ]);
      expect(db.getQuotas('work')).toHaveLength(1);

      db.upsertSession(
        {
          sessionId: 'sess-123',
          accountName: 'work',
          provider: 'claude',
          cwd: '/Users/demo/personal/asx',
          projectName: 'asx',
          title: 'Refactor keychain isolation',
          firstPrompt: 'Implement Bun SQLite FTS5 search',
          startedAt: Date.now() - 1000,
          updatedAt: Date.now(),
          messageCount: 2,
          filePath: '/tmp/sess-123.jsonl',
        },
        'Implement Bun SQLite FTS5 search for multi-account profiles',
      );

      const hits = db.searchSessions({ query: 'FTS5' });
      expect(hits).toHaveLength(1);
      expect(hits[0]!.sessionId).toBe('sess-123');
      expect(hits[0]!.accountName).toBe('work');
    } finally {
      db.close();
    }
  });

  it('derives Claude keychain service name with NFC normalization and tracks profile PIDs', () => {
    const svc = claudeKeychainService('/Users/demo/.asx/profiles/claude/work');
    expect(svc).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
    expect(claudeKeychainService()).toBe('Claude Code-credentials');

    const profileDir = path.join(tmpHome, 'profiles', 'codex', 'work');
    const cleanup = registerProfilePid(profileDir, process.pid);
    expect(getLiveProfilePids(profileDir)).toContain(process.pid);
    cleanup();
    expect(getLiveProfilePids(profileDir)).not.toContain(process.pid);
  });
});
