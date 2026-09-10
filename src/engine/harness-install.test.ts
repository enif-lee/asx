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
  it('treats claude, codex, grok, agy, and pi as OAuth ensure-targets', () => {
    expect(oauthHarnessIds()).toEqual(['claude', 'codex', 'grok', 'agy', 'pi']);
    for (const id of oauthHarnessIds()) {
      expect(shouldEnsureHarness(id)).toBe(true);
      expect(resolveHarnessRecipe(id)?.kind).toBe('oauth');
    }
  });

  it('does not install zai or other API-token backends as harnesses', () => {
    expect(shouldEnsureHarness('zai')).toBe(false);
    expect(resolveHarnessRecipe('zai')?.kind).toBe('api-token');
    expect(shouldEnsureHarness('cursor')).toBe(false);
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
    expect(results.map((r) => r.id)).toEqual(['claude', 'codex', 'grok', 'agy', 'pi']);
    expect(results.every((r) => r.skipped === false)).toBe(true);
    expect(whichCalls).toEqual(['claude', 'codex', 'grok', 'agy', 'pi']);
    expect(whichCalls).not.toContain('zai');
    expect(npmCalls).toEqual([]);
  });
});
