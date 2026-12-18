import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StatsDb } from './store/sqlite.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cli-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function cli(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, 'cli.ts'), ...args], {
    env: {
      ...process.env,
      ASX_HOME: home,
      HOME: path.join(home, 'user'),
      NO_COLOR: '1',
      PATH: home,
      TMUX: undefined,
      STY: undefined,
      TERM_PROGRAM: undefined,
      ITERM_SESSION_ID: undefined,
      LC_TERMINAL: undefined,
    },
    stdin: 'ignore',
  });
  return { status: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

function complete(...words: string[]) {
  const { status, out, err } = cli('__complete', ...words);
  expect(status).toBe(0);
  expect(err).toBe('');
  return out ? out.split('\n') : [];
}

function seedAccounts() {
  fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({
    active: { codex: 'work' },
    accounts: [
      { name: 'work', provider: 'codex', kind: 'native_profile', label: 'private label' },
      { name: 'other', provider: 'claude', kind: 'native_profile' },
      { name: 'disabled', provider: 'codex', kind: 'native_profile', disabled: true },
      { name: 'custom', provider: 'zai', kind: 'env_key', envConfig: { apiKey: 'hidden', targetHarness: 'codex' } },
    ].map((record) => ({ ...record, addedAt: '2026-01-01' })),
  }));
}

describe('CLI shortcuts and completion', () => {
  it('routes aliases to the original commands, including service subcommands', () => {
    for (const [alias, name] of Object.entries({ mv: 'rename', u: 'usage', stat: 'stats', st: 'status', svc: 'service' })) {
      const result = cli(alias, '--help');
      expect(result.status).toBe(0);
      expect(result.out).toContain(`Usage: asx ${name}|${alias}`);
    }
    expect(cli('svc', 'status', '--help').out).toContain('Show OS background service status');
    expect(cli('--help').out).toContain('sessions|ss');
  });

  it('offers commands, nested commands, aliases, options and only valid option values', () => {
    expect(complete()).toEqual(expect.arrayContaining(['sessions', 'ss', 'search', 'svc', 'completion', 'cx']));
    expect(complete('svc')).toEqual(expect.arrayContaining(['start', 'stop', 'status']));
    expect(complete('ss', 'two words', '-p', 'codex')).toContain('--resume');
    expect(complete('search', '--provider')).toContain('grok');
    expect(complete('ss', '--')).toEqual([]);
    expect(complete('ss', '--json')).not.toContain('--resume');
    expect(complete('ss', '-r', '1')).not.toContain('--json');
    expect(complete('cx', 'work', 'exec')).toEqual([]);
    expect(complete('add', '--api-key')).toEqual([]);
    expect(complete('usage', 'live')).toContain('claude');
    expect(complete('p')).not.toContain('--auto');
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
  });

  it('limits desktop launch to enabled native Codex and Claude accounts', () => {
    seedAccounts();
    expect(complete('desktop').filter(v => !v.startsWith('-'))).toEqual(['work', 'other']);
    for (const name of ['disabled', 'custom', 'missing']) {
      expect(cli('desktop', name).status).toBe(1);
    }
  });

  it('only suggests appropriate account names, without creating a database or executing the command', () => {
    seedAccounts();
    expect(complete('cx').filter((v) => !v.startsWith('-'))).toEqual(['work', 'custom']);
    expect(complete('ss', '--to')).toEqual(['work', 'other', 'custom']);
    expect(complete('ss', '--provider', 'codex', '-a')).toEqual(['work', 'disabled']);
    expect(complete('use', 'claude').filter((v) => !v.startsWith('-'))).toEqual(['other']);
    expect(complete('rm', 'work')).not.toContain('work');
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
    expect(complete('rm')).toContain('work');
    fs.writeFileSync(path.join(home, 'accounts.json'), '{');
    expect(complete('ss', '-a')).toEqual([]);
  });

  it('generates scripts for each advertised shell', () => {
    for (const shell of ['bash', 'zsh', 'fish']) {
      expect(cli('completion', shell).out).toContain('asx __complete');
    }
    expect(cli('completion', 'unknown').status).toBe(1);
  });

  it('preserves filters, body matches and JSON through ss and search, and resolves old IDs', () => {
    seedAccounts();
    const db = new StatsDb(path.join(home, 'stats.sqlite'));
    const record = {
      accountName: 'work', sessionId: 'old-id', provider: 'codex', cwd: home, projectName: 'demo',
      title: 'title', firstPrompt: 'start', startedAt: 1, updatedAt: 1, messageCount: 1, filePath: '',
    };
    db.db.transaction(() => {
      db.upsertSession(record, 'original content');
      db.upsertSession(record, 'unique phrase only in the body');
      db.upsertSession(record, 'another unique phrase');
      for (let i = 0; i < 205; i++) {
        db.upsertSession({ ...record, sessionId: 'recent-' + i, updatedAt: i + 2 }, 'more content');
      }
    })();
    db.close();
    const args = ['unique', 'phr', '-a', 'work', '-p', 'codex', '--project', 'dem', '--json'];
    const result = cli('sessions', ...args);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject([{ sessionId: 'old-id', messageCount: 3 }]);
    expect(result.out).toContain('[unique]');
    const across = cli('ss', 'original', 'unique', '--json');
    expect(JSON.parse(across.out)).toMatchObject([{ sessionId: 'old-id' }]);
    expect(cli('ss', 'original', 'more', '--json').out).toBe('[]');
    for (const alias of ['ss', 'search']) expect(cli(alias, ...args)).toEqual(result);
    expect(cli('ss', 'unique', '-p', 'claude', '--json').out).toBe('[]');
    expect(cli('ss', '-r', 'recent-').err).toContain('Multiple sessions');
    expect(cli('ss', '-r', 'missing').status).toBe(1);
    expect(cli('ss', '--to', 'work').err).toContain('needs --resume');
    expect(cli('ss', '-n', '0').status).toBe(1);
    fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\necho "$@"\n', { mode: 0o700 });
    expect(cli('ss', '-r', 'old-id').out).toContain('resume old-id');
    expect(cli('ss', 'unique', '-a', 'work', '-r', 'old-').out).toContain('resume old-id');
    expect(cli('ss', '-r', 'recent-1').out).toContain('resume recent-1');
  });
});

describe('usage commands', () => {
  function seedUsage() {
    seedAccounts();
    const db = new StatsDb(path.join(home, 'stats.sqlite'));
    const window = { usedPct: 25, resetsAt: null, windowStart: null, fetchedAt: Date.now() - 1000 };
    db.replaceQuotas('work', 'codex', ['5h', '7d', 'credits $20'].map((windowLabel) => ({ ...window, windowLabel })));
    db.replaceQuotas('other', 'claude', [{ ...window, windowLabel: '5h' }]);
    db.close();
  }

  it('completes nested usage aliases and typed values without starting services', () => {
    seedAccounts();
    expect(complete()).toContain('restart');
    expect(complete('u')).toEqual(expect.arrayContaining(['c', 'chart', 'h', 'history', 'live', 'l', 'cx', 'work']));
    expect(complete('u', 'c', 'cx')).toContain('--live');
    expect(complete('u', 'c', '--window')).toContain('7d');
    expect(complete('u', 'h', '-p', 'cl', '-a')).toEqual(['other']);
    expect(complete('u', 'h', '-p', 'cl,cx', '-a')).toEqual(expect.arrayContaining(['other', 'work']));
    expect(complete('u', '-a', 'work')).toContain('--account');
    expect(complete('u', 'work')).toContain('other');
    expect(complete('u', 'work')).not.toContain('work');
    expect(complete('u', 'work', 'h')).not.toContain('--legacy-db');
    expect(complete('u', 'cx,cl')).not.toContain('cx');
    expect(complete('u', 'cx,cl')).not.toContain('cl');
    expect(complete('u', '-a', 'work', '-a')).not.toContain('work');
    expect(complete('u', 'c', '--to')).toEqual([]);
    expect(complete('u', '--full')).not.toContain('--compact');
    expect(complete('u', 'c', '-l')).not.toContain('--legacy-db');
    const offline = complete('u', 'c', '--legacy-db', 'archive');
    for (const flag of ['--refresh', '--force', '--live']) expect(offline).not.toContain(flag);
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
  });

  it('keeps snapshots and chart aliases non-interactive in a pipe', () => {
    seedUsage();
    for (const command of ['usage', 'u']) {
      const table = cli(command, 'work');
      expect(table.status).toBe(0);
      expect(table.out).toStartWith('┌');
      expect(table.out).not.toContain('\x1b');
      expect(table.out).toMatch(/Account.*Provider.*Usage/);
      expect(table.out).toContain('█████' + '░'.repeat(15));
      expect(table.out).toContain('credits');
      expect(table.out).toContain('$20');
      expect(table.out).not.toContain(' vs ');
    }
    const compact = cli('u', 'work', '--compact');
    expect(compact.status).toBe(0);
    expect(compact.out).toMatch(/work.*5h.*7d/);
    expect(compact.out).not.toContain('credits');
    expect(cli('u', 'work', '--full').out).toContain('$20');
    expect(cli('u', 'cx').out).not.toContain('other');
    expect(cli('u', 'cl', '--json').out).toContain('other');
    for (const args of [['u', 'c'], ['u', 'c', '--live'], ['usage', 'chart', '-l'],
      ['u', '-l'], ['u', 'l'], ['usage', 'live'], ['u', '--live']]) {
      const r = cli(...args);
      expect(r.status).toBe(0);
      expect(r.out).not.toContain('\x1b');
      expect(r.out).toContain('work 25.0%(7d)');
      expect(r.out).toContain('other 25.0%(5h)');
    }
    expect(cli('u', 'live', '-i', '5', '--no-chart').out).not.toContain('work 25.0%(7d)');
    expect(cli('u', 'live', '-i', '5', '--no-chart').out).not.toContain('usage %');
    expect(JSON.parse(cli('u', 'c', 'cx', '-l', '--json').out)).toMatchObject([{ account: 'work', label: '7d' }]);
    expect(JSON.parse(cli('u', 'h', 'work', '-w', '5h', '--from', '7d', '-n', '1', '--json').out))
      .toMatchObject([{ account: 'work', label: '5h', pct: 25 }]);
    expect(cli('u', 'c', 'no-such-account').status).toBe(1);
    expect(cli('u', 'h', '--from', '1h', '--to', '2h').status).toBe(1);
    expect(cli('u', 'c', '--height', 'huge').status).toBe(1);

    // Multi-account, repeated/comma options, and prefix/partial/glob matching
    for (const args of [
      ['u', 'work', 'other'],
      ['u', 'work,other'],
      ['u', '-a', 'work', '-a', 'other'],
      ['u', '-a', 'work,other'],
      ['u', 'wo', 'ot'],
      ['u', '-a', 'w*,*th*'],
    ]) {
      const r = cli(...args, '--json');
      expect(r.status).toBe(0);
      const names = JSON.parse(r.out).map((row: any) => row.accountName).sort();
      expect(names).toEqual(['other', 'work']);
    }
    for (const args of [['u', '-p', 'cx,cl'], ['u', '-p', 'cx', '-p', 'cl'], ['u', 'cx', 'cl']]) {
      const r = cli(...args, '--json');
      expect(r.status).toBe(0);
      const names = JSON.parse(r.out).map((row: any) => row.accountName).sort();
      expect(names).toEqual(['disabled', 'other', 'work']);
    }
    expect(JSON.parse(cli('u', 'c', '-a', 'wo', '-a', 'th', '--json').out).map((s: any) => s.account)).toEqual(['other', 'work']);
    expect(JSON.parse(cli('u', 'c', '-p', 'cx', '-a', 'wo', '--json').out).map((s: any) => s.account)).toEqual(['work']);
    expect(cli('u', 'c', '--image').out).toStartWith('\x1b_Ga=T,f=100,');
    expect(cli('u', 'c', '--image', '--no-values').out).toStartWith('\x1b_Ga=T,f=100,');
    expect(cli('u', 'c', '--no-image').out).toContain('work 25.0%(7d)');
    expect(cli('u', 'c', '--no-image', '--estimate').out).toContain('[est: linear]');
    expect(cli('u', 'c', '--no-image', '--estimate', 'work').out).toContain('[est: work 10-19]');
    expect(cli('u', 'c', '--no-image', '--estimate', 'simple').out).toContain('[est: simple]');
    expect(cli('u', 'c', '--no-image', '--estimate', 'text').out).toContain('[est: text]');
    // Bare --estimate before positional target or subcommand must not swallow them
    expect(cli('u', 'c', '--no-image', '--estimate', 'other').out).toContain('other 25.0%(5h)');
    expect(cli('u', '--estimate', 'c', '--no-image').out).toContain('[est: linear]');
    expect(cli('u', 'c', '--estimate=bogus').status).toBe(1);
    const estComp = complete('u', 'c', '--estimate');
    expect(estComp).toContain('linear');
    expect(estComp).toContain('work');
    expect(estComp).toContain('simple');
    expect(estComp).toContain('text');
    expect(estComp).toContain('--from');
    expect(complete('u', 'c', '--json')).not.toContain('--estimate');
    expect(JSON.parse(cli('u', 'cl', 'work', '--json').out).map((row: any) => row.accountName).sort()).toEqual(['other', 'work']);
    expect(JSON.parse(cli('u', '-p', 'cx', 'c', '-p', 'cl', '--json').out).map((s: any) => s.account)).toEqual(['other', 'work']);
    const excluded = cli('u', '-p', 'cl', '-a', 'work');
    expect(excluded.status).toBe(1);
    expect(excluded.err).toContain('in provider claude');
    for (const bad of [['u', '-a', ''], ['u', '-a', ','], ['u', '-p', ','], ['u', ',']]) {
      expect(cli(...bad).status).toBe(1);
    }
  });

  it('reads the original v1 usage_history schema without migrating unrelated tables', () => {
    const legacy = path.join(home, 'legacy.sqlite');
    const db = new Database(legacy);
    db.exec("CREATE TABLE requests (account TEXT); CREATE TABLE usage_history(id INTEGER PRIMARY KEY, ts INTEGER, account TEXT, provider TEXT, label TEXT, used REAL, limit_value REAL, pct REAL, resets_at TEXT)");
    const ts = Date.now();
    db.query("INSERT INTO usage_history VALUES(1, ?, 'old', 'codex', '7d', 1, 4, 25, NULL)").run(ts);
    db.query("INSERT INTO usage_history VALUES(2, ?, 'old-2', 'codex', '5h', 2, 4, 50, NULL)").run(ts);
    db.close();
    const before = fs.readFileSync(legacy);
    expect(cli('u', 'h', 'old', '--legacy-db', legacy).out).toContain('25.0%');
    expect(cli('u', 'h', 'old', '-w', '5h', '--legacy-db', legacy).out).not.toContain('old-2');
    expect(cli('u', 'h', 'o*', '--legacy-db', legacy).out).toContain('50.0%');
    expect(cli('u', '-l', 'h', '--legacy-db', legacy).status).toBe(0);
    expect(cli('u', 'c', '--legacy-db', legacy).out).toContain('old 25.0%(7d)');
    expect(cli('u', 'c', '--legacy-db', legacy, '-r').status).toBe(1);
    expect(fs.readFileSync(legacy)).toEqual(before);
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
  });
});
