import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Database } from 'bun:sqlite';
import { accountHarness, listAccounts } from '../store/accounts.js';
import { systemHomes, getProfileDir, getSqlitePath } from '../store/paths.js';
import { requestInputSql } from '../store/sqlite.js';
import { transcriptFileHash } from '../daemon/transcript-indexer.js';
import type { Tokens } from './pricing.js';

export type Usage = Tokens & { ts: number; accountName: string; provider: string; model: string };
type Source = { accountName: string; provider: string; format: string; home: string };
const patterns: Record<string, string[]> = {
  codex: ['sessions/**/*.jsonl', 'archived_sessions/**/*.jsonl'],
  claude: ['projects/**/*.jsonl'],
  agy: ['brain/*/.system_generated/logs/transcript_full.jsonl'],
  gemini: ['tmp/*/chats/*.json', 'tmp/*/chats/*.jsonl'],
  grok: ['agent-host/sessions/*/usage.json'],
};

function sources(): Source[] {
  const profiles = listAccounts().map(a => ({
    accountName: a.name, provider: a.provider, format: accountHarness(a),
    home: a.profileDir ?? getProfileDir(a.provider, a.name),
  }));
  // A shared AGY slot has no reliable per-account owner. Attribute it once.
  return profiles.concat(Object.entries(systemHomes).map(([provider, home]) => ({
    provider, format: provider, home: home(), accountName: 'system:' + provider,
  })));
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function timestamp(value: unknown, fallback: number) {
  const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : fallback;
}

function codexTokens(u: any): Tokens {
  return {
    inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens),
    cachedTokens: count(u.cached_input_tokens), cacheWriteTokens: count(u.cache_write_input_tokens),
    reasoningTokens: count(u.reasoning_output_tokens),
  };
}

async function* records(file: string, format: string) {
  if (file.endsWith('.json')) {
    yield JSON.parse(await Bun.file(file).text());
    return;
  }
  // Rollouts can be hundreds of MB. Skip prompts, tool results and model catalogs.
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (format === 'codex' && !/"(token_count|turn_context|session_meta)"/.test(line)) continue;
    if (format === 'claude' && !line.includes('"usage"')) continue;
    if (format === 'agy' && !line.includes('"input_tokens"')) continue;
    try { yield JSON.parse(line); } catch { /* A session may still be writing its last entry. */ }
  }
}

async function scan(file: string, source: Source, mtime: number, since: number, until: number, rows: Map<string, Usage>) {
  const { accountName, provider, format } = source;
  let session = path.basename(file).replace(/\.jsonl?$/, '');
  let model = '';
  let previous: Tokens | undefined;
  let index = 0;
  function add(id: string, time: unknown, modelId: unknown, tokens: Tokens) {
    const ts = timestamp(time, mtime);
    if (ts < since || ts > until || !(tokens.inputTokens + tokens.outputTokens)) return;
    const old = rows.get(id);
    if (old && (old.accountName !== accountName || old.outputTokens > tokens.outputTokens)) return;
    rows.set(id, { ...tokens, ts, provider, accountName, model: typeof modelId === 'string' && modelId || format });
  }
  for await (const r of records(file, format)) {
    if (!r || typeof r !== 'object') continue;
    index++;
    if (format === 'codex') {
      const p = r.payload;
      if (r.type === 'session_meta') {
        session = p?.id || session;
        model = p?.model || p?.base_instructions?.provenance?.model || '';
      }
      if (r.type === 'turn_context' && p?.model) model = p.model;
      if (r.type !== 'event_msg' || p?.type !== 'token_count' || !p.info) continue;
      const total = p.info.total_token_usage && codexTokens(p.info.total_token_usage);
      const last = p.info.last_token_usage;
      if (!total && !last) continue;
      const usage = last ? codexTokens(last) : { ...total };
      // Some rollouts repeat the last event on a rate-limit update. Others only report cumulative counts.
      if (total && previous && total.inputTokens >= previous.inputTokens && total.outputTokens >= previous.outputTokens) {
        if (total.inputTokens === previous.inputTokens && total.outputTokens === previous.outputTokens) continue;
        if (!last) {
          for (const k of Object.keys(total) as (keyof Tokens)[]) usage[k] = Math.max(0, total[k] - (previous[k] ?? 0));
        }
      }
      previous = total;
      const key = total ? total.inputTokens + ':' + total.outputTokens : (r.ordinal ?? index);
      add('codex:' + session + ':' + key, r.timestamp ?? r.ts, p.model || model, usage);
    } else if (format === 'claude') {
      const msg = r.message;
      const u = msg?.usage;
      if (r.type !== 'assistant' || !u || msg.model === '<synthetic>') continue;
      const cachedTokens = count(u.cache_read_input_tokens);
      const cacheWriteTokens = count(u.cache_creation_input_tokens);
      add(msg.id || r.uuid || session + ':' + index, r.timestamp ?? r.ts, msg.model, {
        inputTokens: count(u.input_tokens) + cachedTokens + cacheWriteTokens, outputTokens: count(u.output_tokens),
        cachedTokens, cacheWriteTokens, write1h: count(u.cache_creation?.ephemeral_1h_input_tokens), reasoningTokens: 0,
      });
    } else if (format === 'agy') {
      const conversation = path.basename(path.resolve(file, '../../..'));
      add('agy:' + conversation + ':' + (r.step_index ?? index), r.created_at, r.model, {
        inputTokens: count(r.input_tokens) + count(r.cache_read_tokens), outputTokens: count(r.output_tokens),
        cachedTokens: count(r.cache_read_tokens), cacheWriteTokens: 0, reasoningTokens: 0,
      });
    } else if (format === 'gemini') {
      const messages = r.messages ?? r.$set?.messages ?? [r];
      if (!Array.isArray(messages)) continue;
      for (const [i, msg] of messages.entries()) {
        const t = msg?.tokens;
        if (!t || msg.type !== 'gemini') continue;
        add('gemini:' + (msg.id || (r.sessionId || session) + ':' + index + ':' + i), msg.timestamp, msg.model, {
          inputTokens: count(t.input) + count(t.tool), outputTokens: count(t.output) + count(t.thoughts),
          cachedTokens: count(t.cached), cacheWriteTokens: 0, reasoningTokens: count(t.thoughts),
        });
      }
    } else if (format === 'grok') {
      const turns = r.turns?.length ? r.turns : [r.session];
      for (const [i, turn] of turns.entries()) {
        if (!turn) continue;
        const models = turn.modelUsage ?? { [turn.primaryModelId || 'grok']: turn };
        for (const [name, u] of Object.entries<any>(models)) {
          add('grok:' + (r.sessionId || path.basename(path.dirname(file))) + ':' + (turn.turnId ?? i) + ':' + name,
            turn.endedAt ?? r.updatedAt, name, {
              inputTokens: count(u.inputTokens), outputTokens: count(u.outputTokens), cachedTokens: count(u.cachedReadTokens),
              cacheWriteTokens: count(u.cacheCreationTokens), reasoningTokens: count(u.reasoningTokens), calls: count(u.modelCalls) || 1,
            });
        }
      }
    }
  }
}

// Keep system transcripts out of ASX's searchable session index. Prefer profile
// records over copies in default homes, and raw usage over legacy SQLite rows.
export async function history(since: number, until: number, provider?: string) {
  const rows = new Map<string, Usage>();
  const scanned = new Set<string>();
  for (const source of sources()) {
    if (provider && provider !== source.provider) continue;
    if (!fs.existsSync(source.home)) continue;
    for (const pattern of patterns[source.format] ?? []) {
      for (const file of new Bun.Glob(pattern).scanSync({ cwd: source.home, absolute: true, dot: true })) {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat || stat.mtimeMs < since) continue;
        try {
          await scan(file, source, stat.mtimeMs, since, until, rows);
          scanned.add(transcriptFileHash(file));
          // The daemon's original request IDs survive a Codex archive move.
          if (pattern.startsWith('archived_sessions/')) {
            const base = path.basename(file);
            const date = /^rollout-(\d{4})-(\d\d)-(\d\d)/.exec(base);
            if (date) scanned.add(transcriptFileHash(path.join(source.home, 'sessions', ...date.slice(1), base)));
          }
        } catch {
          console.error('Could not read a usage file for ' + source.accountName);
        }
      }
    }
  }

  if (fs.existsSync(getSqlitePath())) {
    const db = new Database(getSqlitePath(), { readonly: true });
    try {
      const sql = `SELECT msg_id AS id, ts, account_name AS accountName, provider, model,
        ${requestInputSql} AS inputTokens, output_tokens AS outputTokens, cached_tokens AS cachedTokens,
        cache_write_tokens AS cacheWriteTokens, reasoning_tokens AS reasoningTokens FROM requests WHERE ts BETWEEN ? AND ?`;
      for (const { id, ...usage } of db.query<Usage & { id: string }, [number, number]>(sql).iterate(since, until)) {
        if (rows.has(id) || scanned.has(id.split(':')[id.startsWith('codex:') ? 1 : 0]!)) continue;
        if (usage.inputTokens + usage.outputTokens) rows.set(id, usage);
      }
    } finally { db.close(); }
  }
  return rows.values();
}
