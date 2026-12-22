import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeKeychainService } from '../platform/macos-keychain.js';
import { StatsDb } from '../store/sqlite.js';
import type { AccountsFile } from '../store/accounts.js';

let home: string;
let asx: string;
let live: string;
let env: Record<string, string>;
const cli = path.resolve(import.meta.dir, '../cli.ts');

function write(file: string, value: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o700 });
}

const read = (file: string) => fs.readFileSync(file, 'utf8');
const accounts = (): AccountsFile => JSON.parse(read(path.join(asx, 'accounts.json')));
const account = (name: string) => accounts().accounts.find(a => a.name === name)!;
const auth = (name: string) => read(path.join(account(name).profileDir!, 'auth.json'));
const snapshot = (name: string) => read(path.join(account(name).profileDir!, 'token.json')).trim();
const token = (id: string) => JSON.stringify({ email: id, access_token: id });

function command(args: string[]) {
  return [process.execPath, '--preload', path.join(home, 'setup.ts'), cli, ...args];
}

function run(...args: string[]) {
  const result = Bun.spawnSync(command(args), { env, cwd: home, stdin: 'ignore', timeout: 5000 });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-login-'));
  asx = path.join(home, 'asx');
  live = path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
  env = { HOME: home, ASX_HOME: asx, PATH: home, ID: 'A', ASX_AGY_OAUTH_CLIENT_SECRET: 'fixture' };
  // Even on macOS, never read or mutate the user's real Keychain.
  const keychain = JSON.stringify(path.resolve(import.meta.dir, '../platform/macos-keychain.ts'));
  write(path.join(home, 'setup.ts'), `
    import { mock } from 'bun:test';
    import fs from 'node:fs';
    import * as actual from ${keychain};
    const key = service => process.env.HOME + '/key-' + service;
    mock.module(${keychain}, () => ({
      ...actual, isMacOS: () => !!process.env.MOCK_MAC,
      readKeychainPassword: service => fs.existsSync(key(service)) ? fs.readFileSync(key(service), 'utf8') : null,
      writeKeychainPassword: (service, raw) => fs.writeFileSync(key(service), raw),
      deleteKeychainPassword: service => { fs.rmSync(key(service), { force: true }); return true; },
    }));
    globalThis.fetch = async (url, init) => {
      if (url !== 'https://api.z.ai/api/coding/paas/v4/models') throw new Error('Unexpected request');
      return init.headers.Authorization === 'Bearer valid' ? Response.json({ data: [] }) : new Response('', { status: 401 });
    };
  `);
  write(path.join(home, 'pgrep'), '#!/bin/sh\nexit 1\n');
  const mocks = {
    codex: `echo "{\\"tokens\\":{\\"access_token\\":\\"$ID\\",\\"account_id\\":\\"$ID\\"}}" > "$CODEX_HOME/auth.json"`,
    claude: `echo '{"claudeAiOauth":{"accessToken":"test"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"`,
    devin: `/bin/mkdir -p "$XDG_DATA_HOME/devin"
      echo "$DATA" > "$XDG_DATA_HOME/devin/credentials.toml"`,
    grok: 'echo "$DATA" > "$GROK_HOME/auth.json"',
    pi: 'echo "$DATA" > "$PI_CODING_AGENT_DIR/auth.json"',
    agy: `echo "{\\"access_token\\":\\"$ID\\",\\"email\\":\\"$ID\\"}" > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
  };
  for (const [name, script] of Object.entries(mocks)) {
    write(path.join(home, name), `#!/bin/sh
      test -z "$ASX_AGY_OAUTH_CLIENT_SECRET$ASX_ZAI_API_KEY$PI_AUTH_JSON" || exit 42
      echo "$*" > "$HOME/calls"
      ${script}
      if test -n "$WAIT"; then while test -f "$WAIT"; do /bin/sleep 0.05; done; fi
      exit "${'$'}{RESULT:-0}"
    `);
  }
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('native account registration', () => {
  it('validates names and flags before creating a profile or launching a CLI', () => {
    for (const args of [
      ['codex', 'bad!'], ['codex', 'work', '--sso'], ['claude', 'work', '--from-live'],
      ['codex', 'work', '--device-auth', '--with-api-key'], ['grok', 'work', '--oauth', '--device-auth'],
      ['claude', 'work', '--console', '--claudeai'],
    ]) expect(run('login', ...args).code).toBe(1);
    expect(fs.existsSync(path.join(home, 'calls'))).toBeFalse();
    expect(fs.existsSync(path.join(asx, 'profiles'))).toBeFalse();
    expect(run('login', 'cx', 'work', '--device-auth').code).toBe(0);
    expect(read(path.join(home, 'calls')).trim()).toBe('login --device-auth');
    expect(run('login', 'claude', 'work').code).toBe(1);
    expect(fs.existsSync(path.join(asx, 'profiles/claude'))).toBeFalse();
  });

  it('keeps renamed profiles distinct, preserves settings and rejects identity changes and failed logins', () => {
    expect(run('login', 'codex', 'one', '--label', 'Custom').code).toBe(0);
    const original = account('one');
    const file = accounts();
    Object.assign(file.accounts[0]!, { disabled: true, priority: 9 });
    write(path.join(asx, 'accounts.json'), JSON.stringify(file));
    expect(run('rename', 'one', 'two').code).toBe(0);
    env.ID = 'B';
    expect(run('login', 'codex', 'one').code).toBe(0);
    expect(account('one').profileDir).not.toBe(original.profileDir);
    expect(run('login', 'codex', 'two').err).toContain('Different identity');
    env.RESULT = '17';
    expect(run('login', 'codex', 'two').code).toBe(1);
    expect(JSON.parse(auth('two')).tokens.access_token).toBe('A');
    delete env.RESULT;
    env.ID = 'A';
    expect(run('login', 'codex', 'two').code).toBe(0);
    expect(account('two')).toMatchObject({
      profileDir: original.profileDir, label: 'Custom', priority: 9, disabled: true, addedAt: original.addedAt,
    });
    expect(account('two').credentialId).not.toBe(original.credentialId);
    expect(JSON.parse(auth('one')).tokens.access_token).toBe('B');
  });

  it('rejects active profiles, marks login busy, and keeps a successful registration when cache reset fails', async () => {
    expect(run('login', 'codex', 'work').code).toBe(0);
    const dir = account('work').profileDir!;
    const pid = path.join(dir, '.asx-pids', process.pid + '.pid');
    write(pid, String(process.pid));
    expect(run('login', 'codex', 'work').err).toContain('running sessions');
    fs.unlinkSync(pid);
    env.WAIT = path.join(home, 'waiting');
    write(env.WAIT, '');
    fs.unlinkSync(path.join(home, 'calls'));
    const child = Bun.spawn(command(['login', 'codex', 'work']), { env, cwd: home, stdin: 'ignore' });
    try {
      for (let i = 0; i < 100 && !fs.existsSync(path.join(home, 'calls')); i++) await Bun.sleep(20);
      expect(fs.existsSync(path.join(dir, '.asx-pids', child.pid + '.pid'))).toBeTrue();
      expect(run('rename', 'work', 'new').code).toBe(1);
      expect(run('codex', 'work').code).toBe(1);
    } finally {
      fs.unlinkSync(env.WAIT);
      await child.exited;
    }
    expect(child.exitCode).toBe(0);
    write(path.join(asx, 'stats.sqlite'), 'invalid database'.repeat(200));
    const result = run('login', 'codex', 'work');
    expect(result.code).toBe(0);
    expect(result.err).toContain('usage cache reset failed');
  });

  it('clears stale quotas and terminal backoff on re-login', () => {
    expect(run('login', 'codex', 'work').code).toBe(0);
    const db = new StatsDb(path.join(asx, 'stats.sqlite'));
    try {
      db.upsertPollState({ accountName: 'work', nextPollAt: 1000, backoffUntil: 1000, consecutiveFailures: 1,
        lastError: 'Re-login required' });
      db.replaceQuotas('work', 'codex', [{ windowLabel: '5h', usedPct: 99, resetsAt: null, windowStart: null, fetchedAt: 1 }]);
      expect(run('login', 'codex', 'work').code).toBe(0);
      expect(db.getPollState('work')).toBeNull();
      expect(db.db.query('SELECT * FROM quotas').all()).toHaveLength(0);
    } finally { db.close(); }
  });
});

describe('provider authentication', () => {
  it('passes supported flags and rejects empty Grok and Devin credentials', () => {
    env.DATA = '{"key":""}';
    expect(run('login', 'grok', 'g').code).toBe(1);
    env.DATA = '{"key":"example"}';
    expect(run('login', 'grok', 'g', '--device-auth').code).toBe(0);
    expect(read(path.join(home, 'calls')).trim()).toBe('login --device-auth');
    expect(run('login', 'grok', 'g', '--oauth').code).toBe(0);
    expect(read(path.join(home, 'calls')).trim()).toBe('login --oauth');
    env.DATA = 'email = "example@example.org"';
    expect(run('login', 'devin', 'd').code).toBe(1);
    env.DATA = 'windsurf_api_key = "test"';
    expect(run('login', 'devin', 'd', '--force-manual-token-flow').code).toBe(0);
    expect(read(path.join(home, 'calls')).trim()).toBe('auth login --force-manual-token-flow');
  });

  it('requires Pi to exit successfully with valid auth or accepts PI_AUTH_JSON', () => {
    env.DATA = '{}';
    expect(run('login', 'pi', 'p').code).toBe(1);
    env.DATA = '{"anthropic":{"type":"api_key","key":"test"}}';
    env.RESULT = '17';
    expect(run('login', 'pi', 'p').code).toBe(1);
    env.PI_AUTH_JSON = env.DATA;
    expect(run('login', 'pi', 'p').code).toBe(0);
    expect(auth('p')).toBe(env.DATA);
    env.PI_AUTH_JSON = '{}';
    expect(run('login', 'pi', 'p').code).toBe(1);
    expect(auth('p')).toBe(env.DATA);
    env.PI_AUTH_JSON = '{"another":{"type":"oauth","access":"new-token"}}';
    expect(run('login', 'pi', 'p').code).toBe(0);
    expect(Object.keys(JSON.parse(auth('p')))).toEqual(['anthropic', 'another']);
    env.PI_AUTH_JSON = '{"anthropic":{"type":"api_key","key":""},"another":{"type":"oauth","access":"ok"}}';
    expect(run('login', 'pi', 'p').code).toBe(1);
    expect(JSON.parse(auth('p')).anthropic.key).toBe('test');
  });

  it('refuses unverified replacement and leaves old Claude configuration intact', () => {
    expect(run('login', 'claude', 'work').code).toBe(0);
    const profile = account('work').profileDir!;
    const config = path.join(profile, '.claude.json');
    write(config, '{bad json');
    expect(run('login', 'claude', 'work').code).toBe(1);
    expect(read(config)).toBe('{bad json');
    write(config, '{"projects":{},"primaryApiKey":"old"}');
    const registry = accounts();
    registry.accounts[0]!.identity = { email: 'a@example.org' };
    write(path.join(asx, 'accounts.json'), JSON.stringify(registry));
    env.CLAUDE_CODE_OAUTH_TOKEN = 'unknown';
    expect(run('login', 'claude', 'work', '--long-lived').err).toContain('Cannot verify');
    expect(JSON.parse(read(config)).primaryApiKey).toBe('old');
  });

  it('preserves pre-existing macOS Keychain items at unused paths', () => {
    env.MOCK_MAC = '1';
    const service = claudeKeychainService(path.join(asx, 'profiles/claude/work'));
    const key = path.join(home, 'key-' + service);
    write(key, '{"claudeAiOauth":{"accessToken":"existing"}}');
    expect(run('login', 'claude', 'work').err).toContain('Keychain');
    expect(read(key)).toContain('existing');
    expect(fs.existsSync(path.join(home, 'calls'))).toBeFalse();
  });

  it('keeps setup tokens out of the registry and removes them on Claude OAuth login', () => {
    env.CLAUDE_CODE_OAUTH_TOKEN = 'test-only';
    const login = run('login', 'claude', 'work', '--long-lived');
    expect(login.code).toBe(0);
    expect(login.out + login.err + JSON.stringify(accounts())).not.toContain('test-only');
    const file = path.join(account('work').profileDir!, '.asx-setup-token.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(run('login', 'claude', 'work', '--claudeai', '--email', 'user@example.org', '--sso').code).toBe(0);
    expect(read(path.join(home, 'calls')).trim()).toBe('auth login --email user@example.org --sso --claudeai');
    expect(fs.existsSync(file)).toBeFalse();
  });

  it('normalizes Z.AI aliases, validates before saving and rejects invalid harnesses and native IDs', () => {
    env.ASX_ZAI_API_KEY = 'invalid';
    expect(run('add', 'z.ai', 'z').err).toContain('401');
    expect(fs.existsSync(path.join(asx, 'accounts.json'))).toBeFalse();
    env.ASX_ZAI_API_KEY = 'valid';
    expect(run('add', 'z-ai', 'z', '--harness', 'codex').code).toBe(0);
    expect(account('z').envConfig?.baseUrl).toBe('https://api.z.ai/api/coding/paas/v4');
    expect(run('add', 'zai', 'z').code).toBe(0);
    expect(account('z').envConfig?.targetHarness).toBe('codex');
    expect(run('add', 'zai', 'z', '--env', 'CODEX_HOME=/tmp').code).toBe(1);
    expect(run('add', 'zai', 'z', '--harness', 'invalid').code).toBe(1);
    expect(run('login', 'codex', 'work').code).toBe(0);
    expect(run('add', 'codex', 'work', '--api-key', 'other').code).toBe(1);
    expect(account('work').kind).toBe('native_profile');
  });
});

describe('agy slot', () => {
  it('starts the bare TUI, rolls back a failed login and never saves a different live identity over the outgoing account', () => {
    expect(run('login', 'agy', 'a').code).toBe(0);
    expect(read(path.join(home, 'calls')).trim()).toBe('');
    const original = snapshot('a');
    env.ID = 'B';
    env.RESULT = '17';
    expect(run('login', 'agy', 'b').code).toBe(1);
    expect(read(live).trim()).toBe(original);
    expect(accounts().active.agy).toBe('a');
    write(live, token('B'));
    expect(run('login', 'agy', 'b', '--from-live').code).toBe(0);
    expect(snapshot('a')).toBe(original);
    expect(snapshot('b')).toBe(token('B'));
    expect(run('remove', 'b').code).toBe(0);
    expect(accounts().active.agy).toBeUndefined();
    delete env.RESULT;
    env.ID = 'C';
    expect(run('login', 'agy', 'c').code).toBe(0);
    expect(snapshot('a')).toBe(original);
    expect(run('use', 'agy', 'a').code).toBe(0);
    expect(read(live).trim()).toBe(original);
  });

  it('protects the same slot across ASX homes and refuses to import while locked', () => {
    expect(run('login', 'agy', 'a').code).toBe(0);
    const original = snapshot('a');
    env.ASX_HOME = path.join(home, 'other');
    env.ID = 'B';
    expect(run('login', 'agy', 'b').code).toBe(0);
    const recovery = path.join(env.ASX_HOME, 'unclaimed');
    expect(read(path.join(recovery, fs.readdirSync(recovery)[0]!, 'token.json')).trim()).toBe(original);
    env.ASX_HOME = asx;
    const lock = path.join(path.dirname(live), '.asx-slot.lock');
    fs.mkdirSync(lock);
    expect(run('import', 'agy', '--yes').code).toBe(1);
    fs.rmdirSync(lock);
    env.ID = 'C';
    expect(run('login', 'agy', 'c').code).toBe(0);
    expect(snapshot('a')).toBe(original);
  });

  it('rejects conflicting Keychain and file identities, removes stale snapshots and restores missing items', () => {
    env.MOCK_MAC = '1';
    const kc = path.join(home, 'key-gemini');
    write(live, token('A'));
    write(kc, token('B'));
    expect(run('login', 'agy', 'a', '--from-live').err).toContain('disagree');
    write(kc, token('A'));
    expect(run('login', 'agy', 'a', '--from-live').code).toBe(0);
    const saved = path.join(account('a').profileDir!, 'keychain.raw');
    expect(read(saved)).toBe(token('A'));
    fs.unlinkSync(kc);
    expect(run('login', 'agy', 'a', '--from-live').code).toBe(0);
    expect(fs.existsSync(saved)).toBeFalse();
    write(live, token('B'));
    write(kc, token('B'));
    expect(run('login', 'agy', 'b', '--from-live').code).toBe(0);
    expect(run('use', 'agy', 'a').code).toBe(0);
    expect(fs.existsSync(kc)).toBeFalse();
    expect(run('use', 'agy', 'b').code).toBe(0);
    expect(read(kc)).toBe(token('B'));
  });
});

describe('host credential import', () => {
  it('requires confirmation in a pipe and validates Pi and Devin files before moving them', () => {
    const pi = path.join(home, '.pi/agent/auth.json');
    const devin = path.join(home, '.local/share/devin/credentials.toml');
    write(pi, '{}');
    write(devin, 'email="example"');
    expect(run('import', '--dry-run').out).toContain('No logged-in');
    write(pi, '{"example":{"type":"api_key","key":"one"}}');
    expect(run('import', 'pi').code).toBe(1);
    expect(fs.existsSync(pi)).toBeTrue();
    expect(run('import', 'pi', '--yes', '--copy').code).toBe(0);
    expect(run('import', 'pi', '--dry-run').out).toContain('already registered');
    write(pi, '{"example":{"type":"api_key","key":"two"}}');
    expect(run('import', 'pi', '--yes').out).toContain('[moved]');
    expect(fs.existsSync(pi)).toBeFalse();
    expect(accounts().accounts).toHaveLength(2);
  });

  it('imports distinct Codex account IDs even when the emails match', () => {
    const file = path.join(home, '.codex/auth.json');
    const id_token = 'a.' + Buffer.from('{"email":"a@example.org"}').toString('base64url') + '.b';
    for (const account_id of ['one', 'two']) {
      write(file, JSON.stringify({ tokens: { id_token, access_token: 'mock', account_id } }));
      expect(run('import', 'codex', '--yes').out).toContain('[moved]');
    }
    expect(accounts().accounts).toHaveLength(2);
  });

  it('preserves a different plaintext Claude credential when moving from Keychain', () => {
    env.MOCK_MAC = '1';
    const file = path.join(home, '.claude/.credentials.json');
    const key = path.join(home, 'key-Claude Code-credentials');
    write(file, '{"claudeAiOauth":{"accessToken":"file"}}');
    write(key, '{"claudeAiOauth":{"accessToken":"keychain"}}');
    expect(run('import', 'claude', '--yes').code).toBe(0);
    expect(read(file)).toContain('file');
    expect(fs.existsSync(key)).toBeFalse();
    expect(read(path.join(accounts().accounts[0]!.profileDir!, '.credentials.json'))).toContain('keychain');
  });
});
