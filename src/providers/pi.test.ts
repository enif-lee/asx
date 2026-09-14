import { afterEach, describe, expect, it, vi } from 'vitest';
import { piAdapter, summarizeAuth } from './pi.js';
import { listAccounts, removeAccount } from '../storage/account-store.js';

const vaultWrites = vi.hoisted(() => [] as Array<{ user: string; provider: string; content: string }>);

vi.mock('../docker/credentials.js', () => ({
  readVaultCredential: vi.fn(async () => null),
  writeVaultCredential: vi.fn(async (user: string, provider: string, content: string) => {
    vaultWrites.push({ user, provider, content });
  }),
}));

describe('pi provider adapter', () => {
  afterEach(() => {
    for (const a of listAccounts().filter((x) => x.provider === 'pi')) {
      removeAccount('pi', a.name);
    }
    vaultWrites.length = 0;
    delete process.env.PI_AUTH_JSON;
  });

  it('summarizes auth.json providers and email', () => {
    expect(summarizeAuth(null)).toEqual({});
    expect(summarizeAuth(JSON.stringify({
      anthropic: { type: 'api_key', key: 'sk-test-anthropic' },
      openai: { type: 'api_key', key: 'sk-test-openai', email: 'pi@example.com' },
    }))).toEqual({ email: 'pi@example.com', label: 'anthropic+openai' });
  });

  it('login writes PI_AUTH_JSON straight to the vault, never the host', async () => {
    process.env.PI_AUTH_JSON = JSON.stringify({ openai: { type: 'api_key', key: 'sk', email: 'a@b.c' } });

    await piAdapter.login!('env.pi', undefined, 'env-pi');

    expect(vaultWrites).toHaveLength(1);
    expect(vaultWrites[0].user).toBe('env-pi');
    expect(JSON.parse(vaultWrites[0].content)).toEqual({ openai: { type: 'api_key', key: 'sk', email: 'a@b.c' } });
    const acc = listAccounts('pi').find((a) => a.name === 'env.pi');
    expect(acc).toBeDefined();
    expect(acc?.email).toBe('a@b.c');
  });

  it('login without PI_AUTH_JSON explains the vault-shell flow', async () => {
    await expect(piAdapter.login!('env.pi', undefined, 'env-pi')).rejects.toThrow(/vault shell/);
    expect(vaultWrites).toHaveLength(0);
  });

  it('login requires a vault user', async () => {
    process.env.PI_AUTH_JSON = JSON.stringify({ openai: { type: 'api_key', key: 'sk' } });
    await expect(piAdapter.login!('env.pi')).rejects.toThrow(/vault user/);
  });

  it('exposes no host snapshot APIs', () => {
    expect(piAdapter.loadCurrent).toBeUndefined();
    expect(piAdapter.getCurrentCredential).toBeUndefined();
    expect(piAdapter.getCurrentEmail).toBeUndefined();
    expect(piAdapter.clearCurrent).toBeUndefined();
    expect(piAdapter.getLoginCommand!()).toBeNull();
  });
});
