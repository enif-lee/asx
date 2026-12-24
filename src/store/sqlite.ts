import { amountLabel } from '../usage-pace.js';
import { Database } from 'bun:sqlite';
import path from 'node:path';
import type { ResetCoupon } from '../providers/types.js';
import { ensureDir } from './fsutil.js';
import { getSqlitePath } from './paths.js';

export interface QuotaWindowRow {
  accountName: string;
  provider: string;
  windowLabel: string;
  usedPct: number;
  resetsAt: string | null;
  windowStart: string | null;
  fetchedAt: number;
}

export interface UsagePoint {
  ts: number;
  account: string;
  provider: string;
  label: string;
  pct: number;
  resetsAt: string | null;
}

// The indexer stores native token counts. Only Claude and Codex emit request
// rows. Codex includes cache reads in input and prefixes IDs even for custom providers.
const separateCache = "provider != 'codex' AND msg_id NOT GLOB 'codex:*'";
export const requestInputSql = `(input_tokens + CASE WHEN ${separateCache} THEN cached_tokens + cache_write_tokens ELSE 0 END)`;

export interface RequestStatRow {
  msgId: string;
  ts: number;
  accountName: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export interface SessionRecord {
  sessionId: string;
  accountName: string;
  provider: string;
  cwd: string;
  projectName: string;
  title: string;
  firstPrompt: string;
  startedAt: number;
  updatedAt: number;
  messageCount: number;
  filePath: string;
}

export interface SessionSearchHit extends SessionRecord {
  snippet: string;
}

export interface PollStateRow {
  accountName: string;
  nextPollAt: number;
  backoffUntil: number;
  lastError: string | null;
  consecutiveFailures: number;
  resets?: ResetCoupon[] | null;
}

export interface TranscriptCursorRow {
  fileHash: string;
  inode: number;
  byteOffset: number;
  accountName: string;
  provider: string;
  updatedAt: number;
}

export interface CalendarEventRow {
  ruleId: string;
  accountName: string;
  windowLabel: string;
  resetsAtMs: number;
  googleAccountId: string;
  calendarId: string;
  eventId: string;
  syncedAt: number;
  fingerprint?: string | null;
}

export interface AutomationRunRow {
  id: number;
  kind: 'calendar' | 'slack';
  runKey: string;
  status: 'ok' | 'error';
  message: string;
  ts: number;
}

export class StatsDb {
  readonly db: Database;

  constructor(dbPath = getSqlitePath()) {
    ensureDir(path.dirname(dbPath), 0o700);
    this.db = new Database(dbPath, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS transcript_cursors (
        file_hash TEXT PRIMARY KEY,
        inode INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        account_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS requests (
        msg_id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        account_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_requests_account_ts ON requests(account_name, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts DESC);

      CREATE TABLE IF NOT EXISTS counters (
        account_name TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_input INTEGER NOT NULL DEFAULT 0,
        total_output INTEGER NOT NULL DEFAULT 0,
        total_cached INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS usage_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        account TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL DEFAULT '',
        used REAL NOT NULL DEFAULT 0,
        limit_value REAL NOT NULL DEFAULT 0,
        pct REAL NOT NULL DEFAULT 0,
        resets_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_history_window ON usage_history(account, label, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_history_time ON usage_history(ts DESC);

      CREATE TABLE IF NOT EXISTS quotas (
        account_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        window_label TEXT NOT NULL,
        used_pct REAL NOT NULL,
        resets_at TEXT,
        window_start TEXT,
        fetched_at INTEGER NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account_name, window_label)
      );

      CREATE TABLE IF NOT EXISTS poll_state (
        account_name TEXT PRIMARY KEY,
        next_poll_at INTEGER NOT NULL DEFAULT 0,
        backoff_until INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        resets_json TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        project_name TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        first_prompt TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        file_path TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (account_name, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS session_search USING fts5(
        session_id UNINDEXED,
        account_name,
        provider,
        project_name,
        title,
        body,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS calendar_events (
        rule_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        window_label TEXT NOT NULL,
        resets_at_ms INTEGER NOT NULL,
        google_account_id TEXT NOT NULL,
        calendar_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        synced_at INTEGER NOT NULL,
        fingerprint TEXT,
        PRIMARY KEY (rule_id, account_name, window_label, resets_at_ms)
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_events_lookup
        ON calendar_events(rule_id, account_name, window_label, resets_at_ms DESC);

      CREATE TABLE IF NOT EXISTS automation_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        run_key TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_automation_runs_kind_key
        ON automation_runs(kind, run_key, ts DESC);
    `);

    // Backfill sort_order column on existing stats.sqlite databases
    const cols = this.db.query(`PRAGMA table_info(quotas)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'sort_order')) {
      this.db.exec(`ALTER TABLE quotas ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;`);
    }
    const pollCols = this.db.query(`PRAGMA table_info(poll_state)`).all() as Array<{ name: string }>;
    if (!pollCols.some((c) => c.name === 'resets_json')) {
      this.db.exec(`ALTER TABLE poll_state ADD COLUMN resets_json TEXT;`);
    }
    const calCols = this.db.query(`PRAGMA table_info(calendar_events)`).all() as Array<{ name: string }>;
    if (!calCols.some((c) => c.name === 'fingerprint')) {
      this.db.exec(`ALTER TABLE calendar_events ADD COLUMN fingerprint TEXT;`);
    }
  }

  close(): void {
    this.db.close();
  }

  // --- Transcript cursors ---

  getCursor(fileHash: string): TranscriptCursorRow | null {
    const row = this.db
      .query(
        `SELECT file_hash as fileHash, inode, byte_offset as byteOffset,
                account_name as accountName, provider, updated_at as updatedAt
         FROM transcript_cursors WHERE file_hash = ?`,
      )
      .get(fileHash) as TranscriptCursorRow | null;
    return row ?? null;
  }

  forgetCursor(fileHash: string): void {
    this.db.query('DELETE FROM transcript_cursors WHERE file_hash = ?').run(fileHash);
  }

  upsertCursor(cursor: TranscriptCursorRow): void {
    this.db
      .query(
        `INSERT INTO transcript_cursors (file_hash, inode, byte_offset, account_name, provider, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(file_hash) DO UPDATE SET
           inode = excluded.inode,
           byte_offset = excluded.byte_offset,
           account_name = excluded.account_name,
           provider = excluded.provider,
           updated_at = excluded.updated_at`,
      )
      .run(
        cursor.fileHash,
        cursor.inode,
        cursor.byteOffset,
        cursor.accountName,
        cursor.provider,
        cursor.updatedAt,
      );
  }

  // --- Requests & Counters ---

  recordRequest(row: RequestStatRow): boolean {
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO requests
          (msg_id, ts, account_name, provider, model, input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.msgId,
        row.ts,
        row.accountName,
        row.provider,
        row.model,
        row.inputTokens,
        row.outputTokens,
        row.cachedTokens,
        row.cacheWriteTokens,
        row.reasoningTokens,
      );

    if (res.changes > 0) {
      this.db
        .query(
          `INSERT INTO counters (account_name, provider, total_requests, total_input, total_output, total_cached, last_seen_at)
           VALUES (?, ?, 1, ?, ?, ?, ?)
           ON CONFLICT(account_name) DO UPDATE SET
             provider = excluded.provider,
             total_requests = total_requests + 1,
             total_input = total_input + excluded.total_input,
             total_output = total_output + excluded.total_output,
             total_cached = total_cached + excluded.total_cached,
             last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`,
        )
        .run(
          row.accountName,
          row.provider,
          row.inputTokens + row.cacheWriteTokens,
          row.outputTokens,
          row.cachedTokens,
          row.ts,
        );
      return true;
    }
    return false;
  }

  getCounters(): Array<{
    accountName: string;
    provider: string;
    totalRequests: number;
    totalInput: number;
    totalOutput: number;
    totalCached: number;
    lastSeenAt: number;
  }> {
    return this.db
      .query(
        `SELECT account_name as accountName, provider, total_requests as totalRequests,
                total_input + (SELECT COALESCE(SUM(cached_tokens), 0) FROM requests
                               WHERE account_name = counters.account_name AND ${separateCache}) as totalInput, total_output as totalOutput,
                total_cached as totalCached, last_seen_at as lastSeenAt
         FROM counters ORDER BY total_requests DESC`,
      )
      .all() as any[];
  }

  getRecentRequests(opts: {
    limit?: number;
    account?: string;
    provider?: string;
    model?: string;
  } = {}): RequestStatRow[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (opts.account) {
      clauses.push('account_name = ?');
      params.push(opts.account);
    }
    if (opts.provider) {
      clauses.push('provider = ?');
      params.push(opts.provider);
    }
    if (opts.model) {
      clauses.push('model = ?');
      params.push(opts.model);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    params.push(limit);

    return this.db
      .query(
        `SELECT msg_id as msgId, ts, account_name as accountName, provider, model,
                ${requestInputSql} as inputTokens, output_tokens as outputTokens,
                cached_tokens as cachedTokens, cache_write_tokens as cacheWriteTokens,
                reasoning_tokens as reasoningTokens
         FROM requests ${where}
         ORDER BY ts DESC LIMIT ?`,
      )
      .all(...params) as RequestStatRow[];
  }

  getStatsSummary(days = 7, filters: { account?: string; provider?: string } = {}): {
    days: number;
    totals: {
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      cacheWriteTokens: number;
    };
    byAccount: Array<{
      accountName: string;
      provider: string;
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
    }>;
    daily: Array<{
      day: string;
      requests: number;
      inputTokens: number;
      outputTokens: number;
    }>;
  } {
    const since = Date.now() - Math.max(days, 1) * 86_400_000;
    const clauses = ['ts >= ?'];
    const params: any[] = [since];
    if (filters.account) {
      clauses.push('account_name = ?');
      params.push(filters.account);
    }
    if (filters.provider) {
      clauses.push('provider = ?');
      params.push(filters.provider);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;

    const totals = (this.db
      .query(
        `SELECT COUNT(*) as requests,
                COALESCE(SUM(${requestInputSql}), 0) as inputTokens,
                COALESCE(SUM(output_tokens), 0) as outputTokens,
                COALESCE(SUM(cached_tokens), 0) as cachedTokens,
                COALESCE(SUM(cache_write_tokens), 0) as cacheWriteTokens
         FROM requests ${where}`,
      )
      .get(...params) as any) ?? {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
    };

    const byAccount = this.db
      .query(
        `SELECT account_name as accountName, provider,
                COUNT(*) as requests,
                COALESCE(SUM(${requestInputSql}), 0) as inputTokens,
                COALESCE(SUM(output_tokens), 0) as outputTokens,
                COALESCE(SUM(cached_tokens), 0) as cachedTokens
         FROM requests ${where}
         GROUP BY account_name, provider
         ORDER BY requests DESC`,
      )
      .all(...params) as any[];

    const daily = this.db
      .query(
        `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch', 'localtime') as day,
                COUNT(*) as requests,
                COALESCE(SUM(${requestInputSql}), 0) as inputTokens,
                COALESCE(SUM(output_tokens), 0) as outputTokens
         FROM requests ${where}
         GROUP BY day ORDER BY day ASC`,
      )
      .all(...params) as any[];

    return { days, totals, byAccount, daily };
  }

  // --- Quotas & Poll State ---

  replaceQuotas(accountName: string, provider: string, windows: Omit<QuotaWindowRow, 'accountName' | 'provider'>[]): void {
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM quotas WHERE account_name = ?').run(accountName);
      const stmt = this.db.query(
        `INSERT INTO quotas (account_name, provider, window_label, used_pct, resets_at, window_start, fetched_at, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      windows.forEach((w, idx) => {
        stmt.run(accountName, provider, w.windowLabel, w.usedPct, w.resetsAt, w.windowStart, w.fetchedAt, idx);
        if (amountLabel.test(w.windowLabel)) return;
        const last = this.db.query(
          'SELECT ts, pct, resets_at FROM usage_history WHERE account = ? AND label = ? ORDER BY ts DESC, id DESC LIMIT 1',
        ).get(accountName, w.windowLabel) as { ts: number; pct: number; resets_at: string | null } | null;
        const reset = Date.parse(w.resetsAt ?? '');
        const resetsAt = Number.isFinite(reset) ? new Date(Math.round(reset / 60000) * 60000).toISOString() : null;
        if (last && last.pct === w.usedPct && last.resets_at === resetsAt && w.fetchedAt - last.ts < 3600000) return;
        this.db.query(
          'INSERT INTO usage_history (ts, account, provider, label, used, limit_value, pct, resets_at) VALUES (?, ?, ?, ?, ?, 100, ?, ?)',
        ).run(w.fetchedAt, accountName, provider, w.windowLabel, w.usedPct, w.usedPct, resetsAt);
      });
    });
    tx();
  }

  getQuotas(accountName?: string): QuotaWindowRow[] {
    if (accountName) {
      return this.db
        .query(
          `SELECT account_name as accountName, provider, window_label as windowLabel,
                  used_pct as usedPct, resets_at as resetsAt, window_start as windowStart,
                  fetched_at as fetchedAt
           FROM quotas WHERE account_name = ?
           ORDER BY sort_order ASC, window_label ASC`,
        )
        .all(accountName) as QuotaWindowRow[];
    }
    return this.db
      .query(
        `SELECT account_name as accountName, provider, window_label as windowLabel,
                used_pct as usedPct, resets_at as resetsAt, window_start as windowStart,
                fetched_at as fetchedAt
         FROM quotas
         ORDER BY account_name ASC, sort_order ASC, window_label ASC`,
      )
      .all() as QuotaWindowRow[];
  }

  getPollState(accountName: string): PollStateRow | null {
    const row = this.db
      .query(
        `SELECT account_name as accountName, next_poll_at as nextPollAt,
                backoff_until as backoffUntil, last_error as lastError,
                consecutive_failures as consecutiveFailures, resets_json as resetsJson
         FROM poll_state WHERE account_name = ?`,
      )
      .get(accountName) as (Omit<PollStateRow, 'resets'> & { resetsJson?: string | null }) | null;
    if (!row) return null;
    const { resetsJson, ...rest } = row;
    let resets: ResetCoupon[] | null = null;
    if (resetsJson) {
      try {
        const parsed = JSON.parse(resetsJson);
        if (Array.isArray(parsed)) resets = parsed;
      } catch {
        resets = null;
      }
    }
    return { ...rest, resets };
  }

  upsertPollState(state: PollStateRow): void {
    const preserveResets = state.resets === undefined ? 1 : 0;
    const resetsJson = state.resets == null ? null : JSON.stringify(state.resets);
    this.db
      .query(
        `INSERT INTO poll_state (account_name, next_poll_at, backoff_until, last_error, consecutive_failures, resets_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_name) DO UPDATE SET
           next_poll_at = excluded.next_poll_at,
           backoff_until = excluded.backoff_until,
           last_error = excluded.last_error,
           consecutive_failures = excluded.consecutive_failures,
           resets_json = CASE WHEN ? = 1 THEN poll_state.resets_json ELSE excluded.resets_json END`,
      )
      .run(
        state.accountName,
        state.nextPollAt,
        state.backoffUntil,
        state.lastError,
        state.consecutiveFailures,
        resetsJson,
        preserveResets,
      );
  }

  // --- Unified Session Search (FTS5) ---

  upsertSession(
    session: SessionRecord,
    appendBody?: string,
    options: { reset?: boolean } = {},
  ): void {
    const tx = this.db.transaction(() => {
      if (options.reset) {
        this.db
          .query('DELETE FROM session_search WHERE account_name = ? AND session_id = ?')
          .run(session.accountName, session.sessionId);
      }

      const existing = options.reset
        ? null
        : (this.db
            .query(
              `SELECT started_at as startedAt, first_prompt as firstPrompt, title, message_count as messageCount
               FROM sessions WHERE account_name = ? AND session_id = ?`,
            )
            .get(session.accountName, session.sessionId) as {
            startedAt: number;
            firstPrompt: string;
            title: string;
            messageCount: number;
          } | null);

      const startedAt = existing && existing.startedAt > 0
        ? Math.min(existing.startedAt, session.startedAt || existing.startedAt)
        : session.startedAt;
      const firstPrompt = existing?.firstPrompt || session.firstPrompt;
      const title = existing?.title || session.title || firstPrompt.slice(0, 100);
      const messageCount = (existing?.messageCount ?? 0) + session.messageCount;

      this.db
        .query(
          `INSERT INTO sessions
            (session_id, account_name, provider, cwd, project_name, title, first_prompt, started_at, updated_at, message_count, file_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_name, session_id) DO UPDATE SET
             cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE cwd END,
             project_name = CASE WHEN excluded.project_name != '' THEN excluded.project_name ELSE project_name END,
             title = CASE WHEN title = '' THEN excluded.title ELSE title END,
             first_prompt = CASE WHEN first_prompt = '' THEN excluded.first_prompt ELSE first_prompt END,
             started_at = ?,
             updated_at = MAX(updated_at, excluded.updated_at),
             message_count = ?,
             file_path = excluded.file_path`,
        )
        .run(
          session.sessionId,
          session.accountName,
          session.provider,
          session.cwd,
          session.projectName,
          title,
          firstPrompt,
          startedAt,
          session.updatedAt,
          messageCount,
          session.filePath,
          startedAt,
          messageCount,
        );

      if (appendBody && appendBody.trim()) {
        this.db
          .query(
            `INSERT INTO session_search (session_id, account_name, provider, project_name, title, body)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            session.sessionId,
            session.accountName,
            session.provider,
            session.projectName,
            title,
            appendBody,
          );
      }
    });
    tx();
  }

  removeIndexedSession(account: string, id: string) {
    this.db.transaction(() => {
      this.db.run('DELETE FROM sessions WHERE account_name = ? AND session_id = ?', [account, id]);
      this.db.run('DELETE FROM session_search WHERE account_name = ? AND session_id = ?', [account, id]);
    })();
  }

  clearSystemSessions(): void {
    this.db.transaction(() => {
      for (const table of ['session_search', 'sessions', 'transcript_cursors']) {
        this.db.run(`DELETE FROM ${table} WHERE account_name GLOB 'system:*'`);
      }
    })();
  }

  /** Drop index rows of sessions whose file is gone (deleted or cleaned up by the harness). */
  pruneSessions(fileExists: (filePath: string) => boolean): string[] {
    const rows = this.db.query('SELECT session_id as sessionId, account_name as accountName, file_path as filePath FROM sessions').all() as {
      sessionId: string;
      accountName: string;
      filePath: string;
    }[];
    const removed: string[] = [];
    for (const row of rows) {
      if (!row.filePath || fileExists(row.filePath)) continue;
      this.db.query('DELETE FROM sessions WHERE account_name = ? AND session_id = ?').run(row.accountName, row.sessionId);
      this.db.query('DELETE FROM session_search WHERE account_name = ? AND session_id = ?').run(row.accountName, row.sessionId);
      removed.push(row.filePath);
    }
    return removed;
  }

  searchSessions(opts: {
    query?: string;
    account?: string;
    provider?: string;
    project?: string;
    idPrefix?: string;
    limit?: number;
  } = {}): SessionSearchHit[] {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    // Each scan appends a separate FTS row. Match all terms within a session,
    // even if they occur in different chunks. Quote user text as FTS literals.
    const terms = (opts.query ?? '').split(/[\s\0]+/).filter(Boolean)
      .map((term) => `"${term.replace(/"/g, '""')}"*`);
    if (terms.length) {
      clauses.push('session_search MATCH term.value');
      params.push(JSON.stringify(terms));
    }
    if (opts.account) {
      clauses.push('s.account_name = ?');
      params.push(opts.account);
    }
    if (opts.provider) {
      clauses.push('s.provider = ?');
      params.push(opts.provider);
    }
    if (opts.project) {
      clauses.push('s.project_name LIKE ?');
      params.push(`%${opts.project}%`);
    }
    let exactFirst = '';
    if (opts.idPrefix) {
      const prefix = `?${params.push(opts.idPrefix)}`;
      clauses.push(`substr(s.session_id, 1, length(${prefix})) = ${prefix}`);
      exactFirst = `s.session_id = ${prefix} DESC, `;
    }
    params.push(limit);
    const fields = `s.session_id as sessionId, s.account_name as accountName, s.provider,
                    s.cwd, s.project_name as projectName, s.title, s.first_prompt as firstPrompt,
                    s.started_at as startedAt, s.updated_at as updatedAt,
                    s.message_count as messageCount, s.file_path as filePath`;
    if (!terms.length) {
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      return this.db.query(
        `SELECT ${fields}, s.first_prompt as snippet
         FROM sessions s ${where}
         ORDER BY ${exactFirst}s.updated_at DESC, s.rowid DESC LIMIT ?`,
      ).all(...params) as SessionSearchHit[];
    }

    // SQLite takes bare columns from the row with MIN(rank), the best matching chunk.
    // snippet() requires a live FTS cursor, so compute it only for the selected page.
    return this.db.query(
      `WITH hits AS MATERIALIZED (
         SELECT session_search.rowid AS chunk, s.rowid AS session, MIN(rank) AS score
         FROM json_each(?1) term CROSS JOIN session_search
         JOIN sessions s USING (account_name, session_id)
         WHERE ${clauses.join(' AND ')}
         GROUP BY s.rowid HAVING COUNT(DISTINCT term.key) = json_array_length(?1)
         ORDER BY ${exactFirst}score, s.updated_at DESC, s.rowid DESC LIMIT ?
       )
       SELECT ${fields}, snippet(session_search, 5, '[', ']', '...', 24) AS snippet
       FROM hits
       JOIN sessions s ON s.rowid = hits.session
       JOIN session_search ON session_search.rowid = hits.chunk
       WHERE session_search MATCH ?
       ORDER BY ${exactFirst}hits.score, s.updated_at DESC, s.rowid DESC`,
    ).all(...params, terms.join(' OR ')) as SessionSearchHit[];
  }

  renameAccountData(oldName: string, newName: string): void {
    const tx = this.db.transaction(() => {
      this.db.query('UPDATE usage_history SET account = ? WHERE account = ?').run(newName, oldName);
      this.db.query('UPDATE quotas SET account_name = ? WHERE account_name = ?').run(newName, oldName);
      this.db.query('UPDATE poll_state SET account_name = ? WHERE account_name = ?').run(newName, oldName);
      this.db.query('UPDATE transcript_cursors SET account_name = ? WHERE account_name = ?').run(newName, oldName);
      this.db.query('UPDATE requests SET account_name = ? WHERE account_name = ?').run(newName, oldName);
      this.db.query('UPDATE counters SET account_name = ? WHERE account_name = ?').run(newName, oldName);
      this.db.query('UPDATE sessions SET account_name = ? WHERE account_name = ?').run(newName, oldName);
      this.db.query('UPDATE session_search SET account_name = ? WHERE account_name = ?').run(newName, oldName);
      this.db.query('UPDATE calendar_events SET account_name = ? WHERE account_name = ?').run(newName, oldName);
    });
    tx();
  }

  getAccountTokenWindows(now = Date.now()): {
    now: number;
    windows: {
      '5h': Record<string, { requests: number; input: number; output: number; cached: number }>;
      daily: Record<string, { requests: number; input: number; output: number; cached: number }>;
      weekly: Record<string, { requests: number; input: number; output: number; cached: number }>;
    };
  } {
    const queryWindow = (sinceMs: number) => {
      const rows = this.db
        .query(
          `SELECT account_name as accountName,
                  COUNT(*) as requests,
                  COALESCE(SUM(${requestInputSql}), 0) as input,
                  COALESCE(SUM(output_tokens), 0) as output,
                  COALESCE(SUM(cached_tokens), 0) as cached
           FROM requests
           WHERE ts >= ?
           GROUP BY account_name`,
        )
        .all(sinceMs) as Array<{
        accountName: string;
        requests: number;
        input: number;
        output: number;
        cached: number;
      }>;
      const out: Record<string, { requests: number; input: number; output: number; cached: number }> = {};
      for (const r of rows) {
        out[r.accountName] = {
          requests: r.requests,
          input: r.input,
          output: r.output,
          cached: r.cached,
        };
      }
      return out;
    };

    return {
      now,
      windows: {
        '5h': queryWindow(now - 5 * 3600_000),
        daily: queryWindow(now - 24 * 3600_000),
        weekly: queryWindow(now - 7 * 86_400_000),
      },
    };
  }

  deleteAccountData(accountName: string): void {
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM usage_history WHERE account = ?').run(accountName);
      this.db.query('DELETE FROM quotas WHERE account_name = ?').run(accountName);
      this.db.query('DELETE FROM poll_state WHERE account_name = ?').run(accountName);
      this.db.query('DELETE FROM transcript_cursors WHERE account_name = ?').run(accountName);
      this.db.query('DELETE FROM sessions WHERE account_name = ?').run(accountName);
      this.db.query('DELETE FROM session_search WHERE account_name = ?').run(accountName);
      this.db.query('DELETE FROM calendar_events WHERE account_name = ?').run(accountName);
    });
    tx();
  }

  // --- Automations (Google Calendar events & Slack run logs) ---

  findNearbyCalendarEvent(
    ruleId: string,
    accountName: string,
    windowLabel: string,
    resetsAtMs: number,
    toleranceMs = 5 * 60_000,
    target?: { googleAccountId: string; calendarId: string },
  ): CalendarEventRow | null {
    const extraWhere = target ? 'AND google_account_id = ? AND calendar_id = ?' : '';
    const params: (string | number)[] = [ruleId, accountName, windowLabel, resetsAtMs, toleranceMs];
    if (target) params.push(target.googleAccountId, target.calendarId);
    params.push(resetsAtMs);
    const row = this.db
      .query(
        `SELECT rule_id as ruleId, account_name as accountName, window_label as windowLabel,
                resets_at_ms as resetsAtMs, google_account_id as googleAccountId,
                calendar_id as calendarId, event_id as eventId, synced_at as syncedAt,
                fingerprint
         FROM calendar_events
         WHERE rule_id = ? AND account_name = ? AND window_label = ?
           AND ABS(resets_at_ms - ?) <= ?
           ${extraWhere}
         ORDER BY ABS(resets_at_ms - ?) ASC
         LIMIT 1`,
      )
      .get(...params) as CalendarEventRow | null;
    return row ?? null;
  }

  upsertCalendarEvent(row: CalendarEventRow, replaceOldResetMs?: number): void {
    const tx = this.db.transaction(() => {
      if (replaceOldResetMs !== undefined && replaceOldResetMs !== row.resetsAtMs) {
        this.db
          .query(
            `DELETE FROM calendar_events
             WHERE rule_id = ? AND account_name = ? AND window_label = ? AND resets_at_ms = ?`,
          )
          .run(row.ruleId, row.accountName, row.windowLabel, replaceOldResetMs);
      }
      this.db
        .query(
          `INSERT INTO calendar_events
            (rule_id, account_name, window_label, resets_at_ms, google_account_id, calendar_id, event_id, synced_at, fingerprint)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(rule_id, account_name, window_label, resets_at_ms) DO UPDATE SET
             google_account_id = excluded.google_account_id,
             calendar_id = excluded.calendar_id,
             event_id = excluded.event_id,
             synced_at = excluded.synced_at,
             fingerprint = excluded.fingerprint`,
        )
        .run(
          row.ruleId,
          row.accountName,
          row.windowLabel,
          row.resetsAtMs,
          row.googleAccountId,
          row.calendarId,
          row.eventId,
          row.syncedAt,
          row.fingerprint ?? null,
        );
    });
    tx();
  }

  listFutureCouponEvents(nowMs: number): CalendarEventRow[] {
    return this.db
      .query(
        `SELECT rule_id as ruleId, account_name as accountName, window_label as windowLabel,
                resets_at_ms as resetsAtMs, google_account_id as googleAccountId,
                calendar_id as calendarId, event_id as eventId, synced_at as syncedAt,
                fingerprint
         FROM calendar_events
         WHERE resets_at_ms > ? AND window_label LIKE 'coupon:%'
         ORDER BY synced_at DESC`,
      )
      .all(nowMs) as CalendarEventRow[];
  }

  deleteCalendarEventRow(ruleId: string, accountName: string, windowLabel: string, resetsAtMs: number): void {
    this.db
      .query(
        `DELETE FROM calendar_events
         WHERE rule_id = ? AND account_name = ? AND window_label = ? AND resets_at_ms = ?`,
      )
      .run(ruleId, accountName, windowLabel, resetsAtMs);
  }

  listCalendarEvents(limit = 50): CalendarEventRow[] {
    return this.db
      .query(
        `SELECT rule_id as ruleId, account_name as accountName, window_label as windowLabel,
                resets_at_ms as resetsAtMs, google_account_id as googleAccountId,
                calendar_id as calendarId, event_id as eventId, synced_at as syncedAt
         FROM calendar_events
         ORDER BY resets_at_ms DESC
         LIMIT ?`,
      )
      .all(Math.min(Math.max(limit, 1), 200)) as CalendarEventRow[];
  }

  recordAutomationRun(kind: 'calendar' | 'slack', runKey: string, status: 'ok' | 'error', message: string, ts = Date.now()): void {
    this.db
      .query(
        `INSERT INTO automation_runs (kind, run_key, status, message, ts) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(kind, runKey, status, message, ts);
  }

  hasSuccessfulRun(kind: 'calendar' | 'slack', runKey: string): boolean {
    const row = this.db
      .query(`SELECT 1 FROM automation_runs WHERE kind = ? AND run_key = ? AND status = 'ok' LIMIT 1`)
      .get(kind, runKey);
    return Boolean(row);
  }

  getRecentAutomationRuns(kind?: 'calendar' | 'slack', limit = 10): AutomationRunRow[] {
    const lim = Math.min(Math.max(limit, 1), 100);
    if (kind) {
      return this.db
        .query(
          `SELECT id, kind, run_key as runKey, status, message, ts
           FROM automation_runs WHERE kind = ? ORDER BY ts DESC, id DESC LIMIT ?`,
        )
        .all(kind, lim) as AutomationRunRow[];
    }
    return this.db
      .query(
        `SELECT id, kind, run_key as runKey, status, message, ts
         FROM automation_runs ORDER BY ts DESC, id DESC LIMIT ?`,
      )
      .all(lim) as AutomationRunRow[];
  }
}

// Also works on an explicitly selected read-only v1 database.
export function readUsageHistory(db: Database, filter: {
  from: number; to: number;
  account?: string; provider?: string;
  accounts?: string[]; providers?: string[];
  window?: string; limit?: number;
  includeLatestQuotas?: boolean;
}): UsagePoint[] {
  if (filter.accounts !== undefined && filter.accounts.length === 0 && !filter.account) return [];
  if (filter.providers !== undefined && filter.providers.length === 0 && !filter.provider) return [];
  const where = ['ts BETWEEN ? AND ?', "label NOT LIKE 'credits $%'", "label NOT LIKE 'Extra $%'"];
  const params: (number | string)[] = [filter.from, filter.to];
  const accounts = [...new Set([...(filter.accounts ?? []), ...(filter.account ? [filter.account] : [])].map((s) => s.trim()).filter(Boolean))];
  const providers = [...new Set([...(filter.providers ?? []), ...(filter.provider ? [filter.provider] : [])].map((s) => s.trim()).filter(Boolean))];
  if (accounts.length === 1) {
    where.push('account = ?');
    params.push(accounts[0]!);
  } else if (accounts.length > 1) {
    where.push(`account IN (${accounts.map(() => '?').join(', ')})`);
    params.push(...accounts);
  }
  if (providers.length === 1) {
    where.push('provider = ?');
    params.push(providers[0]!);
  } else if (providers.length > 1) {
    where.push(`provider IN (${providers.map(() => '?').join(', ')})`);
    params.push(...providers);
  }
  if (filter.window) {
    where.push('label = ?');
    params.push(filter.window);
  }
  const rows = db.query(
    `SELECT ts, account, provider, label, pct, resets_at as resetsAt FROM usage_history
     WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`,
  ).all(...params, filter.limit ?? -1) as UsagePoint[];

  if (!filter.includeLatestQuotas) return rows;

  // Merge each account/window's latest observed `quotas` snapshot (within [from, to])
  // when newer than the newest recorded `usage_history` heartbeat, so flat series
  // extend to their actual latest poll timestamp without storing duplicate history rows.
  const qWhere = ['fetched_at BETWEEN ? AND ?', "window_label NOT LIKE 'credits $%'", "window_label NOT LIKE 'Extra $%'"];
  const qParams: (number | string)[] = [filter.from, filter.to];
  if (accounts.length === 1) {
    qWhere.push('account_name = ?');
    qParams.push(accounts[0]!);
  } else if (accounts.length > 1) {
    qWhere.push(`account_name IN (${accounts.map(() => '?').join(', ')})`);
    qParams.push(...accounts);
  }
  if (providers.length === 1) {
    qWhere.push('provider = ?');
    qParams.push(providers[0]!);
  } else if (providers.length > 1) {
    qWhere.push(`provider IN (${providers.map(() => '?').join(', ')})`);
    qParams.push(...providers);
  }
  if (filter.window) {
    qWhere.push('window_label = ?');
    qParams.push(filter.window);
  }

  const maxTs = new Map<string, number>();
  for (const r of rows) {
    const k = `${r.account}\0${r.label}`;
    const prev = maxTs.get(k);
    if (prev === undefined || r.ts > prev) maxTs.set(k, r.ts);
  }

  let added = false;
  try {
    const latest = db.query(
      `SELECT fetched_at as ts, account_name as account, provider, window_label as label, used_pct as pct, resets_at as resetsAt
       FROM quotas WHERE ${qWhere.join(' AND ')}`,
    ).all(...qParams) as UsagePoint[];
    for (const q of latest) {
      if (amountLabel.test(q.label)) continue;
      const k = `${q.account}\0${q.label}`;
      if ((maxTs.get(k) ?? -Infinity) >= q.ts) continue;
      const reset = Date.parse(q.resetsAt ?? '');
      const resetsAt = Number.isFinite(reset) ? new Date(Math.round(reset / 60000) * 60000).toISOString() : null;
      rows.push({ ...q, resetsAt });
      maxTs.set(k, q.ts);
      added = true;
    }
  } catch {
    // Ignore on legacy/partial schemas without a `quotas` table
  }
  if (added) rows.sort((a, b) => b.ts - a.ts);
  return rows;
}
