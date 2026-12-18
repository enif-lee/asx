import { Database } from 'bun:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IMPORTED_SUMMARY_PREFIX, normalizeEvents, objectInput, type PortableEvent, type PortableSession } from './model.js';

/**
 * Grok (2.x "unified" store) keeps a session in `agent-host/sessions/<id>/`:
 * `meta.json` plus `session.sqlite`, a content-addressed blob store (`agentKv:blob:<sha256>`).
 * The root blob is a protobuf message whose field 1 repeats the 32-byte hashes of the
 * conversation messages (JSON blobs); its other fields are opaque session state.
 */
const BLOB_PREFIX = 'agentKv:blob:';
const MANIFEST_KEY = 'agentHost:sessionManifest';
const LISTING_KEY = 'agentHost:listingProjection';
/** Per-session runtime files that must not be inherited from the template. */
const NOT_COPIED = new Set(['grok-last-active-at', 'usage.json', 'grok-session-tally', 'meta.json', 'grok-headless', 'grok-trust-headless']);

function sessionsRoot(profileDir: string): string {
  return path.join(profileDir, 'agent-host', 'sessions');
}

/** `…/agent-host/projects/<proj>/agent-transcripts/<id>/<id>.jsonl` (the indexed file) → `…/agent-host/sessions/<id>`. */
export function grokSessionDirForTranscript(transcriptPath: string): string {
  const id = path.basename(transcriptPath, '.jsonl');
  const marker = `${path.sep}agent-host${path.sep}`;
  const at = transcriptPath.lastIndexOf(marker);
  if (at < 0) throw new Error('not a Grok transcript path');
  return path.join(transcriptPath.slice(0, at), 'agent-host', 'sessions', id);
}

function readVarint(buf: Uint8Array, at: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (;;) {
    if (at >= buf.length) throw new Error('truncated Grok root blob');
    const byte = buf[at++]!;
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (byte < 0x80) return [value, at];
  }
}

/** Split the root blob into message hashes (field 1) and the raw bytes of every other field. */
function parseRoot(root: Uint8Array): { refs: string[]; rest: Uint8Array[] } {
  const refs: string[] = [];
  const rest: Uint8Array[] = [];
  let i = 0;
  while (i < root.length) {
    const start = i;
    let tag: number;
    [tag, i] = readVarint(root, i);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    let isRef = false;
    if (wire === 0) [, i] = readVarint(root, i);
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else if (wire === 2) {
      let len: number;
      [len, i] = readVarint(root, i);
      if (field === 1 && len === 32) {
        refs.push(Buffer.from(root.subarray(i, i + len)).toString('hex'));
        isRef = true;
      }
      i += len;
    } else throw new Error(`unsupported wire type ${wire} in Grok root blob`);
    if (i > root.length) throw new Error('truncated Grok root blob');
    if (!isRef) rest.push(root.subarray(start, i));
  }
  return { refs, rest };
}

/**
 * Copy a session database (with its write-ahead log) so it can be opened without touching the
 * original: a read-only open of a WAL database fails when its -shm file is absent.
 */
function copyDatabase(sessionDir: string, destDir: string): string {
  const dest = path.join(destDir, 'session.sqlite');
  fs.copyFileSync(path.join(sessionDir, 'session.sqlite'), dest);
  const wal = path.join(sessionDir, 'session.sqlite-wal');
  if (fs.existsSync(wal)) fs.copyFileSync(wal, `${dest}-wal`);
  fs.chmodSync(dest, 0o600);
  return dest;
}

function getBlob(db: Database, hash: string): Uint8Array | null {
  const row = db.query('SELECT value FROM cursorDiskKV WHERE key = ?').get(BLOB_PREFIX + hash) as { value: Uint8Array | string } | null;
  if (!row || row.value == null) return null;
  return typeof row.value === 'string' ? Buffer.from(row.value, 'utf8') : row.value;
}

function putBlob(db: Database, value: Uint8Array): string {
  const hash = crypto.createHash('sha256').update(value).digest('hex');
  db.query('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)').run(BLOB_PREFIX + hash, value);
  return hash;
}

function readMessages(db: Database, rootHash: string): { refs: string[]; rest: Uint8Array[]; messages: any[] } {
  const root = getBlob(db, rootHash);
  if (!root) throw new Error('Grok session root blob is missing');
  const { refs, rest } = parseRoot(root);
  const messages = refs.map((h) => {
    const blob = getBlob(db, h);
    try {
      return blob ? JSON.parse(Buffer.from(blob).toString('utf8')) : null;
    } catch {
      return null;
    }
  });
  return { refs, rest, messages };
}

function resultText(part: any): string {
  if (Array.isArray(part.experimental_content)) {
    const text = part.experimental_content.filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text).join('\n');
    if (text) return text;
  }
  return typeof part.result === 'string' ? part.result : JSON.stringify(part.result ?? '');
}

export function decodeGrokSession(sessionDir: string): PortableSession {
  const meta = JSON.parse(fs.readFileSync(path.join(sessionDir, 'meta.json'), 'utf8'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-grok-'));
  let messages: any[];
  try {
    const db = new Database(copyDatabase(sessionDir, tmp));
    try {
      messages = readMessages(db, String(meta.latestRootBlobIdHex)).messages;
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const events: PortableEvent[] = [];
  let dropped = 0;
  for (const msg of messages) {
    const parts = Array.isArray(msg?.content) ? msg.content : null;
    // System prompt and injected context are stored with string content
    if (!parts || msg.role === 'system') {
      dropped += 1;
      continue;
    }
    for (const part of parts) {
      if (part?.type === 'text' && typeof part.text === 'string' && (msg.role === 'user' || msg.role === 'assistant')) {
        events.push({ kind: 'message', role: msg.role, text: part.text });
      } else if (part?.type === 'tool-call' && typeof part.toolCallId === 'string') {
        events.push({ kind: 'tool_call', id: part.toolCallId, name: String(part.toolName ?? 'unknown_tool'), input: part.args ?? {} });
      } else if (part?.type === 'tool-result' && typeof part.toolCallId === 'string') {
        events.push({ kind: 'tool_result', id: part.toolCallId, text: resultText(part), ...(part.isError ? { isError: true } : {}) });
      } else {
        dropped += 1; // reasoning and other private parts
      }
    }
  }

  return {
    source: 'grok',
    sourceId: String(meta.sessionId ?? path.basename(sessionDir)),
    cwd: Array.isArray(meta.workspacePaths) && typeof meta.workspacePaths[0] === 'string' ? meta.workspacePaths[0] : '',
    title: typeof meta.title === 'string' ? meta.title : undefined,
    events: normalizeEvents(events),
    dropped,
  };
}

/** The newest Grok-created session of a profile, preferring one from the same workspace. */
function findTemplate(profileDir: string, cwd: string): string | null {
  const root = sessionsRoot(profileDir);
  let best: { dir: string; score: number } | null = null;
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      if (meta.importedByAsx) continue;
      const st = fs.statSync(path.join(dir, 'session.sqlite'));
      const sameWorkspace = Array.isArray(meta.workspacePaths) && meta.workspacePaths.includes(cwd);
      const score = st.mtimeMs + (sameWorkspace ? 1e15 : 0);
      if (!best || score > best.score) best = { dir, score };
    } catch {
      // not a usable session
    }
  }
  return best?.dir ?? null;
}

/**
 * Write a session `grok --resume <id>` can open. Grok refuses tools in a store it did not create
 * itself, so the new session is a copy of an existing one from the same profile (the template)
 * whose message list is replaced: the template's system prompt and injected context stay, its
 * conversation is dropped, and the opaque root state is kept as is.
 */
export function encodeGrokSession(
  session: PortableSession,
  opts: { profileDir: string; cwd: string },
): { sessionId: string; filePath: string } {
  const template = findTemplate(opts.profileDir, opts.cwd);
  if (!template) throw new Error('this Grok account has no session yet to use as a template (start grok once)');

  const sessionId = crypto.randomUUID();
  const dir = path.join(sessionsRoot(opts.profileDir), sessionId);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    for (const name of fs.readdirSync(template)) {
      if (name.startsWith('session.sqlite') || name.endsWith('.lock') || NOT_COPIED.has(name)) continue;
      fs.copyFileSync(path.join(template, name), path.join(dir, name));
    }
    const dbPath = copyDatabase(template, dir);

    const meta = JSON.parse(fs.readFileSync(path.join(template, 'meta.json'), 'utf8'));
    const db = new Database(dbPath);
    let rootHash: string;
    try {
      const { refs, rest, messages } = readMessages(db, String(meta.latestRootBlobIdHex));
      const head: string[] = [];
      for (let i = 0; i < refs.length; i++) {
        const m = messages[i];
        if (m && (m.role === 'system' || (m.role === 'user' && typeof m.content === 'string'))) head.push(refs[i]!);
        else break;
      }

      const put = (obj: unknown) => putBlob(db, Buffer.from(JSON.stringify(obj), 'utf8'));
      const user = (text: string) =>
        put({ role: 'user', content: [{ type: 'text', text }], providerOptions: { cursor: { requestId: crypto.randomUUID() } } });
      const assistant = (content: unknown[]) =>
        put({
          role: 'assistant',
          content,
          id: `msg_${crypto.randomUUID().replace(/-/g, '')}`,
          providerOptions: { cursor: { modelProviderMessageId: `import-${crypto.randomUUID().replace(/-/g, '')}` } },
        });

      const events = normalizeEvents(session.events);
      const names = new Map<string, string>();
      const body: string[] = [];
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        if (ev.kind === 'message') body.push(ev.role === 'user' ? user(ev.text) : assistant([{ type: 'text', text: ev.text }]));
        else if (ev.kind === 'compaction') body.push(user(`${IMPORTED_SUMMARY_PREFIX}\n${ev.text}`));
        else if (ev.kind === 'tool_call') {
          const calls: Extract<PortableEvent, { kind: 'tool_call' }>[] = [];
          while (events[i]?.kind === 'tool_call') calls.push(events[i++] as any);
          i -= 1;
          for (const c of calls) names.set(c.id, c.name);
          body.push(assistant(calls.map((c) => ({ type: 'tool-call', toolCallId: c.id, toolName: c.name, args: objectInput(c.input) }))));
        } else {
          body.push(
            put({
              role: 'tool',
              content: [
                {
                  type: 'tool-result',
                  toolCallId: ev.id,
                  toolName: names.get(ev.id) ?? 'unknown_tool',
                  result: ev.text,
                  experimental_content: [{ type: 'text', text: ev.text }],
                  ...(ev.isError ? { isError: true } : {}),
                },
              ],
              id: `tool_${crypto.randomUUID().replace(/-/g, '')}`,
            }),
          );
        }
      }

      const refField = (hash: string) => Buffer.concat([Buffer.from([0x0a, 0x20]), Buffer.from(hash, 'hex')]);
      rootHash = putBlob(db, Buffer.concat([...[...head, ...body].map(refField), ...rest]));

      const now = Date.now();
      const firstUser = events.find((e) => e.kind === 'message' && e.role === 'user') as { text: string } | undefined;
      const title = (session.title || firstUser?.text || 'Imported session')
        .replace(/\s+/g, ' ')
        .slice(0, 80);
      const manifestRow = db.query('SELECT value FROM ItemTable WHERE key = ?').get(MANIFEST_KEY) as { value: Uint8Array | string } | null;
      if (!manifestRow) throw new Error('template session has no manifest');
      const manifest = JSON.parse(Buffer.from(manifestRow.value as any).toString('utf8'));
      Object.assign(manifest, { sessionId, latestRootBlobIdHex: rootHash, createdAtMs: now });
      db.query('UPDATE ItemTable SET value = ? WHERE key = ?').run(JSON.stringify(manifest), MANIFEST_KEY);
      db.query('UPDATE ItemTable SET value = ? WHERE key = ?').run(JSON.stringify({ title, updatedAtMs: now }), LISTING_KEY);

      Object.assign(meta, {
        sessionId,
        latestRootBlobIdHex: rootHash,
        createdAtMs: now,
        updatedAtMs: now,
        title,
        workspacePaths: [opts.cwd],
        importedByAsx: true,
      });
    } finally {
      db.close();
    }
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
    return { sessionId, filePath: dir };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
