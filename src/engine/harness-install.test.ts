import { describe, it, expect } from 'vitest';
import {
  ensureHarness,
  ensureOAuthHarnesses,
  harnessBinDir,
  harnessPrefix,
  normalizeGrokBinaries,
  oauthHarnessIds,
  shouldEnsureHarness,
  resolveHarnessRecipe,
  type HarnessIO,
} from './harness-install.js';

describe('harness install policy', () => {
  it('points vault installs at ASX_HARNESS_PREFIX when set', () => {
    const prev = process.env.ASX_HARNESS_PREFIX;
    delete process.env.ASX_HARNESS_PREFIX;
    expect(harnessPrefix()).toBe('');
    expect(harnessBinDir()).toBe('/usr/local/bin');
    process.env.ASX_HARNESS_PREFIX = '/opt/asx-harnesses';
    expect(harnessPrefix()).toBe('/opt/asx-harnesses');
    expect(harnessBinDir()).toBe('/opt/asx-harnesses/bin');
    if (prev === undefined) delete process.env.ASX_HARNESS_PREFIX;
    else process.env.ASX_HARNESS_PREFIX = prev;
  });

  it('treats claude, codex, grok, agy, pi, cursor, and devin as OAuth ensure-targets', () => {
    expect(oauthHarnessIds()).toEqual(['claude', 'codex', 'grok', 'agy', 'pi', 'cursor', 'devin']);
    for (const id of oauthHarnessIds()) {
      expect(shouldEnsureHarness(id)).toBe(true);
      expect(resolveHarnessRecipe(id)?.kind).toBe('oauth');
    }
    expect(resolveHarnessRecipe('cursor')).toMatchObject({ bin: 'cursor-agent', installer: 'cursor-cli' });
    expect(resolveHarnessRecipe('devin')).toMatchObject({ bin: 'devin', installer: 'devin-cli' });
    expect(resolveHarnessRecipe('grok')).toMatchObject({ bin: 'grok', installer: 'grok-cli' });
    expect(resolveHarnessRecipe('agy')).toMatchObject({ bin: 'agy', installer: 'agy-cli' });
    expect(resolveHarnessRecipe('pi')).toMatchObject({ bin: 'pi', npmPackage: '@earendil-works/pi-coding-agent' });
    expect(resolveHarnessRecipe('claude')?.npmPackage).toBe('@anthropic-ai/claude-code');
    expect(resolveHarnessRecipe('codex')?.npmPackage).toBe('@openai/codex');
  });

  it('does not install zai or other API-token backends as harnesses', () => {
    expect(shouldEnsureHarness('zai')).toBe(false);
    expect(resolveHarnessRecipe('zai')?.kind).toBe('api-token');
    expect(oauthHarnessIds()).not.toContain('zai');
  });

  it('reports check/present when the binary already exists', async () => {
    const events: string[] = [];
    const io: HarnessIO = {
      which: async () => '/opt/asx-harnesses/bin/claude',
      npmInstall: async () => { throw new Error('should not install'); },
    };
    const result = await ensureHarness('claude', io, (e) => events.push(e.type));
    expect(result.installed).toBe(false);
    expect(result.path).toBe('/opt/asx-harnesses/bin/claude');
    expect(events).toEqual(['check', 'present']);
  });

  it('reports install/installed for a missing npm harness', async () => {
    const events: Array<{ type: string; detail?: string }> = [];
    let have = false;
    const io: HarnessIO = {
      which: async () => (have ? '/opt/asx-harnesses/bin/codex' : null),
      npmInstall: async () => { have = true; },
    };
    const result = await ensureHarness('codex', io, (e) => events.push({ type: e.type, detail: e.type === 'install' ? e.detail : undefined }));
    expect(result.installed).toBe(true);
    expect(events.map((e) => e.type)).toEqual(['check', 'install', 'installed']);
    expect(events[1].detail).toBe('@openai/codex');
  });

  it('ensureHarness skips zai without invoking which or npm', async () => {
    const calls: string[] = [];
    const io: HarnessIO = {
      which: async (bin) => {
        calls.push(`which:${bin}`);
        return `/usr/bin/${bin}`;
      },
      npmInstall: async (pkg) => {
        calls.push(`npm:${pkg}`);
      },
    };

    const result = await ensureHarness('zai', io);
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('api-token-backend');
    expect(calls).toEqual([]);
  });

  it('ensureOAuthHarnesses only walks OAuth ids and never zai', async () => {
    const whichCalls: string[] = [];
    const npmCalls: string[] = [];
    const io: HarnessIO = {
      which: async (bin) => {
        whichCalls.push(bin);
        return `/usr/local/bin/${bin}`;
      },
      npmInstall: async (pkg) => {
        npmCalls.push(pkg);
      },
    };

    const results = await ensureOAuthHarnesses(io);
    expect(results.map((r) => r.id)).toEqual(['claude', 'codex', 'grok', 'agy', 'pi', 'cursor', 'devin']);
    expect(results.every((r) => r.skipped === false)).toBe(true);
    expect(whichCalls).toEqual(['claude', 'codex', 'grok', 'agy', 'pi', 'cursor-agent', 'devin']);
    expect(whichCalls).not.toContain('zai');
    expect(npmCalls).toEqual([]);
  });

  it('installs cursor-agent via the official CLI installer when missing', async () => {
    const calls: string[] = [];
    let installed = false;
    const io: HarnessIO = {
      which: async (bin) => {
        calls.push(`which:${bin}`);
        return installed ? `/usr/local/bin/${bin}` : null;
      },
      npmInstall: async (pkg) => {
        calls.push(`npm:${pkg}`);
      },
      installCursorCli: async () => {
        calls.push('cursor-cli');
        installed = true;
      },
    };
    const result = await ensureHarness('cursor', io);
    expect(result.skipped).toBe(false);
    expect(result.installed).toBe(true);
    expect(calls).toEqual(['which:cursor-agent', 'cursor-cli', 'which:cursor-agent']);
  });

  it('installs devin via the official CLI installer when missing', async () => {
    const calls: string[] = [];
    let installed = false;
    const io: HarnessIO = {
      which: async (bin) => {
        calls.push(`which:${bin}`);
        return installed ? `/usr/local/bin/${bin}` : null;
      },
      npmInstall: async (pkg) => {
        calls.push(`npm:${pkg}`);
      },
      installDevinCli: async () => {
        calls.push('devin-cli');
        installed = true;
      },
    };
    const result = await ensureHarness('devin', io);
    expect(result.skipped).toBe(false);
    expect(result.installed).toBe(true);
    expect(calls).toEqual(['which:devin', 'devin-cli', 'which:devin']);
  });

  it('normalizes a grok symlink into a vault-user executable copy', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-grok-install-'));
    const artifact = path.join(tmp, 'grok-linux-test');
    const bin = path.join(tmp, 'bin', 'grok');
    const alias = path.join(tmp, 'bin', 'agent');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(artifact, '#!/bin/sh\necho grok\n', { mode: 0o755 });
    fs.symlinkSync(artifact, bin);
    await normalizeGrokBinaries(bin, alias);
    expect(fs.statSync(bin).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(bin, 'utf8')).toContain('echo grok');
    expect(fs.statSync(alias).isSymbolicLink()).toBe(false);
    expect(fs.statSync(bin).mode & 0o111).toBeTruthy();
    expect(fs.statSync(alias).mode & 0o111).toBeTruthy();
  });

  it('installs grok and agy via their official CLI installers when missing', async () => {
    for (const [id, bin, key] of [['grok', 'grok', 'installGrokCli'], ['agy', 'agy', 'installAgyCli']] as const) {
      const calls: string[] = [];
      let installed = false;
      const io: HarnessIO = {
        which: async (b) => {
          calls.push(`which:${b}`);
          return installed ? `/usr/local/bin/${b}` : null;
        },
        npmInstall: async (pkg) => {
          calls.push(`npm:${pkg}`);
        },
        [key]: async () => {
          calls.push(key);
          installed = true;
        },
      };
      const result = await ensureHarness(id, io);
      expect(result.skipped).toBe(false);
      expect(result.installed).toBe(true);
      expect(calls).toEqual([`which:${bin}`, key, `which:${bin}`]);
    }
  });

  it('installs pi via npm when missing', async () => {
    const calls: string[] = [];
    let installed = false;
    const io: HarnessIO = {
      which: async (bin) => {
        calls.push(`which:${bin}`);
        return installed ? `/usr/local/bin/${bin}` : null;
      },
      npmInstall: async (pkg) => {
        calls.push(`npm:${pkg}`);
        installed = true;
      },
    };
    const result = await ensureHarness('pi', io);
    expect(result.skipped).toBe(false);
    expect(result.installed).toBe(true);
    expect(calls).toEqual(['which:pi', 'npm:@earendil-works/pi-coding-agent', 'which:pi']);
  });

  it('fails when the installer exits 0 but leaves no binary on PATH', async () => {
    const events: string[] = [];
    const io: HarnessIO = {
      // which stays null even after the script "succeeds" — the masked
      // curl|bash failure mode (503 download piped into bash exits 0).
      which: async () => null,
      npmInstall: async () => { throw new Error('no npm for agy'); },
      runScript: async () => {},
    };
    await expect(ensureHarness('agy', io, (e) => events.push(e.type))).rejects.toThrow(/not on PATH/);
    expect(events).toEqual(['check', 'install', 'failed']);
  });

  it('installs cursor-agent from the install script when no dedicated installer IO exists', async () => {
    const scripts: string[] = [];
    let installed = false;
    const io: HarnessIO = {
      which: async () => (installed ? '/root/.local/bin/cursor-agent' : null),
      npmInstall: async () => { throw new Error('no npm for cursor'); },
      runScript: async (s) => { scripts.push(s); installed = true; },
    };
    const result = await ensureHarness('cursor', io);
    expect(result.skipped).toBe(false);
    expect(result.installed).toBe(true);
    expect(result.path).toBe('/root/.local/bin/cursor-agent');
    expect(scripts).toEqual(['curl https://cursor.com/install -fsS | bash']);
  });
});
