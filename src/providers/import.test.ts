import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAccount, upsertAccount } from '../store/accounts.js';
import { getProfileDir } from '../store/paths.js';
import { importDiscoveredAccount, type DiscoveredHostAccount } from './import.js';

let tmpRoot: string;
const origAsxHome = process.env.ASX_HOME;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-v2-import-'));
  process.env.ASX_HOME = path.join(tmpRoot, 'asx-home');
});

afterEach(() => {
  if (origAsxHome === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = origAsxHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('asx import (default move & copy)', () => {
  it('moves Codex auth.json into ~/.asx/profiles and removes original file by default', () => {
    const fakeCodexDir = path.join(tmpRoot, 'host-codex');
    fs.mkdirSync(fakeCodexDir, { recursive: true });
    const srcAuth = path.join(fakeCodexDir, 'auth.json');
    const payload = JSON.stringify({ tokens: { access_token: 'tok-123', refresh_token: 'rt-123' } });
    fs.writeFileSync(srcAuth, payload, 'utf8');

    const item: DiscoveredHostAccount = {
      provider: 'codex',
      suggestedName: 'work.codex',
      email: 'work@example.com',
      sourceDesc: srcAuth,
      _payload: {
        rawCredential: payload,
        sourceFile: srcAuth,
        targetRelFile: 'auth.json',
      },
    };

    upsertAccount({ name: 'home', provider: 'claude', kind: 'native_profile', alias: 'hx' });
    expect(() => importDiscoveredAccount(item, { accountName: 'hx' })).toThrow(/alias/i);
    expect(fs.existsSync(getProfileDir('codex', 'hx'))).toBe(false);
    expect(fs.existsSync(srcAuth)).toBe(true);

    const res = importDiscoveredAccount(item); // move defaults to true
    expect(res.moved).toBe(true);
    expect(res.record.name).toBe('work.codex');
    expect(fs.existsSync(srcAuth)).toBe(false);

    const destAuth = path.join(getProfileDir('codex', 'work.codex'), 'auth.json');
    expect(fs.existsSync(destAuth)).toBe(true);
    expect(fs.readFileSync(destAuth, 'utf8')).toBe(payload);
    expect(getAccount('work.codex')?.identity?.email).toBe('work@example.com');
  });

  it('keeps original file when move=false (--copy)', () => {
    const fakeGrokDir = path.join(tmpRoot, 'host-grok');
    fs.mkdirSync(fakeGrokDir, { recursive: true });
    const srcAuth = path.join(fakeGrokDir, 'auth.json');
    fs.writeFileSync(srcAuth, '{"key":"grok-tok"}', 'utf8');

    const item: DiscoveredHostAccount = {
      provider: 'grok',
      suggestedName: 'my.grok',
      sourceDesc: srcAuth,
      _payload: {
        rawCredential: '{"key":"grok-tok"}',
        sourceFile: srcAuth,
        targetRelFile: 'auth.json',
      },
    };

    const res = importDiscoveredAccount(item, { move: false });
    expect(res.moved).toBe(false);
    expect(fs.existsSync(srcAuth)).toBe(true);
    expect(fs.existsSync(path.join(getProfileDir('grok', 'my.grok'), 'auth.json'))).toBe(true);
  });

  it('moves Claude oauthAccount out of .claude.json while preserving projects & mcpServers', () => {
    const fakeClaudeDir = path.join(tmpRoot, 'host-claude');
    fs.mkdirSync(fakeClaudeDir, { recursive: true });
    const srcCred = path.join(fakeClaudeDir, '.credentials.json');
    const srcCfg = path.join(tmpRoot, '.claude.json');
    const credJson = JSON.stringify({ claudeAiOauth: { accessToken: 'at-1', refreshToken: 'rt-1' } });
    fs.writeFileSync(srcCred, credJson, 'utf8');
    fs.writeFileSync(
      srcCfg,
      JSON.stringify({
        oauthAccount: { emailAddress: 'dev@example.com', accountUuid: 'acc-1' },
        mcpServers: { myServer: { command: 'node' } },
        projects: { '/work': { allowedTools: [] } },
      }),
      'utf8',
    );

    const item: DiscoveredHostAccount = {
      provider: 'claude',
      suggestedName: 'dev.claude',
      email: 'dev@example.com',
      accountUuid: 'acc-1',
      sourceDesc: srcCred,
      _payload: {
        rawCredential: credJson,
        oauthAccount: { emailAddress: 'dev@example.com', accountUuid: 'acc-1' },
        sourceFile: srcCred,
        claudeConfigPath: srcCfg,
      },
    };

    const res = importDiscoveredAccount(item, { move: true });
    expect(res.moved).toBe(true);
    expect(fs.existsSync(srcCred)).toBe(false);

    // Original .claude.json keeps non-auth sections intact
    const remainingCfg = JSON.parse(fs.readFileSync(srcCfg, 'utf8'));
    expect(remainingCfg.oauthAccount).toBeUndefined();
    expect(remainingCfg.mcpServers).toEqual({ myServer: { command: 'node' } });
    expect(remainingCfg.projects).toEqual({ '/work': { allowedTools: [] } });

    // Isolated profile received credentials and oauthAccount
    const destDir = getProfileDir('claude', 'dev.claude');
    expect(fs.existsSync(path.join(destDir, '.credentials.json'))).toBe(true);
    const destCfg = JSON.parse(fs.readFileSync(path.join(destDir, '.claude.json'), 'utf8'));
    expect(destCfg.oauthAccount.emailAddress).toBe('dev@example.com');
  });
});
