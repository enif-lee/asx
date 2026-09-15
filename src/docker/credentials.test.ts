import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readVaultCredential, writeVaultCredential, getProviderCredPath } from './credentials.js';

const envKeys = ['ASX_IN_CONTAINER', 'ASX_VAULT_HOME_ROOT'] as const;
const saved: Record<string, string | undefined> = {};

function snapshotEnv() {
  for (const k of envKeys) saved[k] = process.env[k];
}

function restoreEnv() {
  for (const k of envKeys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

describe('in-container vault credential files', () => {
  let tmp = '';

  afterEach(() => {
    restoreEnv();
    if (tmp) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  });

  it('writes and reads via local fs when inside the vault (no docker exec)', async () => {
    snapshotEnv();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-vault-cred-'));
    process.env.ASX_IN_CONTAINER = '1';
    process.env.ASX_VAULT_HOME_ROOT = tmp;

    const payload = JSON.stringify({ tokens: { access_token: 'rotated-token' } });
    await writeVaultCredential('alice', 'codex', payload);

    const filePath = getProviderCredPath('alice', 'codex');
    expect(filePath.startsWith(tmp)).toBe(true);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(payload);

    const roundTrip = await readVaultCredential('alice', 'codex');
    expect(roundTrip).toBe(payload);
  });

  it('prefers the real Claude OAuth file over CLI state', async () => {
    snapshotEnv();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-vault-cred-'));
    process.env.ASX_IN_CONTAINER = '1';
    process.env.ASX_VAULT_HOME_ROOT = tmp;

    const oauth = JSON.stringify({ claudeAiOauth: { accessToken: 'tok' } });
    fs.mkdirSync(path.join(tmp, 'carol', '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'carol', '.claude', '.credentials.json'), oauth);
    fs.writeFileSync(path.join(tmp, 'carol', '.claude.json'), JSON.stringify({ oauthAccount: {} }));

    expect(await readVaultCredential('carol', 'claude')).toBe(oauth);
  });

  it('writes refreshed Claude creds to .claude/.credentials.json (the file reads prefer)', async () => {
    snapshotEnv();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-vault-cred-'));
    process.env.ASX_IN_CONTAINER = '1';
    process.env.ASX_VAULT_HOME_ROOT = tmp;

    // Existing login: OAuth in .credentials.json + separate CLI state file.
    fs.mkdirSync(path.join(tmp, 'erin', '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'erin', '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'rt-old' } }),
    );
    const cliState = JSON.stringify({ oauthAccount: {}, hasCompletedOnboarding: true });
    fs.writeFileSync(path.join(tmp, 'erin', '.claude.json'), cliState);

    const rotated = JSON.stringify({ claudeAiOauth: { accessToken: 'new', refreshToken: 'rt-new' } });
    await writeVaultCredential('erin', 'claude', rotated);

    // Read-back must return the rotated credential, and CLI state stays intact.
    expect(await readVaultCredential('erin', 'claude')).toBe(rotated);
    expect(fs.readFileSync(path.join(tmp, 'erin', '.claude.json'), 'utf8')).toBe(cliState);
  });

  it('falls back to Claude CLI state when no OAuth file exists', async () => {
    snapshotEnv();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-vault-cred-'));
    process.env.ASX_IN_CONTAINER = '1';
    process.env.ASX_VAULT_HOME_ROOT = tmp;

    fs.mkdirSync(path.join(tmp, 'dave'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'dave', '.claude.json'), JSON.stringify({ oauthAccount: {} }));

    expect(await readVaultCredential('dave', 'claude')).toBe(JSON.stringify({ oauthAccount: {} }));
  });

  it('stores cursor CLI auth under ~/.config/cursor/auth.json in the vault', () => {
    snapshotEnv();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-vault-cred-'));
    process.env.ASX_IN_CONTAINER = '1';
    process.env.ASX_VAULT_HOME_ROOT = tmp;
    expect(getProviderCredPath('bob', 'cursor')).toBe(path.join(tmp, 'bob', '.config', 'cursor', 'auth.json'));
  });

  it('stores devin CLI credentials under ~/.local/share/devin/credentials.toml in the vault', () => {
    snapshotEnv();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-vault-cred-'));
    process.env.ASX_IN_CONTAINER = '1';
    process.env.ASX_VAULT_HOME_ROOT = tmp;
    expect(getProviderCredPath('bob', 'devin')).toBe(path.join(tmp, 'bob', '.local', 'share', 'devin', 'credentials.toml'));
  });
});
