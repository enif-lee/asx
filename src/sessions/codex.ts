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

/** Context Codex injects as user-role messages; it is not part of the conversation. */
const INJECTED_USER_PREFIXES = ['<environment_context>', '<user_instructions>', '<INSTRUCTIONS>', '<permissions instructions>', '# AGENTS.md instructions'];

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    const o = output as any;
    if (typeof o.content === 'string') return o.content;
    if (Array.isArray(o.content)) return contentText(o.content);
    return JSON.stringify(output);
  }
  return '';
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  try {
    return JSON.parse(raw);
  } catch {
    return { input: raw };
  }
}

export function decodeCodexSession(filePath: string): PortableSession {
  const records = readJsonl(filePath, (p) => fs.readFileSync(p, 'utf8'));
  let events: PortableEvent[] = [];
  let dropped = 0;
  let cwd = '';
  let sourceId = path.basename(filePath, '.jsonl');

  for (const rec of records) {
    const p = rec.payload;
    if (!p || typeof p !== 'object') continue;
    if (rec.type === 'session_meta') {
      if (typeof p.cwd === 'string') cwd = p.cwd;
      if (typeof p.id === 'string' && p.id) sourceId = p.id;
      continue;
    }
    if (rec.type === 'compacted') {
      events = [];
      if (typeof p.message === 'string' && p.message) events.push({ kind: 'compaction', text: p.message });
      continue;
    }
    if (rec.type !== 'response_item') continue;

    if (p.type === 'message') {
      const text = contentText(p.content);
      if (p.role === 'assistant') events.push({ kind: 'message', role: 'assistant', text });
      else if (p.role === 'user' && !INJECTED_USER_PREFIXES.some((x) => text.trimStart().startsWith(x))) {
        events.push({ kind: 'message', role: 'user', text });
      } else dropped += 1;
    } else if ((p.type === 'function_call' || p.type === 'custom_tool_call') && typeof p.call_id === 'string') {
      events.push({
        kind: 'tool_call',
        id: p.call_id,
        name: String(p.name ?? 'unknown_tool'),
        input: p.type === 'function_call' ? parseArguments(p.arguments) : { input: p.input },
      });
    } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && typeof p.call_id === 'string') {
      events.push({ kind: 'tool_result', id: p.call_id, text: outputText(p.output) });
    } else {
      dropped += 1; // reasoning, agent_message, additional_tools, ...
    }
  }

  return { source: 'codex', sourceId, cwd, events: normalizeEvents(events), dropped };
}

/** Write a rollout file `codex resume <id>` can open: one session_meta line plus response items. */
export function encodeCodexSession(
  session: PortableSession,
  opts: { profileDir: string; cwd: string; cliVersion?: string },
): { sessionId: string; filePath: string } {
  const sessionId = crypto.randomUUID();
  const events = normalizeEvents(session.events);
  const now = new Date();
  const iso = now.toISOString();
  const lines: string[] = [];
  const add = (type: string, payload: unknown) => lines.push(JSON.stringify({ timestamp: iso, type, payload }));
  const message = (role: 'user' | 'assistant', text: string) =>
    add('response_item', {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    });

  add('session_meta', {
    id: sessionId,
    timestamp: iso,
    cwd: opts.cwd,
    originator: 'codex_cli_rs',
    cli_version: opts.cliVersion ?? '0.172.0',
    source: 'cli',
    model_provider: 'openai',
  });
  // The model reads response items; the Codex screen redraws earlier turns from event_msg records,
  // so without them a resumed session looks empty.
  const shown = (role: 'user' | 'assistant', text: string) =>
    add(
      'event_msg',
      role === 'user'
        ? { type: 'user_message', message: text, images: [], local_images: [], text_elements: [] }
        : { type: 'agent_message', message: text },
    );
  for (const ev of events) {
    if (ev.kind === 'message') {
      message(ev.role, ev.text);
      shown(ev.role, ev.text);
    } else if (ev.kind === 'compaction') {
      message('user', `${IMPORTED_SUMMARY_PREFIX}\n${ev.text}`);
      shown('user', `${IMPORTED_SUMMARY_PREFIX}\n${ev.text}`);
    }
    else if (ev.kind === 'tool_call') {
      add('response_item', {
        type: 'function_call',
        name: ev.name,
        arguments: JSON.stringify(objectInput(ev.input)),
        call_id: ev.id,
      });
    } else {
      add('response_item', { type: 'function_call_output', call_id: ev.id, output: ev.text });
    }
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  const y = now.getFullYear();
  const mo = pad(now.getMonth() + 1);
  const d = pad(now.getDate());
  const dir = path.join(opts.profileDir, 'sessions', String(y), mo, d);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = `${y}-${mo}-${d}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const filePath = path.join(dir, `rollout-${stamp}-${sessionId}.jsonl`);
  fs.writeFileSync(filePath, lines.join('\n') + '\n', { mode: 0o600 });
  return { sessionId, filePath };
}
