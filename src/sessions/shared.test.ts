import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let root: string;
const file = (...parts: string[]) => path.join(root, ...parts);
const profile = (name: string) => file('.asx/profiles/codex', name);
const uuid = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000';
const transcript = 'sessions/2026/01/01/rollout-' + uuid + '.jsonl';

function write(name: string, text: string) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, text, { mode: 0o700 });
}

function cli(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, path.join(import.meta.dir, '../cli.ts'), ...args], {
    env: { HOME: root, ASX_HOME: file('.asx'), PATH: root, NO_COLOR: '1', CODEX_SQLITE_HOME: file('wrong') },
    stdin: 'ignore', cwd: root,
  });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
}

function ok(...args: string[]) {
  const result = cli(...args);
  expect(result.err).toBe('');
  expect(result.code).toBe(0);
  return result.out;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-sessions-'));
  const accounts = ['alpha', 'beta', 'private'].map(name => ({ name, provider: 'codex', kind: 'native_profile', addedAt: '2026-01-01' }));
  write(file('.asx/accounts.json'), JSON.stringify({ accounts }));
  for (const { name } of accounts) write(path.join(profile(name), 'auth.json'), name);
  write(file('codex'), '#!/bin/sh\necho "$CODEX_HOME|$CODEX_SQLITE_HOME|$*"\n');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('indexes default homes without recording duplicate usage, and forgets them on opt-out', () => {
  const claude = file('.claude/projects/demo/demo.jsonl');
  write(claude, JSON.stringify({ type: 'assistant', message: { model: 'claude-test', id: 'x',
    content: 'searchableClaude', usage: { input_tokens: 5 } } }) + '\n');
  write(file('.grok/agent-host/sessions/abc/meta.json'), JSON.stringify({ workspacePaths: [root] }));
  write(file('.grok/agent-host/projects/demo/agent-transcripts/abc/abc.jsonl'),
    JSON.stringify({ role: 'user', message: { content: 'searchableGrok' } }) + '\n');
  write(file('.gemini/antigravity-cli/brain/sample/.system_generated/logs/transcript_full.jsonl'),
    JSON.stringify({ type: 'USER_INPUT', content: 'searchableAgy', thinking: 'nonpublic' }) + '\n');
  write(file('.gemini/tmp/test/chats/sample.json'), JSON.stringify({ sessionId: 'abc', messages: [
    { type: 'user', content: 'searchableGemini' },
  ] }));
  const result = JSON.parse(ok('sessions', 'searchable', '--json'));
  expect(result.map((r: any) => r.accountName).sort()).toEqual(['system:agy','system:claude','system:gemini','system:grok']);
  expect(ok('ss', 'nonpublic', '--json')).toBe('[]');
  expect(JSON.parse(ok('search', '-a', 'system:claude', '--json'))[0].messageCount).toBe(1);
  const db = new Database(file('.asx/stats.sqlite'), { readonly: true });
  try {
    expect(db.query('SELECT count(*) n FROM requests').get()).toEqual({ n: 0 });
    expect(ok('config', 'system-sessions', 'off')).toBe('off');
    expect(ok('ss', '--json')).toBe('[]');
    for (const table of ['sessions', 'session_search', 'transcript_cursors']) {
      expect(db.query('SELECT count(*) n FROM ' + table).get()).toEqual({ n: 0 });
    }
    expect(fs.existsSync(claude)).toBe(true);
    ok('config', 'system-sessions', 'on');
    expect(JSON.parse(ok('ss', '--json'))).toHaveLength(4);
  } finally { db.close(); }
});

it('preserves isolated histories and resumes shared Codex sessions with one file and distinct credentials', () => {
  const shared = file('.codex', transcript);
  const privateFile = path.join(profile('alpha'), 'sessions/private.jsonl');
  const line = (text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text }] } }) + '\n';
  write(shared, line('sharedPrompt'));
  write(privateFile, line('privatePrompt'));
  expect(ok('config', 'sessions')).toBe('isolated');
  expect(ok('ss', '-r', uuid)).toBe(file('.codex') + '||resume ' + uuid);
  expect(cli('ss', '-r', uuid, '--to', 'private').code).toBe(1);
  const homes: string[] = [];
  for (const name of ['alpha', 'beta']) {
    expect(ok('config', 'sessions', 'shared', '-a', name)).toBe('shared');
    const [home, sql, args] = ok('ss', '-r', uuid, '--to', name).split('|');
    expect(sql).toBe('');
    expect(ok('codex', name, 'logout')).toBe(profile(name) + '||logout');
    expect(ok('codex', name, 'login')).toBe(profile(name) + '||login');
    expect(args).toBe('resume ' + uuid);
    expect(fs.readFileSync(path.join(home!, 'auth.json'), 'utf8')).toBe(name);
    expect(fs.realpathSync(path.join(home!, transcript))).toBe(fs.realpathSync(shared));
    expect(fs.realpathSync(path.join(home!, 'thread-writer-locks'))).toBe(fs.realpathSync(file('.codex/thread-writer-locks')));
    expect(fs.readlinkSync(path.join(home!, 'state_5.sqlite'))).toBe(file('.codex/state_5.sqlite'));
    expect(ok('codex', name, 'resume', uuid)).toBe(home + '||resume ' + uuid);
    homes.push(home!);
  }
  expect(homes[0]).not.toBe(homes[1]);
  expect(cli('ss', '-r', 'private', '--to', 'beta').code).toBe(1);
  expect(ok('ss', '-r', 'private')).toBe(profile('alpha') + '||resume private');
  expect(JSON.parse(ok('ss', 'sharedPrompt', '--json'))).toHaveLength(1);
  expect(fs.existsSync(path.join(profile('beta'), transcript))).toBe(false);
  expect(ok('config', 'sessions', 'isolated', '-a', 'alpha')).toBe('isolated');
  expect(ok('config', 'sessions', 'shared')).toBe('shared');
  expect(ok('codex', 'alpha')).toBe(profile('alpha') + '||');
  expect(ok('config', 'sessions', 'inherit', '-a', 'alpha')).toBe('shared');
  expect(ok('codex', 'alpha')).toBe(homes[0] + '||');
  write(path.join(profile('beta'), transcript), line('otherHistory'));
  expect(JSON.parse(ok('ss', 'sharedPrompt', '--json'))[0].accountName).toBe('system:codex');
  expect(cli('ss', '-r', uuid, '--to', 'beta').err).toContain('Multiple sessions');
  expect(ok('ss', '-a', 'system:codex', '-r', uuid, '--to', 'beta')).toBe(homes[1] + '||resume ' + uuid);
  expect(fs.readFileSync(privateFile, 'utf8')).toBe(line('privatePrompt'));
  expect(fs.readFileSync(shared, 'utf8')).toBe(line('sharedPrompt'));
  fs.unlinkSync(path.join(homes[0]!, 'auth.json'));
  expect(cli('codex', 'alpha').err).toContain('authentication was unlinked');
  expect(ok('codex', 'alpha', 'logout')).toBe(profile('alpha') + '||logout');
});

it('searches paginated Codex messages without a rollout and excludes tools and archived threads', () => {
  fs.mkdirSync(file('.codex'));
  const state = new Database(file('.codex/state_5.sqlite'));
  const history = new Database(file('.codex/thread_history_1.sqlite'));
  try {
    state.exec(`CREATE TABLE threads (id,cwd,title,first_user_message,archived,source,created_at_ms,created_at,updated_at_ms,updated_at,history_mode);
      INSERT INTO threads VALUES ('tid','/tmp/project','title','hello',0,'cli',100,0,200,0,'paginated')`);
    history.exec(`CREATE TABLE thread_items(thread_id,item_json,item_type,rollout_ordinal);
      INSERT INTO thread_items VALUES ('tid','{"type":"userMessage","content":[{"type":"text","text":"needle"}]}','userMessage',1),
      ('tid','{"type":"commandExecution","text":"hidden"}','commandExecution',2)`);
    expect(JSON.parse(ok('ss', 'needle', '--json'))[0]).toMatchObject({ accountName: 'system:codex', sessionId: 'tid' });
    expect(ok('ss', 'hidden', '--json')).toBe('[]');
    history.exec(`INSERT INTO thread_items VALUES ('tid','{"type":"agentMessage","text":"answer"}','agentMessage',3)`);
    state.exec('UPDATE threads SET updated_at_ms=300');
    expect(JSON.parse(ok('ss', 'answer', '--json'))[0].messageCount).toBe(2);
    state.exec('UPDATE threads SET archived=1');
    expect(ok('ss', 'needle', '--json')).toBe('[]');
    state.exec('UPDATE threads SET archived=0');
  } finally { history.close(); state.close(); }
  for (const name of ['state_5.sqlite', 'thread_history_1.sqlite']) {
    fs.renameSync(file('.codex', name), path.join(profile('alpha'), name));
  }
  expect(JSON.parse(ok('ss', 'answer', '--json'))[0].accountName).toBe('alpha');
  expect(cli('ss', '-r', 'tid', '--to', 'beta').code).toBe(1);
  const privateState = new Database(path.join(profile('alpha'), 'state_5.sqlite'));
  try {
    privateState.exec(`INSERT INTO threads VALUES ('${uuid}','/tmp','old','prompt',0,'cli',100,0,200,0,'paginated')`);
    write(path.join(profile('alpha'), transcript), JSON.stringify({ type: 'response_item', payload: {
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'archivetest' }],
    } }) + '\n');
    expect(JSON.parse(ok('ss', 'archivetest', '--json'))).toHaveLength(1);
    privateState.exec('UPDATE threads SET archived=1');
    expect(ok('ss', 'archivetest', '--json')).toBe('[]');
    privateState.exec('UPDATE threads SET archived=0');
    expect(JSON.parse(ok('ss', 'archivetest', '--json'))).toHaveLength(1);
  } finally { privateState.close(); }
});

it('blocks system AGY resume while the live slot is changing', () => {
  write(file('.gemini/antigravity-cli/brain/sample/.system_generated/logs/transcript_full.jsonl'),
    JSON.stringify({ type: 'USER_INPUT', content: 'slotTest' }) + '\n');
  write(file('agy'), '#!/bin/sh\necho launched\n');
  const lock = file('.gemini/antigravity-cli/.asx-slot.lock');
  const args = ['ss', '-a', 'system:agy', '-r', '1'];
  fs.mkdirSync(lock);
  expect(cli(...args).err).toContain('Timed out acquiring lock');
  fs.rmdirSync(lock);
  expect(ok(...args)).toBe('launched');
});
