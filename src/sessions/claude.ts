import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  contentText,
  IMPORTED_SUMMARY_PREFIX,
  normalizeEvents,
  objectInput,
  readJsonl,
  type PortableEvent,
  type PortableSession,
} from './model.js';

/** Claude Code names a project directory after the cwd with every non-alphanumeric char turned into '-'. */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** A subagent transcript (`<id>/subagents/agent-*.jsonl`) belongs to the session file `<id>.jsonl` next to its directory. */
export function claudeMainTranscript(filePath: string): string {
  const dir = path.dirname(filePath);
  return path.basename(dir) === 'subagents' ? `${path.dirname(dir)}.jsonl` : filePath;
}

export function decodeClaudeSession(filePath: string): PortableSession {
  const records = readJsonl(filePath, (p) => fs.readFileSync(p, 'utf8'));
  let events: PortableEvent[] = [];
  let dropped = 0;
  let cwd = '';
  let title: string | undefined;

  for (const rec of records) {
    if (!cwd && typeof rec.cwd === 'string') cwd = rec.cwd;
    if (rec.type === 'ai-title' && typeof rec.aiTitle === 'string') title = rec.aiTitle;
    if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
      // Everything before a compaction was replaced by the summary that follows
      events = [];
      continue;
    }
    if (rec.type !== 'user' && rec.type !== 'assistant') continue;
    if (rec.isSidechain) continue;
    const content = rec.message?.content;

    if (rec.type === 'user') {
      if (rec.isCompactSummary) {
        events.push({ kind: 'compaction', text: contentText(content) });
        continue;
      }
      if (rec.isMeta) {
        dropped += 1;
        continue;
      }
      if (typeof content === 'string') {
        events.push({ kind: 'message', role: 'user', text: content });
        continue;
      }
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          events.push({ kind: 'message', role: 'user', text: block.text });
        } else if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          events.push({
            kind: 'tool_result',
            id: block.tool_use_id,
            text: contentText(block.content),
            ...(block.is_error ? { isError: true } : {}),
          });
        } else {
          dropped += 1;
        }
      }
      continue;
    }

    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        events.push({ kind: 'message', role: 'assistant', text: block.text });
      } else if (block?.type === 'tool_use' && typeof block.id === 'string') {
        events.push({ kind: 'tool_call', id: block.id, name: String(block.name ?? 'unknown_tool'), input: block.input ?? {} });
      } else {
        dropped += 1; // thinking, redacted_thinking, server tool blocks
      }
    }
  }

  return {
    source: 'claude',
    sourceId: path.basename(filePath, '.jsonl'),
    cwd,
    title,
    events: normalizeEvents(events),
    dropped,
  };
}

/**
 * Write a session Claude Code can `--resume`: a uuid/parentUuid chain of user and assistant records.
 * Tool calls keep their native tool_use/tool_result shape even when the tool does not exist in Claude Code.
 */
export function encodeClaudeSession(
  session: PortableSession,
  opts: { profileDir: string; cwd: string; version?: string },
): { sessionId: string; filePath: string } {
  const sessionId = crypto.randomUUID();
  const events = normalizeEvents(session.events);
  const lines: string[] = [];
  let parent: string | null = null;
  let clock = Date.now() - events.length * 1000;

  const add = (type: 'user' | 'assistant', message: unknown, extra: Record<string, unknown> = {}): string => {
    const uuid = crypto.randomUUID();
    lines.push(
      JSON.stringify({
        parentUuid: parent,
        isSidechain: false,
        type,
        message,
        uuid,
        timestamp: new Date(clock).toISOString(),
        userType: 'external',
        cwd: opts.cwd,
        sessionId,
        version: opts.version ?? '2.1.345',
        ...extra,
      }),
    );
    parent = uuid;
    clock += 1000;
    return uuid;
  };
  const assistant = (content: unknown[], stopReason: string): string =>
    add('assistant', {
      id: `msg_import_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      type: 'message',
      role: 'assistant',
      // Claude Code's own marker for messages no model produced; the usage indexer skips it
      model: '<synthetic>',
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.kind === 'message') {
      if (ev.role === 'user') add('user', { role: 'user', content: ev.text });
      else assistant([{ type: 'text', text: ev.text }], 'end_turn');
    } else if (ev.kind === 'compaction') {
      add('user', { role: 'user', content: `${IMPORTED_SUMMARY_PREFIX}\n${ev.text}` });
    } else if (ev.kind === 'tool_call') {
      // normalizeEvents guarantees a batch of calls followed by exactly their results
      const calls: Extract<PortableEvent, { kind: 'tool_call' }>[] = [];
      while (events[i]?.kind === 'tool_call') calls.push(events[i++] as any);
      const results: Extract<PortableEvent, { kind: 'tool_result' }>[] = [];
      while (events[i]?.kind === 'tool_result') results.push(events[i++] as any);
      i -= 1;
      const assistantUuid = assistant(
        calls.map((c) => ({
          type: 'tool_use',
          id: c.id,
          name: c.name,
          input: objectInput(c.input),
        })),
        'tool_use',
      );
      add(
        'user',
        {
          role: 'user',
          content: results.map((r) => ({
            type: 'tool_result',
            tool_use_id: r.id,
            content: r.text,
            ...(r.isError ? { is_error: true } : {}),
          })),
        },
        { sourceToolAssistantUUID: assistantUuid },
      );
    }
  }

  const dir = path.join(opts.profileDir, 'projects', claudeProjectDirName(opts.cwd));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(filePath, lines.join('\n') + '\n', { mode: 0o600 });
  return { sessionId, filePath };
}
