import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Regression tests for macOS Claude Code auth: default homes may use the base
// Keychain service or a file fallback, while CLAUDE_CONFIG_DIR homes use the
// hashed profile-specific Keychain service.

const state = vi.hoisted(() => ({
  home: '/Users/tester',
  saved: null as null | { provider: string; name: string; value: string },
  account: null as any,
  active: null as null | { provider: string; name: string },
  files: new Map<string, string>(),
  keychain: new Map<string, string>(),
  keychainReads: [] as string[],
  written: [] as Array<{ path: string; data: string }>,
}));

vi.mock('../utils/platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/platform.js')>();
  return {
    ...actual,
    getPlatform: () => 'darwin' as const,
    getClaudeConfigDir: () => process.env.CLAUDE_CONFIG_DIR || '/Users/tester/.claude',
    getClaudeCredentialsPath: () => `${process.env.CLAUDE_CONFIG_DIR || '/Users/tester/.claude'}/.credentials.json`,
    ensureDirFor: () => {},
  };
});

vi.mock('node:fs', () => ({
  default: {
    realpathSync: (p: string) => String(p),
    existsSync: (p: string) => state.files.has(String(p)),
    readFileSync: (p: string) => {
      const v = state.files.get(String(p));
      if (v === undefined) throw new Error('ENOENT');
      return v;
    },
    writeFileSync: (p: string, data: string) => {
      state.files.set(String(p), String(data));
      state.written.push({ path: String(p), data: String(data) });
    },
    chmodSync: () => {},
  },
}));

vi.mock('node:child_process', () => ({
  execSync: vi.fn((_cmd: string) => ''),
  execFileSync: vi.fn((cmd: string, args: string[], options?: any) => {
    if (cmd !== '/usr/bin/security') {
      return 'HTTP/2 200\r\n\r\n' + JSON.stringify({}) + '\nASX_HTTP_STATUS:200';
    }
    if (args[0] === 'find-generic-password') {
      const service = args[args.indexOf('-s') + 1];
      state.keychainReads.push(service);
      if (args.includes('-w')) {
        const value = state.keychain.get(service);
        if (!value) throw Object.assign(new Error('item not found'), { status: 44 });
        return value;
      }
      if (state.keychain.has(service)) return '';
      throw Object.assign(new Error('item not found'), { status: 44 });
    }
    if (args[0] === '-i') {
      const line = String(options?.input || '').trim();
      const service = line.match(/-s "([^"]+)"/)?.[1];
      const hex = line.match(/-X ([0-9a-f]+)/)?.[1];
      if (service && hex) state.keychain.set(service, Buffer.from(hex, 'hex').toString('utf8'));
      return '';
    }
    if (args[0] === 'add-generic-password') {
      const service = args[args.indexOf('-s') + 1];
      const hex = args[args.indexOf('-X') + 1];
      state.keychain.set(service, Buffer.from(hex, 'hex').toString('utf8'));
      return '';
    }
    if (args[0] === 'delete-generic-password') {
      state.keychain.delete(args[args.indexOf('-s') + 1]);
      return '';
    }
    return '';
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

import { claudeCodeAdapter } from './claude-code.js';
import { getClaudeKeychainService } from '../utils/claude-keychain.js';

const CREDS_PATH = '/Users/tester/.claude/.credentials.json';
const RAW = JSON.stringify({ claudeAiOauth: { accessToken: 'file-token' } });

describe('claude credentials on macOS file-based store', () => {
  beforeEach(() => {
    process.env.HOME = state.home;
  });

  afterEach(() => {
    state.saved = null;
    state.account = null;
    state.active = null;
    state.files.clear();
    state.keychain.clear();
    state.keychainReads = [];
    state.written = [];
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    process.env.HOME = state.home;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('loads credentials from ~/.claude/.credentials.json when the Keychain is empty', async () => {
    state.files.set(CREDS_PATH, RAW);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ email: 'file@example.com' }), { status: 200 })));

    await claudeCodeAdapter.loadCurrent('acct.claude');

    expect(state.saved).toEqual({ provider: 'claude', name: 'acct.claude', value: RAW });
    expect(state.account?.email).toBe('file@example.com');
  });

  it('still fails cleanly when neither Keychain nor file has credentials', async () => {
    // no file present
    await expect(claudeCodeAdapter.loadCurrent('acct.claude')).rejects.toThrow(/No active Claude Code credentials/);
  });

  it('loads credentials from the profile-specific Keychain during profile-scoped login', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/Users/tester/.claude';
    state.keychain.set(getClaudeKeychainService('/Users/tester/.claude'), RAW);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ email: 'scoped@example.com' }), { status: 200 })));

    await claudeCodeAdapter.loadCurrent('acct.claude');

    expect(state.saved).toEqual({ provider: 'claude', name: 'acct.claude', value: RAW });
    expect(state.account?.email).toBe('scoped@example.com');
  });

  it('does not fall back to global Keychain during profile-scoped login', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/Users/tester/.claude-profile';
    const filePath = '/Users/tester/.claude-profile/.credentials.json';
    state.files.set(filePath, JSON.stringify({ claudeAiOauth: { accessToken: 'stale-file-token' } }));
    state.keychain.set(getClaudeKeychainService(), JSON.stringify({ claudeAiOauth: { accessToken: 'stale-keychain-token' } }));

    await claudeCodeAdapter.loadCurrent('acct.claude');

    expect(state.keychainReads).not.toContain(getClaudeKeychainService());
    expect(state.saved?.value).toBe(JSON.stringify({ claudeAiOauth: { accessToken: 'stale-file-token' } }));
  });

  it('rejects scoped login when local account metadata and token profile differ', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/Users/tester/.claude';
    state.files.set(CREDS_PATH, RAW);
    state.files.set('/Users/tester/.claude/.claude.json', JSON.stringify({ oauthAccount: { emailAddress: 'k-june@callabo.ai' } }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ email: 'e-ed@callabo.ai' }), { status: 200 })));

    await expect(claudeCodeAdapter.loadCurrent('acct.claude')).rejects.toThrow(/credential owner mismatch/);

    expect(state.saved).toBeNull();
  });

  it('writes switched credentials to the default Keychain service', async () => {
    state.files.set(CREDS_PATH, JSON.stringify({ claudeAiOauth: { accessToken: 'old' } }));
    state.saved = { provider: 'claude', name: 'acct.claude', value: RAW };

    await claudeCodeAdapter.switchTo('acct.claude');

    expect(state.active).toEqual({ provider: 'claude', name: 'acct.claude' });
    expect(state.keychain.get(getClaudeKeychainService())).toBe(RAW);
    expect(state.files.get(CREDS_PATH)).not.toBe(RAW);
  });
});

describe('Claude credential ownership, race, and generation safety', () => {
  afterEach(() => {
    state.saved = null;
    state.account = null;
    state.active = null;
    state.files.clear();
    state.keychain.clear();
    state.keychainReads = [];
    state.written = [];
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    process.env.HOME = state.home;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('refuses a resolved UUID mismatch instead of storing a foreign token', async () => {
    const raw = JSON.stringify({ claudeAiOauth: { accessToken: 'token-a' } });
    state.files.set(CREDS_PATH, raw);
    state.files.set('/Users/tester/.claude/.claude.json', JSON.stringify({
      oauthAccount: { emailAddress: 'same@example.com', accountUuid: 'uuid-a' },
    }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      uuid: 'uuid-b', email: 'same@example.com', organizationUuid: 'org',
    }), { status: 200 })));

    await expect(claudeCodeAdapter.loadCurrent('acct.claude')).rejects.toThrow(/account uuid-b.*uuid-a/);
    expect(state.saved).toBeNull();
  });

  it('refuses an organization mismatch under a matching account identity', async () => {
    const raw = JSON.stringify({ claudeAiOauth: { accessToken: 'token-a' } });
    state.files.set(CREDS_PATH, raw);
    state.files.set('/Users/tester/.claude/.claude.json', JSON.stringify({
      oauthAccount: { emailAddress: 'same@example.com', accountUuid: 'uuid-a', organizationUuid: 'org-a' },
    }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      uuid: 'uuid-a', email: 'same@example.com', organizationUuid: 'org-b',
    }), { status: 200 })));

    await expect(claudeCodeAdapter.loadCurrent('acct.claude')).rejects.toThrow(/organization org-b.*org-a/);
  });

  it('refuses to save when the credential rotates during owner verification', async () => {
    const before = JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'old-rt' } });
    const after = JSON.stringify({ claudeAiOauth: { accessToken: 'new', refreshToken: 'new-rt' } });
    state.files.set(CREDS_PATH, before);
    state.files.set('/Users/tester/.claude/.claude.json', JSON.stringify({
      oauthAccount: { emailAddress: 'same@example.com' },
    }));
    vi.stubGlobal('fetch', vi.fn(async () => {
      state.files.set(CREDS_PATH, after);
      return new Response(JSON.stringify({ email: 'same@example.com' }), { status: 200 });
    }));

    await expect(claudeCodeAdapter.loadCurrent('acct.claude')).rejects.toThrow(/rotated while/);
    expect(state.saved).toBeNull();
  });

  it('refresh does not overwrite a newer native credential generation', async () => {
    const oldRaw = JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'old-rt', expiresAt: 1 } });
    const nativeRaw = JSON.stringify({ claudeAiOauth: { accessToken: 'native', refreshToken: 'native-rt', expiresAt: Date.now() + 10_000 } });
    state.saved = { provider: 'claude', name: 'acct.claude', value: oldRaw };
    state.files.set(CREDS_PATH, nativeRaw);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      access_token: 'refreshed', refresh_token: 'refreshed-rt', expires_in: 3600,
    }), { status: 200 })));

    const result = await claudeCodeAdapter.refresh!('acct.claude');
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/native Claude credential is newer/);
    expect(state.saved.value).toBe(oldRaw);
  });
});
