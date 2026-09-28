// SQLite-backed per-request stats for the gateway.
//
// Every inference request lands one row in `requests` (input/output/cached/
// reasoning tokens, model, agent, status, duration), `counters` keeps the
// all-time per-account rollups, and `quotas` keeps the latest provider quota
// windows. The DB file lives in the asx config dir, which is bind-mounted
// into the vault container, so history survives restarts and recreates.
//
// `node:sqlite` needs Node 22.5+ (the vault image pins node:24). When the DB
// cannot be opened the log degrades to memory-only rather than crashing.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { getAsxConfigDir } from '../utils/platform.js';
import { dlog } from '../utils/log.js';
import { currentRequestContext } from './request-context.js';
import type { AccountUsageStats, QuotaWindow } from './types.js';

export type RequestStatus = 'ok' | 'upstream_error' | 'client_cancelled' | 'error';

export interface RequestRecord {
  ts?: number;
  account: string;
  provider: string;
  model?: string;
  /** Agent/harness that sent the request (codex, claude, cursor, devin, ...). */
  source?: string;
  stream?: boolean;
  status?: RequestStatus;
  httpStatus?: number;
  input?: number;
  output?: number;
  cached?: number;
  reasoning?: number;
  durationMs?: number;
  error?: string;
  /** Inbound key id; defaults to the request context (request-context.ts). */
  keyId?: string;
  /** Normalized endpoint (`POST /v1/messages`); defaults to the request context. */
  endpoint?: string;
  /** asx launch session (session token); defaults to the request context. */
  sessionId?: string;
}

export interface SessionRecord {
  id: string;
  keyId: string;
  harness: string;
  profile: string;
  host: string;
  cwd: string;
  client: string;
  createdAt: number;
  lastUsedAt: number;
  endedAt: number | null;
  endReason: string | null;
}

export interface SessionUsageRow extends SessionRecord {
  requests: number;
  input: number;
  output: number;
  errors: number;
  lastRequestTs: number | null;
  accounts: string[];
  models: string[];
}

export interface TokenTotals {
  requests: number;
  input: number;
  output: number;
  cached: number;
  reasoning: number;
}

export interface GroupedTotals extends TokenTotals {
  key: string;
  /** Requests whose status is not `ok`. */
  errors?: number;
  /** Mean duration of requests that recorded one (ms). */
  avgMs?: number | null;
  lastTs?: number;
}

export interface DailyTotals extends TokenTotals {
  day: string; // YYYY-MM-DD UTC
}

export interface RequestRow extends TokenTotals {
  id: number;
  ts: number;
  account: string;
  provider: string;
  model: string;
  source: string;
  stream: boolean;
  status: string;
  httpStatus: number | null;
  durationMs: number | null;
  error: string | null;
  keyId?: string;
  endpoint?: string;
  sessionId?: string;
}

export interface StatsFilter {
  account?: string;
  provider?: string;
  model?: string;
  status?: string;
  keyId?: string;
  endpoint?: string;
  sessionId?: string;
}

/** One quota-window observation, recorded each time provider usage is refreshed. */
export interface UsageHistoryRow {
  id: number;
  ts: number;
  account: string;
  provider: string;
  /** Quota window label, e.g. `5h`, `7d`, `total`, `monthly`. */
  label: string;
  used: number;
  limit: number;
  /** used/limit*100 clamped to 0..100 (0 when limit is unusable). */
  pct: number;
  resetsAt: string | null;
}

export interface UsageHistoryFilter {
  account?: string;
  provider?: string;
  label?: string;
  sinceMs?: number;
  untilMs?: number;
  /** Latest N rows (after filtering). */
  limit?: number;
}

// Even when nothing changed, re-record a window at least this often so flat
// lines still have points across a chart range.
export const USAGE_HISTORY_HEARTBEAT_MS = 60 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  account TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  stream INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  http_status INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts);
CREATE INDEX IF NOT EXISTS idx_requests_account_ts ON requests(account, ts);
CREATE TABLE IF NOT EXISTS counters (
  account TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT '',
  requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS quotas (
  account TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  windows_json TEXT NOT NULL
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
CREATE INDEX IF NOT EXISTS idx_usage_history_ts ON usage_history(ts);
CREATE INDEX IF NOT EXISTS idx_usage_history_account_ts ON usage_history(account, ts);
CREATE TABLE IF NOT EXISTS usage_cache (
  account TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL,
  text TEXT NOT NULL
);
`;

function sessionFromRow(r: any): SessionRecord {
  return {
    id: String(r.id), keyId: String(r.key_id ?? ''), harness: String(r.harness ?? ''), profile: String(r.profile ?? ''),
    host: String(r.host ?? ''), cwd: String(r.cwd ?? ''), client: String(r.client ?? ''),
    createdAt: Number(r.created_at), lastUsedAt: Number(r.last_used_at),
    endedAt: r.ended_at == null ? null : Number(r.ended_at), endReason: r.end_reason ?? null,
  };
}

function int(v: unknown, fb = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fb;
}

/** Hide node:sqlite's ExperimentalWarning on Node 22/24.x. Other warnings still print. */
function silenceSqliteExperimentalWarning(): void {
  const emit = process.emit.bind(process);
  (process as any).emit = function (event: string, ...args: unknown[]) {
    if (event === 'warning') {
      const w = args[0] as { message?: string; name?: string } | string | undefined;
      const msg = typeof w === 'object' ? w?.message : String(w ?? '');
      if (typeof msg === 'string' && msg.includes('SQLite is an experimental feature')) return false;
    }
    return (emit as any)(event, ...args);
  };
}

export function defaultStatsDbPath(): string {
  if (process.env.ASX_STATS_DB) return process.env.ASX_STATS_DB;
  // Unit tests must never touch the user's real stats DB.
  if (process.env.VITEST) return ':memory:';
  return path.join(getAsxConfigDir(), 'stats.sqlite');
}

/** Legacy JSON stats (pre-sqlite). Migrated once, then renamed aside. */
export function legacyStatsJsonPath(): string {
  if (process.env.ASX_STATS_LEGACY_JSON) return process.env.ASX_STATS_LEGACY_JSON;
  return path.join(os.homedir(), '.asx', 'gateway-stats.json');
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

function hasSqliteHeader(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(SQLITE_MAGIC.length);
    return fs.readSync(fd, buf, 0, buf.length, 0) === buf.length && buf.equals(SQLITE_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type Db = {
  exec(sql: string): void;
  prepare(sql: string): { get(...p: any[]): any; all(...p: any[]): any[]; run(...p: any[]): unknown };
  close(): void;
};

export class RequestLog {
  private db: Db | null = null;
  readonly dbPath: string;
  readonly memoryOnly: boolean;

  constructor(dbPath?: string) {
    this.dbPath = dbPath || defaultStatsDbPath();
    this.memoryOnly = this.dbPath === ':memory:';
    this.open();
  }

  private open(): void {
    let DatabaseSync: any;
    try {
      // node:sqlite (Node 22.5+). Lazy createRequire keeps ESM/vite bundles
      // working and degrades gracefully where sqlite is unavailable.
      silenceSqliteExperimentalWarning();
      DatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
    } catch (e: any) {
      dlog(`[stats] node:sqlite unavailable (${e?.message || e}) — stats memory-only`);
      return;
    }
    let lastErr: any;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        this.db = this.tryOpen(DatabaseSync);
        this.maybeMigrateLegacy();
        return;
      } catch (e: any) {
        try { (this.db as any)?.close?.(); } catch {}
        this.db = null;
        lastErr = e;
        // "not a database" on a file that still starts with the SQLite magic is
        // a torn read of a concurrent write (the host CLI and the vault
        // container share this file without shared locks) — retry, never
        // treat it as corruption.
        if (this.memoryOnly || !/not a database/i.test(e?.message || '') || !hasSqliteHeader(this.dbPath)) break;
        sleepSync(250);
      }
    }
    const msg = String(lastErr?.message || lastErr);
    // A file that isn't a sqlite DB (e.g. zero-filled by a crashed or
    // preallocated write) can never recover — move it aside once and
    // recreate, rather than silently running memory-only forever.
    if (!this.memoryOnly && /not a database/i.test(msg) && fs.existsSync(this.dbPath) && !hasSqliteHeader(this.dbPath)) {
      try {
        const aside = `${this.dbPath}.corrupt-${Date.now()}`;
        for (const suffix of ['', '-wal', '-shm']) {
          const f = this.dbPath + suffix;
          if (fs.existsSync(f)) fs.renameSync(f, aside + suffix);
        }
        dlog(`[stats] ${this.dbPath} is not a sqlite database — moved aside, recreating`);
        this.db = this.tryOpen(DatabaseSync);
        this.maybeMigrateLegacy();
      } catch (e2: any) {
        dlog(`[stats] recreate failed (${e2?.message || e2}) — stats memory-only`);
        this.db = null;
      }
    } else {
      dlog(`[stats] cannot open ${this.dbPath} (${msg}) — stats memory-only`);
    }
  }

  private tryOpen(DatabaseSync: any): Db {
    if (!this.memoryOnly) fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    try { db.exec('PRAGMA journal_mode = WAL'); } catch {}
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch {}
    try { db.exec('PRAGMA synchronous = NORMAL'); } catch {}
    db.exec(SCHEMA);
    // Added with the admin page: which inbound key and endpoint made each request.
    const cols = new Set((db.prepare('PRAGMA table_info(requests)').all() as any[]).map((c) => String(c.name)));
    if (!cols.has('key_id')) db.exec("ALTER TABLE requests ADD COLUMN key_id TEXT NOT NULL DEFAULT ''");
    if (!cols.has('endpoint')) db.exec("ALTER TABLE requests ADD COLUMN endpoint TEXT NOT NULL DEFAULT ''");
    db.exec('CREATE INDEX IF NOT EXISTS idx_requests_key_ts ON requests(key_id, ts)');
    // Per-launch session tokens (`asx <harness>`): requests name their session.
    if (!cols.has('session_id')) db.exec("ALTER TABLE requests ADD COLUMN session_id TEXT NOT NULL DEFAULT ''");
    db.exec('CREATE INDEX IF NOT EXISTS idx_requests_session_ts ON requests(session_id, ts)');
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      key_id TEXT NOT NULL DEFAULT '',
      harness TEXT NOT NULL DEFAULT '',
      profile TEXT NOT NULL DEFAULT '',
      host TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      client TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_reason TEXT
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at)');
    return db;
  }

  get ready(): boolean {
    return this.db != null;
  }

  close(): void {
    try { this.db?.close(); } catch {}
    this.db = null;
  }

  /** One-time import of ~/.asx/gateway-stats.json counters + quotas. */
  private maybeMigrateLegacy(): void {
    if (!this.db) return;
    try {
      const row = this.db.prepare('SELECT COUNT(*) AS n FROM counters').get() as any;
      if (row && Number(row.n) > 0) return;
      const legacyPath = legacyStatsJsonPath();
      if (!fs.existsSync(legacyPath)) return;
      const data = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
      if (!Array.isArray(data) || !data.length) return;
      const now = Date.now();
      for (const item of data) {
        if (!item || typeof item.accountName !== 'string') continue;
        const legacy = (item as any).quota;
        const quotas = Array.isArray(item.quotas) ? item.quotas : legacy ? [legacy] : [];
        this.db.prepare(
          `INSERT OR IGNORE INTO counters
           (account, provider, requests, input_tokens, output_tokens, cached_tokens, reasoning_tokens, last_used_at)
           VALUES (?, ?, ?, ?, ?, 0, 0, ?)`,
        ).run(
          item.accountName, String(item.provider || ''),
          int(item.requestCount), int(item.promptTokens), int(item.completionTokens),
          item.lastUsedAt ? Date.parse(item.lastUsedAt) || now : now,
        );
        if (quotas.length) {
          this.db.prepare(
            'INSERT OR REPLACE INTO quotas (account, provider, updated_at, windows_json) VALUES (?, ?, ?, ?)',
          ).run(item.accountName, String(item.provider || ''), now, JSON.stringify(quotas));
        }
      }
      try { fs.renameSync(legacyPath, `${legacyPath}.migrated`); } catch {}
      dlog(`[stats] migrated legacy ${legacyPath}`);
    } catch (e: any) {
      dlog(`[stats] legacy migration skipped: ${e?.message || e}`);
    }
  }

  recordRequest(r: RequestRecord): void {
    if (!this.db || !r.account) return;
    const ts = int(r.ts ?? Date.now(), Date.now());
    const input = int(r.input);
    const output = int(r.output);
    const cached = int(r.cached);
    const reasoning = int(r.reasoning);
    const status = r.status || 'ok';
    const httpStatus = r.httpStatus ?? null;
    const durationMs = r.durationMs != null ? int(r.durationMs) : null;
    const error = r.error ? String(r.error).slice(0, 500) : null;
    const provider = String(r.provider || '');
    const model = String(r.model || '');
    const source = String(r.source || '');
    const ctx = currentRequestContext();
    const keyId = String(r.keyId ?? ctx?.keyId ?? '');
    const endpoint = String(r.endpoint ?? ctx?.endpoint ?? '');
    const sessionId = String(r.sessionId ?? ctx?.sessionId ?? '');
    try {
      // node:sqlite has no transaction() helper — BEGIN/COMMIT explicitly so
      // the request row and its counter rollup stay atomic.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare(
          `INSERT INTO requests
           (ts, account, provider, model, source, stream, status, http_status,
            input_tokens, output_tokens, cached_tokens, reasoning_tokens, duration_ms, error, key_id, endpoint, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(ts, r.account, provider, model, source, r.stream ? 1 : 0, status, httpStatus,
          input, output, cached, reasoning, durationMs, error, keyId, endpoint, sessionId);
        this.db.prepare(
          `INSERT INTO counters (account, provider, requests, input_tokens, output_tokens, cached_tokens, reasoning_tokens, last_used_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?)
           ON CONFLICT(account) DO UPDATE SET
             provider = excluded.provider,
             requests = requests + 1,
             input_tokens = input_tokens + excluded.input_tokens,
             output_tokens = output_tokens + excluded.output_tokens,
             cached_tokens = cached_tokens + excluded.cached_tokens,
             reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
             last_used_at = excluded.last_used_at`,
        ).run(r.account, provider, input, output, cached, reasoning, ts);
        this.db.exec('COMMIT');
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch {}
        throw e;
      }
    } catch (e: any) {
      dlog(`[stats] recordRequest failed: ${e?.message || e}`);
    }
  }

  private filterClause(f: StatsFilter = {}, alias = ''): { where: string; params: any[] } {
    const pre = alias ? `${alias}.` : '';
    const conds: string[] = [];
    const params: any[] = [];
    if (f.account) { conds.push(`${pre}account = ?`); params.push(f.account); }
    if (f.provider) { conds.push(`${pre}provider = ?`); params.push(f.provider); }
    if (f.model) { conds.push(`${pre}model = ?`); params.push(f.model); }
    if (f.status) { conds.push(`${pre}status = ?`); params.push(f.status); }
    if (f.keyId != null) { conds.push(`${pre}key_id = ?`); params.push(f.keyId); }
    if (f.endpoint) { conds.push(`${pre}endpoint = ?`); params.push(f.endpoint); }
    if (f.sessionId != null) { conds.push(`${pre}session_id = ?`); params.push(f.sessionId); }
    return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
  }

  getTotals(sinceMs?: number, f: StatsFilter = {}): TokenTotals {
    const zero: TokenTotals = { requests: 0, input: 0, output: 0, cached: 0, reasoning: 0 };
    if (!this.db) return zero;
    const { where, params } = this.filterClause(f);
    const extra = sinceMs != null ? `${where ? ' AND' : 'WHERE'} ts >= ?` : '';
    try {
      const row = this.db.prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output,
                COALESCE(SUM(cached_tokens),0) AS cached, COALESCE(SUM(reasoning_tokens),0) AS reasoning
         FROM requests ${where}${extra}`,
      ).get(...params, ...(sinceMs != null ? [sinceMs] : [])) as any;
      if (!row) return zero;
      return {
        requests: int(row.requests), input: int(row.input), output: int(row.output),
        cached: int(row.cached), reasoning: int(row.reasoning),
      };
    } catch {
      return zero;
    }
  }

  private grouped(col: 'account' | 'provider' | 'model' | 'source' | 'key_id' | 'endpoint', sinceMs?: number, f: StatsFilter = {}): GroupedTotals[] {
    if (!this.db) return [];
    const { where, params } = this.filterClause(f);
    const extra = sinceMs != null ? `${where ? ' AND' : 'WHERE'} ts >= ?` : '';
    try {
      const rows = this.db.prepare(
        `SELECT ${col} AS key, COUNT(*) AS requests,
                COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output,
                COALESCE(SUM(cached_tokens),0) AS cached, COALESCE(SUM(reasoning_tokens),0) AS reasoning,
                SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors,
                AVG(duration_ms) AS avg_ms, MAX(ts) AS last_ts
         FROM requests ${where}${extra}
         GROUP BY ${col} ORDER BY requests DESC`,
      ).all(...params, ...(sinceMs != null ? [sinceMs] : [])) as any[];
      return rows.map((r) => ({
        key: String(r.key ?? ''), requests: int(r.requests), input: int(r.input),
        output: int(r.output), cached: int(r.cached), reasoning: int(r.reasoning),
        errors: int(r.errors), avgMs: r.avg_ms == null ? null : Math.round(Number(r.avg_ms)), lastTs: int(r.last_ts),
      }));
    } catch {
      return [];
    }
  }

  getByAccount(sinceMs?: number, f: StatsFilter = {}): GroupedTotals[] {
    return this.grouped('account', sinceMs, f);
  }

  getByModel(sinceMs?: number, f: StatsFilter = {}): GroupedTotals[] {
    return this.grouped('model', sinceMs, f);
  }

  getByProvider(sinceMs?: number, f: StatsFilter = {}): GroupedTotals[] {
    return this.grouped('provider', sinceMs, f);
  }

  getByKey(sinceMs?: number, f: StatsFilter = {}): GroupedTotals[] {
    return this.grouped('key_id', sinceMs, f);
  }

  getByEndpoint(sinceMs?: number, f: StatsFilter = {}): GroupedTotals[] {
    return this.grouped('endpoint', sinceMs, f);
  }

  getBySource(sinceMs?: number, f: StatsFilter = {}): GroupedTotals[] {
    return this.grouped('source', sinceMs, f);
  }

  /** Per-day, per-key request and token counts since `sinceMs` (UTC days). */
  getDailyByKey(sinceMs: number, f: StatsFilter = {}): Array<{ day: string; keyId: string; requests: number; tokens: number; errors: number }> {
    if (!this.db) return [];
    const { where, params } = this.filterClause(f);
    const extra = `${where ? ' AND' : 'WHERE'} ts >= ?`;
    try {
      const rows = this.db.prepare(
        `SELECT date(ts / 1000, 'unixepoch') AS day, key_id, COUNT(*) AS requests,
                COALESCE(SUM(input_tokens + output_tokens),0) AS tokens,
                SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors
         FROM requests ${where}${extra}
         GROUP BY day, key_id ORDER BY day ASC`,
      ).all(...params, sinceMs) as any[];
      return rows.map((r) => ({ day: String(r.day), keyId: String(r.key_id ?? ''), requests: int(r.requests), tokens: int(r.tokens), errors: int(r.errors) }));
    } catch {
      return [];
    }
  }

  /** Per-day series (UTC) for the last `days` days, oldest first. */
  getDailySeries(days = 14, f: StatsFilter = {}): DailyTotals[] {
    if (!this.db) return [];
    const { where, params } = this.filterClause(f);
    const since = Date.now() - Math.max(1, days) * 86400_000;
    const extra = `${where ? ' AND' : 'WHERE'} ts >= ?`;
    try {
      const rows = this.db.prepare(
        `SELECT date(ts / 1000, 'unixepoch') AS day, COUNT(*) AS requests,
                COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output,
                COALESCE(SUM(cached_tokens),0) AS cached, COALESCE(SUM(reasoning_tokens),0) AS reasoning
         FROM requests ${where}${extra}
         GROUP BY day ORDER BY day ASC`,
      ).all(...params, since) as any[];
      return rows.map((r) => ({
        day: String(r.day), requests: int(r.requests), input: int(r.input),
        output: int(r.output), cached: int(r.cached), reasoning: int(r.reasoning),
      }));
    } catch {
      return [];
    }
  }

  getRecent(limit = 50, f: StatsFilter = {}): RequestRow[] {
    if (!this.db) return [];
    const { where, params } = this.filterClause(f);
    try {
      const rows = this.db.prepare(
        `SELECT id, ts, account, provider, model, source, stream, status, http_status,
                input_tokens, output_tokens, cached_tokens, reasoning_tokens, duration_ms, error, key_id, endpoint, session_id
         FROM requests ${where} ORDER BY id DESC LIMIT ?`,
      ).all(...params, Math.max(1, Math.min(500, limit))) as any[];
      return rows.map((r) => ({
        id: Number(r.id), ts: Number(r.ts), account: String(r.account), provider: String(r.provider),
        model: String(r.model ?? ''), source: String(r.source ?? ''), stream: Number(r.stream) === 1,
        status: String(r.status), httpStatus: r.http_status ?? null,
        requests: 1, input: int(r.input_tokens), output: int(r.output_tokens),
        cached: int(r.cached_tokens), reasoning: int(r.reasoning_tokens),
        durationMs: r.duration_ms ?? null, error: r.error ?? null,
        keyId: String(r.key_id ?? ''), endpoint: String(r.endpoint ?? ''), sessionId: String(r.session_id ?? ''),
      }));
    } catch {
      return [];
    }
  }

  // --- asx launch sessions -------------------------------------------------

  createSession(s: SessionRecord & { tokenHash: string }): void {
    // A token nobody can verify would 401 every harness request: refuse instead.
    if (!this.db) throw new Error('the stats database is unavailable; cannot issue session tokens');
    this.db.prepare(
      `INSERT INTO sessions (id, token_hash, key_id, harness, profile, host, cwd, client, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(s.id, s.tokenHash, s.keyId, s.harness, s.profile, s.host, s.cwd, s.client, s.createdAt, s.lastUsedAt);
  }

  sessionByTokenHash(hash: string): SessionRecord | undefined {
    if (!this.db) return undefined;
    const r = this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash) as any;
    return r ? sessionFromRow(r) : undefined;
  }

  getSession(id: string): SessionRecord | undefined {
    if (!this.db) return undefined;
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as any;
    return r ? sessionFromRow(r) : undefined;
  }

  touchSession(id: string, ts: number): void {
    try { this.db?.prepare('UPDATE sessions SET last_used_at = ? WHERE id = ? AND last_used_at < ?').run(ts, id, ts); } catch {}
  }

  /** Mark ended (exited / revoked / idle); a no-op when already ended. */
  endSession(id: string, reason: string, ts = Date.now()): boolean {
    if (!this.db) return false;
    const before = this.getSession(id);
    if (!before || before.endedAt != null) return false;
    this.db.prepare('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL').run(ts, reason, id);
    return true;
  }

  /** Sessions created or used since `sinceMs`, newest first, with their request rollup. */
  listSessions(sinceMs: number, limit = 200): SessionUsageRow[] {
    if (!this.db) return [];
    try {
      const rows = this.db.prepare(
        `SELECT s.*, COUNT(r.id) AS requests,
                COALESCE(SUM(r.input_tokens),0) AS input, COALESCE(SUM(r.output_tokens),0) AS output,
                COALESCE(SUM(CASE WHEN r.status != 'ok' THEN 1 ELSE 0 END),0) AS errors,
                MAX(r.ts) AS last_ts,
                GROUP_CONCAT(DISTINCT r.account) AS accounts, GROUP_CONCAT(DISTINCT r.model) AS models
         FROM sessions s LEFT JOIN requests r ON r.session_id = s.id
         WHERE s.last_used_at >= ? OR s.created_at >= ?
         GROUP BY s.id ORDER BY s.created_at DESC LIMIT ?`,
      ).all(sinceMs, sinceMs, Math.max(1, Math.min(1000, limit))) as any[];
      return rows.map((r) => ({
        ...sessionFromRow(r),
        requests: int(r.requests), input: int(r.input), output: int(r.output), errors: int(r.errors),
        lastRequestTs: r.last_ts == null ? null : Number(r.last_ts),
        accounts: r.accounts ? String(r.accounts).split(',') : [],
        models: r.models ? String(r.models).split(',') : [],
      }));
    } catch {
      return [];
    }
  }

  /** All-time per-account rollups in the legacy AccountUsageStats shape. */
  getCounters(): AccountUsageStats[] {
    if (!this.db) return [];
    try {
      const counters = this.db.prepare(
        'SELECT account, provider, requests, input_tokens, output_tokens, cached_tokens, reasoning_tokens, last_used_at FROM counters',
      ).all() as any[];
      const quotas = this.db.prepare('SELECT account, windows_json FROM quotas').all() as any[];
      const quotaBy = new Map<string, QuotaWindow[]>();
      for (const q of quotas) {
        try { quotaBy.set(String(q.account), JSON.parse(q.windows_json)); } catch {}
      }
      return counters.map((c) => {
        const prompt = int(c.input_tokens);
        const completion = int(c.output_tokens);
        return {
          accountName: String(c.account),
          provider: String(c.provider || ''),
          requestCount: int(c.requests),
          promptTokens: prompt,
          completionTokens: completion,
          totalTokens: prompt + completion,
          lastUsedAt: new Date(Number(c.last_used_at) || Date.now()).toISOString(),
          quotas: quotaBy.get(String(c.account)),
        } as AccountUsageStats;
      });
    } catch {
      return [];
    }
  }

  setQuotas(account: string, provider: string, windows: QuotaWindow[]): void {
    if (!this.db || !account) return;
    try {
      const now = Date.now();
      this.db.prepare(
        'INSERT INTO quotas (account, provider, updated_at, windows_json) VALUES (?, ?, ?, ?)' +
        ' ON CONFLICT(account) DO UPDATE SET provider = excluded.provider, updated_at = excluded.updated_at, windows_json = excluded.windows_json',
      ).run(account, String(provider || ''), now, JSON.stringify(windows || []));
      // Quotas imply a known account row so usage views list it even before any request.
      this.db.prepare(
        'INSERT OR IGNORE INTO counters (account, provider, requests, last_used_at) VALUES (?, ?, 0, ?)',
      ).run(account, String(provider || ''), now);
    } catch (e: any) {
      dlog(`[stats] setQuotas failed: ${e?.message || e}`);
    }
    this.recordUsageSnapshot(account, provider, windows);
  }

  /**
   * Append quota windows to `usage_history`. Deduped per (account, label):
   * a row is written only when used/limit/resetsAt changed since the previous
   * snapshot, or once every USAGE_HISTORY_HEARTBEAT_MS so flat series still
   * chart. Callers may invoke this on every refresh — repeat polls with
   * identical values are free.
   */
  recordUsageSnapshot(account: string, provider: string, windows: QuotaWindow[], now = Date.now()): void {
    if (!this.db || !account || !Array.isArray(windows) || !windows.length) return;
    try {
      const lastRows = this.db.prepare(
        `SELECT h.label, h.ts, h.used, h.limit_value, h.resets_at
         FROM usage_history h
         JOIN (SELECT label, MAX(id) AS max_id FROM usage_history WHERE account = ? GROUP BY label) m
           ON h.id = m.max_id`,
      ).all(account) as any[];
      const lastByLabel = new Map<string, { ts: number; used: number; limit: number; resetsAt: string | null }>();
      for (const r of lastRows) {
        lastByLabel.set(String(r.label), {
          ts: Number(r.ts), used: Number(r.used), limit: Number(r.limit_value),
          resetsAt: r.resets_at ?? null,
        });
      }
      const insert = this.db.prepare(
        'INSERT INTO usage_history (ts, account, provider, label, used, limit_value, pct, resets_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const EPS = 1e-6;
      for (const w of windows) {
        if (!w || typeof w.used !== 'number' || !Number.isFinite(w.used)) continue;
        const limit = typeof w.limit === 'number' && Number.isFinite(w.limit) ? w.limit : 0;
        const label = String(w.label || '');
        // Resets timestamps jitter by seconds between polls on some providers;
        // normalize to the minute so a drifting clock doesn't fake a change.
        const rt = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
        const resetsAt = Number.isFinite(rt) ? new Date(Math.round(rt / 60000) * 60000).toISOString() : null;
        const pct = limit > 0 ? Math.max(0, Math.min(100, (w.used / limit) * 100)) : 0;
        const last = lastByLabel.get(label);
        const changed = !last
          || Math.abs(last.used - w.used) > EPS
          || Math.abs(last.limit - limit) > EPS
          || last.resetsAt !== resetsAt;
        if (!changed && now - last!.ts < USAGE_HISTORY_HEARTBEAT_MS) continue;
        insert.run(now, account, String(provider || ''), label, w.used, limit, pct, resetsAt);
        lastByLabel.set(label, { ts: now, used: w.used, limit, resetsAt });
      }
    } catch (e: any) {
      dlog(`[stats] recordUsageSnapshot failed: ${e?.message || e}`);
    }
  }

  /** Raw usage-display text per account for `asx usage`'s 5-minute cache —
   *  keeps provider-specific lines (plan, spend, non-bar rows) verbatim.
   *  Freshness (USAGE_CACHE_TTL_MS) is enforced by the caller. */
  setUsageText(account: string, provider: string, text: string, now = Date.now()): void {
    if (!this.db || !account) return;
    try {
      this.db.prepare(
        'INSERT INTO usage_cache (account, provider, ts, text) VALUES (?, ?, ?, ?)' +
        ' ON CONFLICT(account) DO UPDATE SET provider = excluded.provider, ts = excluded.ts, text = excluded.text',
      ).run(account, String(provider || ''), now, text);
    } catch (e: any) {
      dlog(`[stats] setUsageText failed: ${e?.message || e}`);
    }
  }

  getUsageText(account: string): { ts: number; text: string } | undefined {
    if (!this.db || !account) return undefined;
    try {
      const r = this.db.prepare('SELECT ts, text FROM usage_cache WHERE account = ?').get(account) as any;
      return r ? { ts: Number(r.ts), text: String(r.text ?? '') } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Quota snapshots oldest-first. `limit` keeps the latest N matching rows. */
  getUsageHistory(f: UsageHistoryFilter = {}): UsageHistoryRow[] {
    if (!this.db) return [];
    const conds: string[] = [];
    const params: any[] = [];
    if (f.account) { conds.push('account = ?'); params.push(f.account); }
    if (f.provider) { conds.push('provider = ?'); params.push(f.provider); }
    if (f.label) { conds.push('label = ?'); params.push(f.label); }
    if (f.sinceMs != null) { conds.push('ts >= ?'); params.push(f.sinceMs); }
    if (f.untilMs != null) { conds.push('ts <= ?'); params.push(f.untilMs); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const cap = f.limit != null ? Math.max(1, Math.min(100000, Math.floor(f.limit))) : 0;
    try {
      const sql = cap
        ? `SELECT * FROM (SELECT id, ts, account, provider, label, used, limit_value, pct, resets_at
             FROM usage_history ${where} ORDER BY id DESC LIMIT ?) ORDER BY ts ASC, id ASC`
        : `SELECT id, ts, account, provider, label, used, limit_value, pct, resets_at
             FROM usage_history ${where} ORDER BY ts ASC, id ASC`;
      const rows = this.db.prepare(sql).all(...params, ...(cap ? [cap] : [])) as any[];
      return rows.map((r) => ({
        id: Number(r.id), ts: Number(r.ts), account: String(r.account),
        provider: String(r.provider ?? ''), label: String(r.label ?? ''),
        used: Number(r.used) || 0, limit: Number(r.limit_value) || 0,
        pct: Number(r.pct) || 0, resetsAt: r.resets_at ?? null,
      }));
    } catch {
      return [];
    }
  }

  getQuotas(account: string): QuotaWindow[] | undefined {
    if (!this.db || !account) return undefined;
    try {
      const row = this.db.prepare('SELECT windows_json FROM quotas WHERE account = ?').get(account) as any;
      if (!row) return undefined;
      const parsed = JSON.parse(row.windows_json);
      return Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  clearQuotas(account: string): void {
    if (!this.db || !account) return;
    try {
      this.db.prepare('DELETE FROM quotas WHERE account = ?').run(account);
    } catch {}
  }

  /** Summary payload for the future stats page: totals + breakdowns + daily. */
  getSummary(days = 7, f: StatsFilter = {}): {
    since: number; days: number; totals: TokenTotals;
    byAccount: GroupedTotals[]; byModel: GroupedTotals[]; daily: DailyTotals[];
  } {
    const d = Math.max(1, Math.min(90, Math.floor(days) || 7));
    const since = Date.now() - d * 86400_000;
    return {
      since, days: d,
      totals: this.getTotals(since, f),
      byAccount: this.getByAccount(since, f),
      byModel: this.getByModel(since, f),
      daily: this.getDailySeries(d, f),
    };
  }

  reset(): void {
    if (!this.db) return;
    try {
      this.db.exec('DELETE FROM requests; DELETE FROM counters; DELETE FROM quotas; DELETE FROM usage_history; DELETE FROM usage_cache;');
    } catch {}
  }
}

let shared: RequestLog | null = null;

/** Process-wide singleton (gateway server + dispatch share it). */
export function defaultRequestLog(): RequestLog {
  if (!shared) shared = new RequestLog();
  return shared;
}

/** Test seam: swap the singleton. */
export function setDefaultRequestLog(log: RequestLog | null): void {
  shared = log;
}
