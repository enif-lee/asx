import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { upsertAccount } from '../store/accounts.js';
import { getProfileDir } from '../store/paths.js';
import type { SessionRecord } from '../store/sqlite.js';
import { claudeProjectDirName, decodeClaudeSession, encodeClaudeSession } from './claude.js';
import { decodeCodexSession, encodeCodexSession } from './codex.js';
import { decodeGrokSession, encodeGrokSession, grokSessionDirForTranscript } from './grok.js';
import { renderHandoff } from './handoff.js';
import { eventSignature, normalizeEvents, type PortableEvent, type PortableSession } from './model.js';
import { deleteSession, planResume, transferTargets } from './transfer.js';

let tmpHome: string;
let origAsxHome: string | undefined;

beforeEach(() => {
  origAsxHome = process.env.ASX_HOME;
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asx-sessions-')));
  process.env.ASX_HOME = tmpHome;
});

afterEach(() => {
  if (origAsxHome === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = origAsxHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const EVENTS: PortableEvent[] = [
  { kind: 'message', role: 'user', text: 'remember PLUM-7421' },
  { kind: 'message', role: 'assistant', text: 'ok' },
  { kind: 'message', role: 'user', text: 'run both checks' },
  { kind: 'tool_call', id: 'call_1', name: 'Bash', input: { command: 'check-a' } },
  { kind: 'tool_call', id: 'call_2', name: 'Bash', input: { command: 'check-b' } },
  { kind: 'tool_result', id: 'call_1', text: 'a ok' },
  { kind: 'tool_result', id: 'call_2', text: 'b failed', isError: true },
  { kind: 'message', role: 'assistant', text: 'one failed' },
];

function portable(events = EVENTS): PortableSession {
  return { source: 'claude', sourceId: 'src-1', cwd: tmpHome, events, dropped: 0 };
}

function writeJsonl(file: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

describe('portable sessions', () => {
  it('normalizes tool history so every call is followed by its result', () => {
    const out = normalizeEvents([
      { kind: 'message', role: 'assistant', text: 'starting' },
      { kind: 'tool_result', id: 'orphan', text: 'x' },
      { kind: 'tool_call', id: 'a', name: 't', input: {} },
      { kind: 'message', role: 'user', text: 'interrupted' },
      { kind: 'tool_call', id: 'b', name: 't', input: {} },
    ]);
    // Ids no target would accept are rewritten consistently on both sides
    const odd = normalizeEvents([
      { kind: 'message', role: 'user', text: 'go' },
      { kind: 'tool_call', id: 'call:1|x', name: 't', input: {} },
      { kind: 'tool_result', id: 'call:1|x', text: 'r' },
    ]);
    expect((odd[1] as any).id).toMatch(/^call_[0-9a-f]{24}$/);
    expect((odd[2] as any).id).toBe((odd[1] as any).id);

    // A result recorded after other entries still reaches its call
    const late = normalizeEvents([
      { kind: 'message', role: 'user', text: 'go' },
      { kind: 'tool_call', id: 'a', name: 't', input: {} },
      { kind: 'tool_call', id: 'b', name: 't', input: {} },
      { kind: 'tool_result', id: 'a', text: 'ra' },
      { kind: 'tool_call', id: 'c', name: 't', input: {} },
      { kind: 'message', role: 'assistant', text: 'working' },
      { kind: 'tool_result', id: 'b', text: 'rb' },
      { kind: 'tool_result', id: 'c', text: 'rc' },
    ]);
    expect(late.map((e) => (e.kind === 'tool_result' ? e.text : e.kind === 'tool_call' ? e.id : e.text))).toEqual([
      'go', 'a', 'b', 'ra', 'rb', 'c', 'rc', 'working',
    ]);

    // Repeated ids are made unique, and normalizing again changes nothing
    const dup = normalizeEvents([
      { kind: 'message', role: 'user', text: 'go' },
      { kind: 'tool_call', id: 'x', name: 't', input: {} },
      { kind: 'tool_result', id: 'x', text: 'first' },
      { kind: 'tool_call', id: 'x', name: 't', input: {} },
      { kind: 'tool_call', id: 'x', name: 't', input: {} },
    ]);
    expect(new Set(dup.filter((e) => e.kind === 'tool_call').map((e: any) => e.id)).size).toBe(3);
    expect(dup.filter((e) => e.kind === 'tool_result').map((e: any) => e.text)).toEqual(['first', '[no result recorded]', '[no result recorded]']);
    expect(normalizeEvents(dup)).toEqual(dup);
    expect(out.map((e) => (e.kind === 'message' ? e.role : `${e.kind}:${(e as any).id}`))).toEqual([
      'user',
      'assistant',
      'tool_call:a',
      'tool_result:a',
      'user',
      'tool_call:b',
      'tool_result:b',
    ]);
  });

  it('round-trips through the Claude and Codex codecs, keeping tool calls native', () => {
    const claudeProfile = path.join(tmpHome, 'claude-profile');
    const codexProfile = path.join(tmpHome, 'codex-profile');

    const c = encodeClaudeSession(portable(), { profileDir: claudeProfile, cwd: tmpHome });
    expect(c.filePath).toBe(path.join(claudeProfile, 'projects', claudeProjectDirName(tmpHome), `${c.sessionId}.jsonl`));
    const fromClaude = decodeClaudeSession(c.filePath);
    expect(fromClaude.events).toEqual(EVENTS);
    expect(fromClaude.cwd).toBe(tmpHome);
    // Parallel calls share one assistant record and their results one user record
    const records = fs.readFileSync(c.filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(records.filter((r) => r.type === 'assistant' && r.message.content[0].type === 'tool_use')[0].message.content).toHaveLength(2);
    expect(records[0].parentUuid).toBeNull();
    expect(records[1].parentUuid).toBe(records[0].uuid);

    const x = encodeCodexSession(fromClaude, { profileDir: codexProfile, cwd: tmpHome });
    expect(path.basename(x.filePath)).toMatch(new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${x.sessionId}\\.jsonl$`));
    // Display records for the Codex screen: one per message, in order
    const shown = fs.readFileSync(x.filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'event_msg');
    expect(shown.map((r) => r.payload.type)).toEqual(['user_message', 'agent_message', 'user_message', 'agent_message']);
    expect(shown[0].payload.message).toBe('remember PLUM-7421');
    const fromCodex = decodeCodexSession(x.filePath);
    expect(fromCodex.sourceId).toBe(x.sessionId);
    // Codex has no error flag on function_call_output
    expect(fromCodex.events).toEqual(EVENTS.map((e) => (e.kind === 'tool_result' ? { kind: e.kind, id: e.id, text: e.text } : e)));
    expect(eventSignature(fromCodex.events)).toBe(eventSignature(EVENTS));

    // Tool inputs that are not JSON objects are wrapped for every target
    const arr = portable([
      { kind: 'message', role: 'user', text: 'go' },
      { kind: 'tool_call', id: 'k', name: 't', input: [1, 2] },
      { kind: 'tool_result', id: 'k', text: 'r' },
    ]);
    const viaClaude = decodeClaudeSession(encodeClaudeSession(arr, { profileDir: claudeProfile, cwd: tmpHome }).filePath);
    expect((viaClaude.events[1] as any).input).toEqual({ input: [1, 2] });
    const viaCodex = decodeCodexSession(encodeCodexSession(arr, { profileDir: codexProfile, cwd: tmpHome }).filePath);
    expect((viaCodex.events[1] as any).input).toEqual({ input: [1, 2] });

    // The read-back fingerprint notices lost text, not only lost entries
    expect(eventSignature(EVENTS)).not.toBe(eventSignature(EVENTS.map((e) => (e.kind === 'message' ? { ...e, text: '' } : e))));
  });

  it('decodes native records: drops thinking/sidechains/injected context and restarts at a compaction', () => {
    const claudeFile = path.join(tmpHome, 'c.jsonl');
    writeJsonl(claudeFile, [
      { type: 'user', cwd: '/w', message: { role: 'user', content: 'old turn' } },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary so far' } },
      { type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } },
      { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent' }] } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: 's' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } },
    ]);
    const c = decodeClaudeSession(claudeFile);
    expect(c.events).toEqual([
      { kind: 'compaction', text: 'summary so far' },
      { kind: 'message', role: 'assistant', text: 'hi' },
    ]);
    expect(c.dropped).toBe(2);

    const codexFile = path.join(tmpHome, 'x.jsonl');
    writeJsonl(codexFile, [
      { type: 'session_meta', payload: { id: 'sid', cwd: '/w' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>x' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } },
      { type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'zz' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}', call_id: 'c1' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: { content: 'files' } } },
    ]);
    const x = decodeCodexSession(codexFile);
    expect(x.sourceId).toBe('sid');
    expect(x.events).toEqual([
      { kind: 'message', role: 'user', text: 'go' },
      { kind: 'tool_call', id: 'c1', name: 'shell', input: { cmd: 'ls' } },
      { kind: 'tool_result', id: 'c1', text: 'files' },
    ]);
    expect(x.dropped).toBe(4);
  });

  it('writes a Grok session from a template and reads it back', () => {
    const profile = path.join(tmpHome, 'grok-profile');
    expect(() => encodeGrokSession(portable(), { profileDir: profile, cwd: tmpHome })).toThrow(/template/);

    // A minimal Grok-created session: system prompt, injected context, one old turn, opaque root state
    const templateDir = path.join(profile, 'agent-host', 'sessions', 'template-1');
    fs.mkdirSync(templateDir, { recursive: true });
    const db = new Database(path.join(templateDir, 'session.sqlite'));
    db.run('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.run('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    const put = (value: Buffer) => {
      const hash = crypto.createHash('sha256').update(value).digest('hex');
      db.query('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`agentKv:blob:${hash}`, value);
      return hash;
    };
    const msg = (o: unknown) => put(Buffer.from(JSON.stringify(o)));
    const refs = [
      msg({ role: 'system', content: 'system prompt' }),
      msg({ role: 'user', content: '<user_info>ctx</user_info>' }),
      msg({ role: 'user', content: [{ type: 'text', text: 'old template turn' }] }),
      msg({ role: 'assistant', content: [{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'old answer' }] }),
    ];
    const opaque = Buffer.from([0x50, 0x07, 0x2a, 0x03, 0x61, 0x62, 0x63]); // field 10 varint, field 5 bytes
    const root = put(Buffer.concat([...refs.map((h) => Buffer.concat([Buffer.from([0x0a, 0x20]), Buffer.from(h, 'hex')])), opaque]));
    db.query('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'agentHost:sessionManifest',
      JSON.stringify({ sessionId: 'template-1', origin: 'host-native', latestRootBlobIdHex: root }),
    );
    db.query('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('agentHost:owningClientInstanceId', '"client-1"');
    db.close();
    fs.writeFileSync(
      path.join(templateDir, 'meta.json'),
      JSON.stringify({ schemaVersion: 1, sessionId: 'template-1', title: 'old', workspacePaths: ['/elsewhere'], latestRootBlobIdHex: root }),
    );
    fs.writeFileSync(path.join(templateDir, 'grok-session-model'), 'model-x');
    fs.writeFileSync(path.join(templateDir, 'usage.json'), '{}');
    const templateBefore = fs.readFileSync(path.join(templateDir, 'session.sqlite'));

    expect(decodeGrokSession(templateDir).events).toEqual([
      { kind: 'message', role: 'user', text: 'old template turn' },
      { kind: 'message', role: 'assistant', text: 'old answer' },
    ]);

    const g = encodeGrokSession(portable(), { profileDir: profile, cwd: tmpHome });
    expect(g.filePath).toBe(path.join(profile, 'agent-host', 'sessions', g.sessionId));
    expect(fs.readdirSync(g.filePath).sort()).toEqual(['grok-session-model', 'meta.json', 'session.sqlite']);
    const back = decodeGrokSession(g.filePath);
    expect(back.events).toEqual(EVENTS);
    expect(back.cwd).toBe(tmpHome);
    expect(back.sourceId).toBe(g.sessionId);

    // Template head and opaque state are kept, ownership record is inherited, template is untouched
    const out = new Database(path.join(g.filePath, 'session.sqlite'), { readonly: true });
    const manifest = JSON.parse(String((out.query("SELECT value FROM ItemTable WHERE key = 'agentHost:sessionManifest'").get() as any).value));
    expect(manifest.sessionId).toBe(g.sessionId);
    const newRoot = Buffer.from((out.query('SELECT value FROM cursorDiskKV WHERE key = ?').get(`agentKv:blob:${manifest.latestRootBlobIdHex}`) as any).value);
    expect(newRoot.subarray(2, 34).toString('hex')).toBe(refs[0]!);
    expect(newRoot.subarray(36, 68).toString('hex')).toBe(refs[1]!);
    expect(newRoot.subarray(newRoot.length - opaque.length).equals(opaque)).toBe(true);
    expect((out.query("SELECT value FROM ItemTable WHERE key = 'agentHost:owningClientInstanceId'").get() as any).value).toBe('"client-1"');
    out.close();
    expect(fs.readFileSync(path.join(templateDir, 'session.sqlite')).equals(templateBefore)).toBe(true);

    // An imported session is never used as a template itself
    fs.rmSync(templateDir, { recursive: true });
    expect(() => encodeGrokSession(portable(), { profileDir: profile, cwd: tmpHome })).toThrow(/template/);

    expect(grokSessionDirForTranscript(path.join(profile, 'agent-host', 'projects', 'p', 'agent-transcripts', 'abc', 'abc.jsonl'))).toBe(
      path.join(profile, 'agent-host', 'sessions', 'abc'),
    );
  });

  it('renders a handoff prompt that keeps the newest entries within the budget', () => {
    const many: PortableEvent[] = Array.from({ length: 50 }, (_, i) => ({ kind: 'message', role: 'user', text: `turn ${i} ${'x'.repeat(200)}` }));
    const text = renderHandoff(portable(many), 3000);
    expect(text.length).toBeLessThan(3400);
    expect(text).toContain('turn 49');
    expect(text).not.toContain('turn 0 ');
    expect(text).toMatch(/\[\d+ earlier entries omitted\]/);
  });

  it('plans a resume: native for the own account, converted copy or handoff for others', () => {
    upsertAccount({ name: 'c1', provider: 'claude', kind: 'native_profile' });
    upsertAccount({ name: 'c2', provider: 'claude', kind: 'native_profile' });
    upsertAccount({ name: 'x1', provider: 'codex', kind: 'native_profile' });
    upsertAccount({ name: 'g1', provider: 'grok', kind: 'native_profile' });
    const src = encodeClaudeSession(portable(), { profileDir: getProfileDir('claude', 'c1'), cwd: tmpHome });
    const before = fs.readFileSync(src.filePath, 'utf8');
    const record: SessionRecord = {
      sessionId: src.sessionId,
      accountName: 'c1',
      provider: 'claude',
      cwd: tmpHome,
      projectName: 'p',
      title: '',
      firstPrompt: '',
      startedAt: 0,
      updatedAt: 0,
      messageCount: 4,
      filePath: src.filePath,
    };

    expect(transferTargets(record)).toEqual([
      { harness: 'claude', accounts: ['c1', 'c2'] },
      { harness: 'codex', accounts: ['x1'] },
      { harness: 'grok', accounts: ['g1'] },
    ]);

    expect(planResume(record)).toMatchObject({ harness: 'claude', accountName: 'c1', args: ['--resume', src.sessionId], cwd: tmpHome });

    // Same harness: the file is copied as is, under the same session id
    const sameHarness = planResume(record, 'c2');
    expect(sameHarness.args).toEqual(['--resume', src.sessionId]);
    expect(sameHarness.note).toContain('Copied the session');
    const copied = path.join(getProfileDir('claude', 'c2'), 'projects', claudeProjectDirName(tmpHome), `${src.sessionId}.jsonl`);
    expect(fs.readFileSync(copied, 'utf8')).toBe(before);
    // A copy that already exists (and may have moved on) is not overwritten
    fs.appendFileSync(copied, '{"type":"user","message":{"role":"user","content":"later turn"}}\n');
    expect(planResume(record, 'c2').note).toContain('already has a copy');
    expect(fs.readFileSync(copied, 'utf8')).not.toBe(before);

    // A row that points at a subagent transcript still resolves to the session file
    const viaSubagent = planResume({ ...record, filePath: path.join(src.filePath.replace(/\.jsonl$/, ''), 'subagents', 'agent-a1.jsonl') }, 'x1');
    expect(viaSubagent.note).toContain('Converted claude session to codex/x1');

    // An API-key provider behind the same harness never gets the raw file (it is another model vendor)
    upsertAccount({ name: 'z1', provider: 'zai', kind: 'env_key', envConfig: { targetHarness: 'claude', apiKey: 'k', env: {} } } as any);
    const toEnvKey = planResume(record, 'z1');
    expect(toEnvKey.args[1]).not.toBe(src.sessionId);
    expect(toEnvKey.note).toContain('Converted claude session to claude/z1');

    const toCodex = planResume(record, 'x1');
    expect(toCodex).toMatchObject({ harness: 'codex', accountName: 'x1' });
    expect(toCodex.args[0]).toBe('resume');
    expect(toCodex.note).toContain('Converted claude session to codex/x1');

    // Grok has no session to use as a template here, so the history goes over as text
    const toGrok = planResume(record, 'g1');
    expect(toGrok.harness).toBe('grok');
    expect(toGrok.note).toContain('Native conversion failed');
    expect(toGrok.args).toHaveLength(1);
    expect(toGrok.args[0]).toContain('User: remember PLUM-7421');
    // The source session is never modified
    expect(fs.readFileSync(src.filePath, 'utf8')).toBe(before);
  });

  it('deletes a session with its sidecar files, and nothing outside it', () => {
    upsertAccount({ name: 'c1', provider: 'claude', kind: 'native_profile' });
    const profile = getProfileDir('claude', 'c1');
    const kept = encodeClaudeSession(portable(), { profileDir: profile, cwd: tmpHome });
    const gone = encodeClaudeSession(portable(), { profileDir: profile, cwd: tmpHome });
    const sidecar = path.join(gone.filePath.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(sidecar, { recursive: true });
    fs.writeFileSync(path.join(sidecar, 'agent-a1.jsonl'), '{}\n');
    const row = (id: string, filePath: string): SessionRecord => ({
      sessionId: id,
      accountName: 'c1',
      provider: 'claude',
      cwd: tmpHome,
      projectName: 'p',
      title: '',
      firstPrompt: '',
      startedAt: 0,
      updatedAt: 0,
      messageCount: 1,
      filePath,
    });

    // The index may point at the subagent file; the whole session still goes
    deleteSession(row(gone.sessionId, path.join(sidecar, 'agent-a1.jsonl')));
    expect(fs.existsSync(gone.filePath)).toBe(false);
    expect(fs.existsSync(path.dirname(sidecar))).toBe(false);
    expect(fs.existsSync(kept.filePath)).toBe(true);

    // A row whose path is not this session inside this profile is refused
    const outside = path.join(tmpHome, 'elsewhere.jsonl');
    fs.writeFileSync(outside, '{}\n');
    expect(() => deleteSession(row('elsewhere', outside))).toThrow(/Refusing/);
    expect(() => deleteSession(row('other-id', kept.filePath))).toThrow(/Refusing/);
    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(kept.filePath)).toBe(true);
  });
});
