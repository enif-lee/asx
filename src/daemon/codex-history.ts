import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Database } from 'bun:sqlite';
import type { StatsDb } from '../store/sqlite.js';

interface Thread {
  id: string;
  cwd: string;
  title: string;
  first_user_message: string;
  created_at: number;
  updated_at: number;
  archived: number;
  source: string;
}

// A closed WAL database may have no -shm/-wal files. Opening it read-only
// can fail on macOS. Read the checkpointed file only if there is no WAL.
function openNative(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    db.query('SELECT count(*) FROM sqlite_master').get();
    return db;
  } catch (error) {
    db.close();
    if (fs.existsSync(file + '-wal') || fs.existsSync(file + '-shm')) throw error;
    return new Database(pathToFileURL(file).href + '?immutable=1', { readonly: true });
  }
}

// Paginated Codex history can outlive the original rollout file. Read the
// native stores only; ASX never writes Codex thread metadata or writer locks.
export function indexCodexHistory(db: StatsDb, home: string, accountName: string, rollouts: Set<string>) {
  const indexed = new Set<string>();
  const archived = new Set<string>();
  const result = { indexed, archived };
  const statePath = path.join(home, 'state_5.sqlite');
  const historyPath = path.join(home, 'thread_history_1.sqlite');
  if (!fs.existsSync(statePath) || !fs.existsSync(historyPath)) return result;
  let state: Database | undefined, history: Database | undefined;
  try {
    state = openNative(statePath);
    history = openNative(historyPath);
    const threads = state.query<Thread, []>(`SELECT id, cwd, title, first_user_message, archived, source,
      COALESCE(created_at_ms, created_at * 1000) created_at,
      COALESCE(updated_at_ms, updated_at * 1000) updated_at FROM threads WHERE history_mode = 'paginated' OR archived = 1`).all();
    const items = history.query<{ item_json: string }, [string]>(`SELECT item_json FROM thread_items
      WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage') ORDER BY rollout_ordinal`);
    const existing = db.db.query<{ id: string; ts: number }, [string, string]>(
      'SELECT session_id id, updated_at ts FROM sessions WHERE account_name=? AND file_path=?'
    ).all(accountName, statePath);
    const previous = new Map(existing.map(row => [row.id, row.ts]));
    for (const t of threads) {
      if (t.archived) {
        archived.add(t.id);
        continue;
      }
      // Account JSONL also feeds the quota counters. Do not bypass that path.
      if (accountName !== 'system:codex' && rollouts.has(t.id)) continue;
      if (t.source.includes('subagent')) {
        indexed.add(t.id);
        continue;
      }
      const unchanged = previous.get(t.id) === t.updated_at;
      previous.delete(t.id);
      if (!unchanged) {
        const body: string[] = [];
        for (const row of items.iterate(t.id)) {
          const msg = JSON.parse(row.item_json);
          const text = msg.type === 'agentMessage' ? msg.text
            : msg.content?.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
          if (typeof text === 'string' && text) body.push(text);
        }
        if (!body.length) continue; // unprojected rollout, use the JSONL reader
        db.upsertSession({
          sessionId: t.id, accountName, provider: 'codex', cwd: t.cwd,
          projectName: path.basename(t.cwd), title: t.title, firstPrompt: t.first_user_message || '',
          startedAt: t.created_at, updatedAt: t.updated_at, messageCount: body.length, filePath: statePath,
        }, body.join('\n'), { reset: true });
      }
      indexed.add(t.id);
    }
    for (const id of previous.keys()) if (!archived.has(id)) db.removeIndexedSession(accountName, id);
  } catch {
    // Older schemas or busy stores can still be searched through their JSONL files.
    console.warn('Could not read paginated Codex history. Using local transcripts.');
  } finally {
    history?.close();
    state?.close();
  }
  return result;
}
