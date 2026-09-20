import { describe, it, expect } from 'vitest';
import {
  resolveVaultLoginPlan,
  performVaultLogin,
  missingBinaryError,
  defaultWhichInVault,
  vaultWhichArgv,
  VAULT_LOGIN_PATH,
  type VaultLoginIO,
} from './vault-login.js';
import { VAULT_HARNESS_PREFIX } from './container.js';
import { resolveHarnessRecipe } from '../engine/harness-install.js';

function io(overrides: Partial<VaultLoginIO> & Pick<VaultLoginIO, 'exec'>): VaultLoginIO {
  return {
    which: async () => '/usr/local/bin/x',
    ensure: async () => ({ id: 'x', bin: 'x', skipped: false, path: '/usr/local/bin/x' }),
    ...overrides,
  };
}

describe('resolveVaultLoginPlan', () => {
  it('uses host adapter login argv for claude and grok login (not grok auth login)', () => {
    const claude = resolveVaultLoginPlan('claude');
    expect(claude).toEqual({ kind: 'oauth', argv: ['claude', 'auth', 'login'], bin: 'claude' });

    const grok = resolveVaultLoginPlan('grok');
    expect(grok).toEqual({ kind: 'oauth', argv: ['grok', 'login'], bin: 'grok' });
    expect(JSON.stringify(grok)).not.toContain('auth login');

    const xai = resolveVaultLoginPlan('xai');
    expect(xai).toEqual({ kind: 'oauth', argv: ['grok', 'login'], bin: 'grok' });
  });

  it('runs codex login --device-auth inside the vault', () => {
    const plan = resolveVaultLoginPlan('codex');
    expect(plan).toEqual({ kind: 'oauth', argv: ['codex', 'login', '--device-auth'], bin: 'codex' });
  });

  it('does not exec zai/glm login binaries', () => {
    expect(resolveVaultLoginPlan('zai')).toEqual({ kind: 'api-token', provider: 'zai' });
    expect(resolveVaultLoginPlan('glm')).toEqual({ kind: 'api-token', provider: 'zai' });
  });

  it('launches bare agy for login — the CLI has no auth/login subcommand', () => {
    // agy ≥1.2: `agy auth login` exits with "unexpected argument". The bare
    // interactive TUI shows a login selector (Google OAuth / GCP project) when
    // unauthenticated, and its OAuth flow prints a URL + paste-code prompt.
    const plan = resolveVaultLoginPlan('agy');
    expect(plan).toEqual({
      kind: 'oauth',
      argv: ['agy'],
      bin: 'agy',
      // The TUI stays open after OAuth — the watcher closes it when the token lands.
      exitAfterCred: '.gemini/antigravity-cli/antigravity-oauth-token',
    });
    const gemini = resolveVaultLoginPlan('gemini');
    expect(gemini).toEqual({
      kind: 'oauth',
      argv: ['agy'],
      bin: 'agy',
      exitAfterCred: '.gemini/antigravity-cli/antigravity-oauth-token',
    });
  });

  it('runs cursor-agent login with file credential store env', () => {
    const plan = resolveVaultLoginPlan('cursor');
    expect(plan).toEqual({
      kind: 'oauth',
      argv: ['cursor-agent', 'login'],
      bin: 'cursor-agent',
      env: { AGENT_CLI_CREDENTIAL_STORE: 'file', NO_OPEN_BROWSER: '1' },
    });
  });
});

describe('performVaultLogin — shipped command path', () => {
  it('executes the resolved argv for claude, codex, and grok', async () => {
    const seen: string[][] = [];
    const mock = io({
      exec: async (command) => {
        seen.push(command);
        return { code: 0, stdout: '', stderr: '' };
      },
      which: async (bin) => `/usr/local/bin/${bin}`,
    });

    const claude = await performVaultLogin('claude', { vaultUser: 'alice', io: mock });
    const codex = await performVaultLogin('codex', { vaultUser: 'alice', io: mock });
    const grok = await performVaultLogin('grok', { vaultUser: 'alice', io: mock });

    expect(claude.argv).toEqual(['claude', 'auth', 'login']);
    expect(codex.argv).toEqual(['codex', 'login', '--device-auth']);
    expect(grok.argv).toEqual(['grok', 'login']);
    // exec receives the which-resolved absolute path, not the bare bin name
    // (per-user installs like ~/.local/bin are off the exec PATH).
    expect(seen).toEqual([
      ['/usr/local/bin/claude', 'auth', 'login'],
      ['/usr/local/bin/codex', 'login', '--device-auth'],
      ['/usr/local/bin/grok', 'login'],
    ]);
    expect([claude.code, codex.code, grok.code]).toEqual([0, 0, 0]);
  });

  it('execs cursor-agent by absolute path when it lives in ~/.local/bin', async () => {
    const seen: string[][] = [];
    const mock = io({
      exec: async (command) => {
        seen.push(command);
        return { code: 0, stdout: '', stderr: '' };
      },
      which: async () => '/home/work/.local/bin/cursor-agent',
    });

    const res = await performVaultLogin('cursor', { vaultUser: 'work', io: mock });
    expect(res.code).toBe(0);
    expect(seen).toEqual([['/home/work/.local/bin/cursor-agent', 'login']]);
  });

  it('does not exec a zai/glm binary; uses the API-key adapter path', async () => {
    const execs: string[][] = [];
    let loginArgs: [string, string] | undefined;
    const mock = io({
      exec: async (command) => {
        execs.push(command);
        return { code: 127, stdout: '', stderr: 'not found' };
      },
      loginApiToken: async (provider, name) => {
        loginArgs = [provider, name];
      },
    });
    const zai = await performVaultLogin('zai', { name: 'personal.zai', io: mock });
    const glm = await performVaultLogin('glm', { name: 'work.zai', io: mock });
    expect(zai.skippedExec).toBe(true);
    expect(glm.skippedExec).toBe(true);
    expect(zai.code).not.toBe(127);
    expect(execs).toEqual([]);
    expect(loginArgs).toEqual(['zai', 'work.zai']);
  });

  it('passes plan env through to the in-vault exec', async () => {
    const seen: Array<{ command: string[]; env?: Record<string, string> }> = [];
    const mock = io({
      exec: async (command, opts) => {
        seen.push({ command, env: opts?.env as any });
        return { code: 0, stdout: '', stderr: '' };
      },
      which: async () => '/root/.local/bin/cursor-agent',
    });
    const res = await performVaultLogin('cursor', { vaultUser: 'caca', io: mock });
    expect(res.ok).toBe(true);
    expect(res.argv).toEqual(['cursor-agent', 'login']);
    expect(seen[0].env).toMatchObject({
      AGENT_CLI_CREDENTIAL_STORE: 'file',
      NO_OPEN_BROWSER: '1',
    });
  });

  it('points XDG_CONFIG_HOME at the vault user home (image leaks /root/.config)', async () => {
    const seen: Array<{ command: string[]; env?: Record<string, string> }> = [];
    const mock = io({
      exec: async (command, opts) => {
        seen.push({ command, env: opts?.env as any });
        return { code: 0, stdout: '', stderr: '' };
      },
      which: async () => '/home/work/.local/bin/cursor-agent',
    });
    await performVaultLogin('cursor', { vaultUser: 'work', io: mock });
    expect(seen[0].env).toMatchObject({
      HOME: '/home/work',
      XDG_CONFIG_HOME: '/home/work/.config',
    });
  });

  it('installs the harness as the vault user when the binary is missing', async () => {
    const ensured: Array<[string, string | undefined]> = [];
    const mock = io({
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      which: async () => null,
      ensure: async (backend, user) => {
        ensured.push([backend, user]);
        return { id: backend, bin: 'cursor-agent', skipped: false, path: '/home/caca/.local/bin/cursor-agent', installed: true };
      },
    });
    // which still misses after ensure in this mock (which always null) → missing-binary error,
    // but ensure must have been attempted as the vault user.
    const res = await performVaultLogin('cursor', { vaultUser: 'caca', io: mock });
    expect(ensured).toEqual([['cursor', 'caca']]);
    expect(res.code).toBe(1);
  });

  it('maps a missing login binary to a non-127 error instead of raw 127', async () => {
    const mock = io({
      exec: async () => ({ code: 127, stdout: '', stderr: 'sh: grok: not found' }),
      which: async () => null,
      ensure: async () => ({ id: 'grok', bin: 'grok', skipped: false, reason: 'binary-missing-no-recipe' }),
    });
    const result = await performVaultLogin('grok', { vaultUser: 'alice', io: mock });
    expect(result.ok).toBe(false);
    expect(result.code).not.toBe(127);
    expect(result.code).toBe(1);
    expect(result.error).toBe(missingBinaryError('grok'));
    expect(result.error).toMatch(/not installed|command not found/i);
  });

  it('wraps agy login in a watcher that exits once the token file is written', async () => {
    const seen: string[][] = [];
    const mock = io({
      exec: async (command) => {
        seen.push(command);
        return { code: 0, stdout: '', stderr: '' };
      },
      which: async () => '/home/pa/.local/bin/agy',
    });
    const res = await performVaultLogin('agy', { vaultUser: 'pa', io: mock });
    expect(res.ok).toBe(true);
    const argv = seen[0];
    expect(argv[0]).toBe('bash');
    expect(argv[1]).toBe('-c');
    // Watcher: snapshot mtime, background the TUI, kill once the cred file advances.
    expect(argv[2]).toContain('stat -c %Y "$cred"');
    expect(argv[2]).toContain('kill "$pid"');
    expect(argv[3]).toBe('asx-login');
    expect(argv[4]).toBe('.gemini/antigravity-cli/antigravity-oauth-token');
    expect(argv[5]).toBe('/home/pa/.local/bin/agy');
  });

  it('maps exec 127 after which succeeded (stale PATH) to the same missing-binary error', async () => {
    const mock = io({
      which: async () => '/usr/local/bin/claude',
      exec: async () => ({ code: 127, stdout: '', stderr: 'OCI runtime exec failed' }),
    });
    const result = await performVaultLogin('claude', { io: mock });
    expect(result.code).not.toBe(127);
    expect(result.error).toBe(missingBinaryError('claude'));
  });

  it('exposes a PATH that includes the image npm global bin', () => {
    expect(VAULT_LOGIN_PATH.split(':')).toContain('/usr/local/bin');
    expect(VAULT_LOGIN_PATH.split(':')).toContain('/opt/asx-harnesses/bin');
    expect(resolveHarnessRecipe('grok')).toMatchObject({ bin: 'grok', installer: 'grok-cli' });
  });

  it('looks up vault bins without a login shell that resets PATH', () => {
    const argv = vaultWhichArgv('claude');
    expect(argv[0]).toBe('bash');
    expect(argv[1]).toBe('-c');
    expect(argv[1]).not.toBe('-lc');
    expect(argv[2]).toContain(`${VAULT_HARNESS_PREFIX}/bin/claude`);
    expect(argv[2]).toContain('$HOME/.local/bin/claude');
  });
});

describe('performVaultLogin harness progress', () => {
  it('always ensure()s so install/present events can be reported', async () => {
    const events: string[] = [];
    let ensured = false;
    const mock = io({
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      which: async (bin) => `/opt/asx-harnesses/bin/${bin}`,
      ensure: async () => {
        ensured = true;
        return { id: 'claude', bin: 'claude', skipped: false, path: '/opt/asx-harnesses/bin/claude', installed: false };
      },
    });
    await performVaultLogin('claude', { vaultUser: 'alice', io: mock, onEnsure: (e) => events.push(e.type) });
    expect(ensured).toBe(true);
    // custom io.ensure is used as-is; reporter is for the default IO path
    expect(events).toEqual([]);
  });
});

describe('harness volume persistence (optional live docker)', () => {
  it('keeps /opt/asx-harnesses across docker restart', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    try {
      await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 4000 });
    } catch {
      return;
    }
    let status = '';
    try {
      const { stdout } = await execFileAsync('docker', ['inspect', '--format', '{{.State.Status}}', 'asx-vault'], { timeout: 4000 });
      status = stdout.trim();
    } catch {
      return;
    }
    if (status !== 'running') return;

    const { stdout: mounts } = await execFileAsync('docker', ['inspect', '--format', '{{json .Mounts}}', 'asx-vault'], { timeout: 4000 });
    expect(mounts).toContain('/opt/asx-harnesses');
    expect(mounts).toContain('asx-vault-harnesses');

    const marker = `/opt/asx-harnesses/.asx-persist-${Date.now()}`;
    const write = await execFileAsync('docker', ['exec', 'asx-vault', 'sh', '-c', `echo persist > ${marker}`], { timeout: 8000 });
    expect(write.stderr || '').toBe('');

    await execFileAsync('docker', ['restart', '-t', '2', 'asx-vault'], { timeout: 20_000 });
    for (let i = 0; i < 20; i++) {
      try {
        const { stdout } = await execFileAsync('docker', ['inspect', '--format', '{{.State.Running}}', 'asx-vault'], { timeout: 4000 });
        if (stdout.trim() === 'true') break;
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }

    const { stdout: cat } = await execFileAsync('docker', ['exec', 'asx-vault', 'cat', marker], { timeout: 8000 });
    expect(cat.trim()).toBe('persist');
    await execFileAsync('docker', ['exec', 'asx-vault', 'rm', '-f', marker], { timeout: 8000 }).catch(() => {});
  }, 30_000);
});

describe('vault PATH inside a running container (optional)', () => {
  it('command -v finds OAuth bins on the vault user PATH when Docker is up', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    try {
      await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 4000 });
    } catch {
      return;
    }
    let status = '';
    try {
      const { stdout } = await execFileAsync('docker', ['inspect', '--format', '{{.State.Status}}', 'asx-vault'], { timeout: 4000 });
      status = stdout.trim();
    } catch {
      return;
    }
    if (status !== 'running') return;

    const bins = ['claude', 'codex', 'grok'];
    for (const bin of bins) {
      const { stdout, stderr } = await execFileAsync('docker', [
        'exec', '-u', 'root', '-e', `PATH=${VAULT_LOGIN_PATH}`,
        'asx-vault', ...vaultWhichArgv(bin),
      ], { timeout: 8000 }).catch((e: any) => ({ stdout: e.stdout || '', stderr: e.stderr || '' }));
      const found = (stdout || '').trim();
      if (!found) {
        // Image may not have baked this harness; PATH itself must still include /usr/local/bin.
        const { stdout: pathOut } = await execFileAsync('docker', [
          'exec', '-u', 'root', '-e', `PATH=${VAULT_LOGIN_PATH}`,
          'asx-vault', 'bash', '-c', 'echo $PATH',
        ], { timeout: 8000 });
        expect(pathOut).toContain('/usr/local/bin');
        expect(pathOut).toContain(`${VAULT_HARNESS_PREFIX}/bin`);
      } else {
        expect(found.length).toBeGreaterThan(0);
      }
      void stderr;
    }
  });

  it('finds npm-installed harness bins as the vault user after install', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    try {
      await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 4000 });
    } catch {
      return;
    }
    let status = '';
    try {
      const { stdout } = await execFileAsync('docker', ['inspect', '--format', '{{.State.Status}}', 'asx-vault'], { timeout: 4000 });
      status = stdout.trim();
    } catch {
      return;
    }
    if (status !== 'running') return;

    for (const [bin, user] of [['claude', 'personal.claude'], ['codex', 'personal.codex']] as const) {
      const { stdout } = await execFileAsync('docker', [
        'exec', 'asx-vault', 'sh', '-c', `test -x ${VAULT_HARNESS_PREFIX}/bin/${bin} && echo yes || true`,
      ], { timeout: 8000 }).catch(() => ({ stdout: '' }));
      if (!stdout.includes('yes')) continue;
      const found = await defaultWhichInVault(bin, user);
      expect(found, `${bin} as ${user}`).toBe(`${VAULT_HARNESS_PREFIX}/bin/${bin}`);
    }
  });
});
