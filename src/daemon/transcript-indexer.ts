import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listAccounts, type AccountRecord } from '../store/accounts.js';
import { claudeMainTranscript } from '../sessions/claude.js';
import { grokSessionDirForTranscript } from '../sessions/grok.js';
import { indexCodexHistory } from './codex-history.js';
import { getProfileDir, systemHomes } from '../store/paths.js';
import { loadSettings } from '../store/settings.js';
import type { RequestStatRow, StatsDb } from '../store/sqlite.js';

/** Key of a transcript file's read cursor. */
export function transcriptFileHash(p: string): string {
  return crypto.createHash('sha256').update(p, 'utf8').digest('hex').slice(0, 20);
}

function walkJsonlFiles(root: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'input_text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'output_text' && typeof b.text === 'string') {
      parts.push(b.text);
    }
  }
  return parts.join('\n').trim();
}

function parseTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

function projectNameFromCwd(cwd: string): string {
  if (!cwd) return '';
  const clean = cwd.replace(/[/\\]+$/, '');
  return path.basename(clean) || clean;
}

function sessionIdForClaudeFile(filePath: string): string {
  const parent = path.basename(path.dirname(filePath));
  if (parent === 'subagents') {
    return path.basename(path.dirname(path.dirname(filePath)));
  }
  return path.basename(filePath, '.jsonl');
}

export class TranscriptIndexer {
  private timer: ReturnType<typeof setInterval> | null = null;
  private scanning = false;

  constructor(private readonly db: StatsDb) {}

  start(): void {
    if (this.timer) return;
    const intervalMs = Math.max(10, loadSettings().indexIntervalSec) * 1000;
    setTimeout(() => {
      this.scanAll();
    }, 500).unref?.();
    this.timer = setInterval(() => {
      this.scanAll();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  scanAll(): { filesScanned: number; requestsAdded: number } {
    if (this.scanning) return { filesScanned: 0, requestsAdded: 0 };
    this.scanning = true;
    let filesScanned = 0;
    let requestsAdded = 0;

    try {
      const accounts = listAccounts();
      for (const acct of accounts) {
        const res = this.scanAccount(acct);
        filesScanned += res.filesScanned;
        requestsAdded += res.requestsAdded;
      }
      if (loadSettings().systemSessions) {
        for (const [provider, getHome] of Object.entries(systemHomes)) {
          const profileDir = getHome();
          if (!fs.existsSync(profileDir)) continue;
          const account: AccountRecord = { provider, name: 'system:' + provider, kind: 'native_profile', profileDir, addedAt: '' };
          filesScanned += this.scanAccount(account).filesScanned;
        }
      }
      // A different process can disable search while this scan is running.
      if (!loadSettings().systemSessions) this.db.clearSystemSessions();
      // Forget the read position too, so a file that comes back is indexed from the start
      for (const gone of this.db.pruneSessions((p) => fs.existsSync(p))) this.db.forgetCursor(transcriptFileHash(gone));
      return { filesScanned, requestsAdded };
    } finally {
      this.scanning = false;
    }
  }

  scanAccount(account: AccountRecord): { filesScanned: number; requestsAdded: number } {
    const profileDir = account.profileDir ?? getProfileDir(account.provider, account.name);
    let root: string | null = null;
    let format: 'claude' | 'codex' | 'grok' | 'agy' | 'gemini' | null = null;

    if (account.provider === 'claude' || (account.kind === 'env_key' && account.envConfig?.targetHarness === 'claude')) {
      root = path.join(profileDir, 'projects');
      format = 'claude';
    } else if (account.provider === 'codex' || (account.kind === 'env_key' && account.envConfig?.targetHarness === 'codex')) {
      root = path.join(profileDir, 'sessions');
      format = 'codex';
    } else if (account.provider === 'grok') {
      root = path.join(profileDir, 'agent-host', 'projects');
      format = 'grok';
    }

    if (account.name === 'system:agy' || account.name === 'system:gemini') {
      format = account.name === 'system:agy' ? 'agy' : 'gemini';
      root = path.join(profileDir, format === 'agy' ? 'brain' : 'tmp');
    }
    if (!root || !format) return { filesScanned: 0, requestsAdded: 0 };
    const files = !fs.existsSync(root) ? [] : format === 'agy' || format === 'gemini'
      ? [...new Bun.Glob(format === 'agy' ? '*/.system_generated/logs/transcript_full.jsonl' : '*/chats/*.{json,jsonl}')
        .scanSync({ cwd: root, absolute: true, dot: true })]
      : walkJsonlFiles(root);
    const rolloutId = (file: string) => path.basename(file, '.jsonl').slice(-36);
    const native = account.provider === 'codex'
      ? indexCodexHistory(this.db, profileDir, account.name, new Set(files.map(rolloutId))) : undefined;
    let filesScanned = 0;
    let requestsAdded = 0;

    for (const filePath of files) {
      if (native?.indexed.has(rolloutId(filePath))) continue;
      if (native?.archived.has(rolloutId(filePath))) {
        this.db.forgetCursor(transcriptFileHash(filePath));
        continue;
      }
      const added = this.scanFile(filePath, account, format);
      if (added >= 0) {
        filesScanned += 1;
        requestsAdded += added;
      }
    }
    if (native?.archived.size) {
      const existing = this.db.db.query<{ id: string }, [string]>('SELECT session_id id FROM sessions WHERE account_name=?').all(account.name);
      for (const { id } of existing) if (native.archived.has(id)) this.db.removeIndexedSession(account.name, id);
    }
    return { filesScanned, requestsAdded };
  }

  private scanFile(filePath: string, account: AccountRecord, format: 'claude' | 'codex' | 'grok' | 'agy' | 'gemini'): number {
    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch {
      return -1;
    }

    const system = account.name.startsWith('system:');
    const hash = transcriptFileHash(filePath);
    const cursor = this.db.getCursor(hash);
    const snapshot = format === 'gemini';
    if (snapshot && cursor?.updatedAt === st.mtimeMs && cursor.byteOffset === st.size) return 0;
    const offset =
      !snapshot && cursor && cursor.inode === st.ino && cursor.byteOffset <= st.size
        ? cursor.byteOffset
        : 0;

    if (offset >= st.size) return 0;

    let buf: Buffer;
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const len = st.size - offset;
      buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, offset);
      buf = buf.subarray(0, bytesRead);
    } catch {
      return -1;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    if (snapshot) {
      const messages = [];
      let id = '';
      try {
        const data = buf.toString('utf8');
        for (const record of filePath.endsWith('.json') ? [JSON.parse(data)] : data.trim().split('\n').map(line => JSON.parse(line))) {
          const r = record.$set ?? record;
          if (typeof r.sessionId === 'string') id = r.sessionId;
          for (const msg of r.messages ?? [r]) {
            if (msg.type !== 'user' && msg.type !== 'gemini') continue;
            const text = extractTextFromContent(msg.content);
            if (text) messages.push(text);
          }
        }
      } catch { return 0; }
      if (!id || !messages.length) return 0;
      this.db.upsertSession({ sessionId: id, accountName: account.name, provider: format, cwd: '', projectName: '',
        title: messages[0]!.slice(0, 100), firstPrompt: messages[0]!.slice(0, 300), startedAt: st.birthtimeMs,
        updatedAt: st.mtimeMs, messageCount: messages.length, filePath }, messages.join('\n'), { reset: true });
      this.db.upsertCursor({ fileHash: hash, inode: st.ino, byteOffset: st.size, accountName: account.name,
        provider: format, updatedAt: st.mtimeMs });
      return 0;
    }
    const lastNewline = buf.lastIndexOf(0x0a);
    if (lastNewline < 0) return 0;

    const completeText = buf.subarray(0, lastNewline + 1).toString('utf8');
    const nextOffset = offset + lastNewline + 1;
    const lines = completeText.split('\n');

    const requests: RequestStatRow[] = [];
    // Codex names the file rollout-<time>-<session id>; session_meta is only in the first chunk
    let sessionId =
      format === 'claude'
        ? sessionIdForClaudeFile(filePath)
        : format === 'codex'
          ? (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(path.basename(filePath, '.jsonl'))?.[0] ?? path.basename(filePath, '.jsonl'))
          : path.basename(filePath, '.jsonl');
    const isReset = offset === 0 && cursor !== null;
    let cwd = '';
    if (format === 'agy') sessionId = path.basename(path.resolve(filePath, '../../..'));
    if (format === 'grok') {
      // Transcript lines carry no cwd or timestamps; the session's meta.json has the workspace
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(grokSessionDirForTranscript(filePath), 'meta.json'), 'utf8'));
        if (typeof meta.workspacePaths?.[0] === 'string') cwd = meta.workspacePaths[0];
      } catch {
        return 0; // not a resumable session (yet)
      }
    }
    let firstPrompt = '';
    let startedAt = 0;
    let updatedAt = st.mtimeMs;
    let messageCount = 0;
    const bodyChunks: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (!rec || typeof rec !== 'object') continue;

      const ts = parseTimestampMs(rec.timestamp ?? rec.ts, st.mtimeMs);
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (ts > updatedAt) updatedAt = ts;

      if (format === 'claude') {
        if (!cwd && typeof rec.cwd === 'string' && rec.cwd) cwd = rec.cwd;
        if (rec.type === 'user' && !rec.isMeta && !rec.isSidechain) {
          const text = extractTextFromContent(rec.message?.content);
          if (text) {
            if (!firstPrompt) firstPrompt = text.slice(0, 300);
            bodyChunks.push(text.slice(0, 2000));
            messageCount += 1;
          }
        } else if (rec.type === 'assistant') {
          const msg = rec.message;
          const text = extractTextFromContent(msg?.content);
          if (text) {
            bodyChunks.push(text.slice(0, 2000));
            messageCount += 1;
          }
          const usage = msg?.usage;
          const model = msg?.model;
          if (!system && usage && typeof usage === 'object' && typeof model === 'string' && model !== '<synthetic>') {
            const msgId =
              typeof msg.id === 'string' && msg.id
                ? msg.id
                : `${hash}:${offset + i}`;
            requests.push({
              msgId,
              ts,
              accountName: account.name,
              provider: account.provider,
              model,
              inputTokens: Number(usage.input_tokens ?? 0) || 0,
              outputTokens: Number(usage.output_tokens ?? 0) || 0,
              cachedTokens: Number(usage.cache_read_input_tokens ?? 0) || 0,
              cacheWriteTokens: Number(usage.cache_creation_input_tokens ?? 0) || 0,
              reasoningTokens: 0,
            });
          }
        }
      } else if (format === 'agy') {
        if (rec.type !== 'USER_INPUT' && rec.type !== 'PLANNER_RESPONSE') continue;
        const text = extractTextFromContent(rec.content);
        if (!text) continue;
        if (!firstPrompt && rec.type === 'USER_INPUT') firstPrompt = text.slice(0, 300);
        bodyChunks.push(text);
        messageCount++;
      } else if (format === 'grok') {
        const text = extractTextFromContent(rec.message?.content);
        if (text && (rec.role === 'user' || rec.role === 'assistant')) {
          if (rec.role === 'user' && !firstPrompt) firstPrompt = text.slice(0, 300);
          bodyChunks.push(text.slice(0, 2000));
          messageCount += 1;
        }
      } else {
        // Codex rollout JSONL
        if (rec.type === 'session_meta') {
          if (typeof rec.payload?.cwd === 'string') cwd = rec.payload.cwd;
          if (typeof rec.payload?.id === 'string' && rec.payload.id) sessionId = rec.payload.id;
        }
        if (rec.type === 'response_item' && rec.payload?.type === 'message') {
          const role = rec.payload.role;
          const text = extractTextFromContent(rec.payload.content);
          if (text && (role === 'user' || role === 'assistant')) {
            if (role === 'user' && !firstPrompt) firstPrompt = text.slice(0, 300);
            bodyChunks.push(text.slice(0, 2000));
            messageCount += 1;
          }
        }
        if (!system && rec.type === 'event_msg' && rec.payload?.type === 'token_count') {
          const info = rec.payload?.info?.last_token_usage ?? rec.payload?.info?.total_token_usage;
          if (info && typeof info === 'object') {
            const msgId = `codex:${hash}:${nextOffset}:${i}`;
            requests.push({
              msgId,
              ts,
              accountName: account.name,
              provider: account.provider,
              model: String(rec.payload?.model ?? 'codex'),
              inputTokens: Number(info.input_tokens ?? 0) || 0,
              outputTokens: Number(info.output_tokens ?? 0) || 0,
              cachedTokens: Number(info.cached_input_tokens ?? 0) || 0,
              cacheWriteTokens: 0,
              reasoningTokens: Number(info.reasoning_output_tokens ?? 0) || 0,
            });
          }
        }
      }
    }

    // Parse outside the write lock. The CLI and daemon may have read the same chunk.
    return this.db.db.transaction(() => {
      const latest = this.db.getCursor(hash);
      if (latest?.byteOffset !== cursor?.byteOffset || latest?.inode !== cursor?.inode) return 0;
      let requestsAdded = 0;
      for (const request of requests) {
        if (this.db.recordRequest(request)) requestsAdded++;
      }

      if (messageCount > 0 || firstPrompt || cwd) {
        this.db.upsertSession(
          {
            sessionId,
            accountName: account.name,
            provider: account.provider,
            cwd,
            projectName: projectNameFromCwd(cwd),
            title: firstPrompt.split('\n')[0]?.slice(0, 100) ?? '',
            firstPrompt,
            startedAt: startedAt || st.mtimeMs,
            updatedAt,
            messageCount,
            // A subagent transcript updates its parent session, whose file is the main transcript
            filePath: format === 'claude' ? claudeMainTranscript(filePath) : filePath,
          },
          bodyChunks.join('\n'),
          { reset: isReset },
        );
      }

      this.db.upsertCursor({
        fileHash: hash,
        inode: st.ino,
        byteOffset: nextOffset,
        accountName: account.name,
        provider: account.provider,
        updatedAt: Date.now(),
      });

      return requestsAdded;
    }).immediate();
  }
}
