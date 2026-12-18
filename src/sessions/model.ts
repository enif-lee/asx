import crypto from 'node:crypto';

/**
 * Harness-neutral session history: every decoder produces it and every encoder consumes it,
 * so N harnesses need N decoders + N encoders instead of N×N converters.
 * Reasoning/thinking and other harness-private records are never carried over; they are only counted.
 */
export type PortableEvent =
  | { kind: 'message'; role: 'user' | 'assistant'; text: string }
  | { kind: 'tool_call'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; id: string; text: string; isError?: boolean }
  | { kind: 'compaction'; text: string };

export interface PortableSession {
  source: string;
  sourceId: string;
  cwd: string;
  title?: string;
  events: PortableEvent[];
  /** Source records that have no portable form (reasoning, harness state, unknown blocks). */
  dropped: number;
}

/** Tool call ids every target accepts: Claude allows [a-zA-Z0-9_-] only, Codex at most 64 chars. */
function portableId(id: string): string {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : `call_${crypto.createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
}

export const IMPORTED_SUMMARY_PREFIX = '[Imported conversation summary]';

/**
 * Make history replayable by any model API: every tool call is directly followed by its result
 * (wherever the source recorded it; a placeholder when it recorded none), orphan results are dropped,
 * tool call ids are rewritten to a form every target accepts, and the history starts with a user message.
 */
export function normalizeEvents(input: PortableEvent[]): PortableEvent[] {
  // Pair calls with results by id wherever the result sits: the n-th call of an id gets its n-th result.
  // A repeated id is made unique so that the output never changes when normalized again.
  const results = new Map<string, Extract<PortableEvent, { kind: 'tool_result' }>[]>();
  for (const ev of input) {
    if (ev.kind === 'tool_result') results.set(ev.id, [...(results.get(ev.id) ?? []), ev]);
  }
  const seen = new Map<string, number>();
  const out: PortableEvent[] = [];
  let batch: { call: Extract<PortableEvent, { kind: 'tool_call' }>; sourceId: string }[] = [];
  let answered = false;
  const flush = () => {
    for (const { call } of batch) out.push(call);
    for (const { call, sourceId } of batch) {
      const result = results.get(sourceId)?.shift();
      out.push(
        result
          ? { ...result, id: call.id }
          : { kind: 'tool_result', id: call.id, text: '[no result recorded]', isError: true },
      );
    }
    batch = [];
    answered = false;
  };
  for (const ev of input) {
    if (ev.kind === 'tool_call') {
      // A call made after a result of the current batch came back starts a new batch
      if (answered) flush();
      const n = seen.get(ev.id) ?? 0;
      seen.set(ev.id, n + 1);
      batch.push({ call: { ...ev, id: portableId(n === 0 ? ev.id : `${ev.id}#${n}`) }, sourceId: ev.id });
    } else if (ev.kind === 'tool_result') {
      if (batch.some((b) => b.sourceId === ev.id)) answered = true;
    } else {
      if (ev.kind === 'message' && !ev.text.trim()) continue;
      flush();
      out.push(ev);
    }
  }
  flush();
  const first = out[0];
  if (first && !(first.kind === 'compaction' || (first.kind === 'message' && first.role === 'user'))) {
    out.unshift({ kind: 'message', role: 'user', text: '[Imported session]' });
  }
  return out;
}

/** Tool inputs are JSON objects in every target API; anything else is wrapped. */
export function objectInput(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : { input };
}

/**
 * Order-preserving fingerprint used to verify an encoder's output by decoding it again:
 * roles and text lengths of messages, names and ids of tool calls, ids of results.
 * A compaction comes back as a user message carrying the summary prefix.
 */
export function eventSignature(events: PortableEvent[]): string {
  return events
    .map((e) =>
      e.kind === 'message'
        ? `${e.role[0]}${e.text.length}`
        : e.kind === 'compaction'
          ? `u${IMPORTED_SUMMARY_PREFIX.length + 1 + e.text.length}`
          : e.kind === 'tool_call'
            ? `c:${e.id}:${e.name}`
            : `r:${e.id}:${e.text.length}`,
    )
    .join('|');
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof (block as any).text === 'string') parts.push((block as any).text);
  }
  return parts.join('\n');
}

export function readJsonl(filePath: string, fsRead: (p: string) => string): any[] {
  const out: any[] = [];
  for (const line of fsRead(filePath).split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch {
      // skip malformed lines
    }
  }
  return out;
}
