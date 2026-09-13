import { describe, it, expect } from 'vitest';
import {
  ensureHarness,
  ensureOAuthHarnesses,
  oauthHarnessIds,
  shouldEnsureHarness,
  resolveHarnessRecipe,
  type HarnessIO,
} from './harness-install.js';

describe('harness install policy', () => {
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
  });

  it('does not install zai or other API-token backends as harnesses', () => {
    expect(shouldEnsureHarness('zai')).toBe(false);
    expect(resolveHarnessRecipe('zai')?.kind).toBe('api-token');
    expect(oauthHarnessIds()).not.toContain('zai');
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
    const io: HarnessIO = {
      which: async (bin) => {
        calls.push(`which:${bin}`);
        return null;
      },
      npmInstall: async (pkg) => {
        calls.push(`npm:${pkg}`);
      },
      installCursorCli: async () => {
        calls.push('cursor-cli');
      },
    };
    const result = await ensureHarness('cursor', io);
    expect(result.skipped).toBe(false);
    expect(result.installed).toBe(true);
    expect(calls).toEqual(['which:cursor-agent', 'cursor-cli', 'which:cursor-agent']);
  });

  it('installs devin via the official CLI installer when missing', async () => {
    const calls: string[] = [];
    const io: HarnessIO = {
      which: async (bin) => {
        calls.push(`which:${bin}`);
        return null;
      },
      npmInstall: async (pkg) => {
        calls.push(`npm:${pkg}`);
      },
      installDevinCli: async () => {
        calls.push('devin-cli');
      },
    };
    const result = await ensureHarness('devin', io);
    expect(result.skipped).toBe(false);
    expect(result.installed).toBe(true);
    expect(calls).toEqual(['which:devin', 'devin-cli', 'which:devin']);
  });

  it('installs grok and agy via their official CLI installers when missing', async () => {
    for (const [id, bin, key] of [['grok', 'grok', 'installGrokCli'], ['agy', 'agy', 'installAgyCli']] as const) {
      const calls: string[] = [];
      const io: HarnessIO = {
        which: async (b) => {
          calls.push(`which:${b}`);
          return null;
        },
        npmInstall: async (pkg) => {
          calls.push(`npm:${pkg}`);
        },
        [key]: async () => {
          calls.push(key);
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
    const io: HarnessIO = {
      which: async (bin) => {
        calls.push(`which:${bin}`);
        return null;
      },
      npmInstall: async (pkg) => {
        calls.push(`npm:${pkg}`);
      },
    };
    const result = await ensureHarness('pi', io);
    expect(result.skipped).toBe(false);
    expect(result.installed).toBe(true);
    expect(calls).toEqual(['which:pi', 'npm:@earendil-works/pi-coding-agent', 'which:pi']);
  });
});
