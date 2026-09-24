// Local Responses compaction for backends without a native /responses/compact
// (everything except Codex, and xAI API keys). Mirrors CLIProxyAPI's Antigravity
// compaction (internal/runtime/executor/helps/antigravity_compaction.go):
//
//   1. append the summary prompt to the request input, strip tools/stream fields
//   2. run one non-stream turn on the target backend
//   3. seal the summary text into a `compaction` output item
//
// Later requests carrying that item get it expanded back into a developer
// message before any backend sees it. CLIProxyAPI's own capsules
// (`cpa-ag-compact-v1:`, AES-256-GCM under a fixed key) are read too, so a
// session compacted there continues here. Codex-issued opaque
// `encrypted_content` is never touched.
import { createDecipheriv, createHash } from 'node:crypto';

export const ASX_CAPSULE_PREFIX = 'asx-compact-v1:';
export const CPA_CAPSULE_PREFIX = 'cpa-ag-compact-v1:';

export const COMPACTION_SUMMARY_PROMPT = 'Please provide a concise and comprehensive summary of the preceding conversation and task progress so far, including user goals, key findings, actions taken, and current status, so that work can continue smoothly.';
export const COMPACTION_CONTEXT_PREFIX = 'Context summary from previous turns:\n';

export interface CapsuleData {
  summary: string;
  model?: string;
  account?: string;
  created_at?: number;
}

export function sealCapsule(data: CapsuleData): string {
  const json = JSON.stringify({ ...data, created_at: data.created_at ?? Math.floor(Date.now() / 1000) });
  return ASX_CAPSULE_PREFIX + Buffer.from(json, 'utf8').toString('base64url');
}

function openCpaCapsule(body: string): CapsuleData | null {
  const raw = Buffer.from(body, 'base64url');
  if (raw.length < 12 + 16) return null;
  const key = createHash('sha256').update('CLIProxyAPI').digest();
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(tag);
  const plain = Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  return JSON.parse(plain);
}

/** Decode an asx or CLIProxyAPI capsule; null for anything else (e.g. Codex blobs). */
export function openCapsule(content: unknown): CapsuleData | null {
  if (typeof content !== 'string') return null;
  try {
    if (content.startsWith(ASX_CAPSULE_PREFIX)) {
      const data = JSON.parse(Buffer.from(content.slice(ASX_CAPSULE_PREFIX.length), 'base64url').toString('utf8'));
      return typeof data?.summary === 'string' ? data : null;
    }
    if (content.startsWith(CPA_CAPSULE_PREFIX)) {
      const data = openCpaCapsule(content.slice(CPA_CAPSULE_PREFIX.length));
      return typeof data?.summary === 'string' ? data : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function isGatewayCapsuleItem(item: any): boolean {
  return item?.type === 'compaction' && openCapsule(item.encrypted_content) != null;
}

export function hasCompactionTrigger(body: any): boolean {
  return Array.isArray(body?.input) && body.input.some((it: any) => it?.type === 'compaction_trigger');
}

/**
 * Replace gateway-issued compaction items in a Responses body with developer
 * summary messages. Returns the same object when nothing changed.
 */
export function expandCompactionCapsules(body: any): any {
  if (!Array.isArray(body?.input)) return body;
  let changed = false;
  const input = body.input.map((it: any) => {
    if (it?.type !== 'compaction') return it;
    const data = openCapsule(it.encrypted_content);
    if (!data) return it;
    changed = true;
    return {
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: COMPACTION_CONTEXT_PREFIX + data.summary }],
    };
  });
  return changed ? { ...body, input } : body;
}

/** Non-stream summary turn built from a compact / compaction_trigger request. */
export function buildSummaryRequest(body: any): any {
  const prompt = { type: 'message', role: 'user', content: [{ type: 'input_text', text: COMPACTION_SUMMARY_PROMPT }] };
  let input: any[];
  if (Array.isArray(body?.input)) input = body.input.filter((it: any) => it?.type !== 'compaction_trigger');
  else if (typeof body?.input === 'string' && body.input) input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }];
  else input = [];
  const next: any = { ...expandCompactionCapsules({ ...body, input: [...input, prompt] }) };
  for (const f of ['stream', 'tools', 'tool_choice', 'previous_response_id', 'parallel_tool_calls', 'additional_tools', 'truncation', 'metadata', 'store', 'include', 'prompt_cache_key']) {
    delete next[f];
  }
  next.stream = false;
  return next;
}

/** Summary text from a non-stream Responses (or Claude / Gemini / chat) payload. */
export function extractSummaryText(payload: any): string {
  const parts: string[] = [];
  if (Array.isArray(payload?.output)) {
    for (const item of payload.output) {
      if (item?.type !== 'message') continue;
      if (typeof item.content === 'string') parts.push(item.content);
      else for (const c of item.content || []) if (c?.type === 'output_text' && c.text) parts.push(c.text);
    }
    if (parts.length) return parts.join('\n');
  }
  const cands = payload?.response?.candidates ?? payload?.candidates;
  if (Array.isArray(cands) && cands[0]) {
    for (const p of cands[0].content?.parts || []) if (!p.thought && p.text) parts.push(p.text);
    if (parts.length) return parts.join('\n');
  }
  if (Array.isArray(payload?.content)) {
    for (const b of payload.content) if (b?.type === 'text' && b.text) parts.push(b.text);
    if (parts.length) return parts.join('\n');
  }
  return payload?.choices?.[0]?.message?.content || '';
}

export interface CompactionUsage { input: number; output: number }

function usageNode(u: CompactionUsage) {
  return {
    input_tokens: u.input,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: u.output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: u.input + u.output,
  };
}

function ids() {
  const n = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  return { responseId: `resp_asx_compact_${n}`, itemId: `cmp_asx_compact_${n}` };
}

/** `/v1/responses/compact` JSON body (object `response.compaction`). */
export function compactionResponse(model: string, capsule: string, usage: CompactionUsage): any {
  const { responseId, itemId } = ids();
  return {
    id: responseId,
    object: 'response.compaction',
    status: 'completed',
    created_at: Math.floor(Date.now() / 1000),
    model,
    output: [{ type: 'compaction', status: 'completed', id: itemId, encrypted_content: capsule }],
    usage: usageNode(usage),
  };
}

/** SSE frames for an inline `compaction_trigger` turn on /v1/responses. */
export function compactionStreamFrames(model: string, capsule: string, usage: CompactionUsage): string[] {
  const { responseId, itemId } = ids();
  const now = Math.floor(Date.now() / 1000);
  const base = { id: responseId, object: 'response', created_at: now, model, background: false, error: null };
  const inProgress = { type: 'compaction', status: 'in_progress', id: itemId, encrypted_content: capsule };
  const done = { ...inProgress, status: 'completed' };
  const events: Array<[string, any]> = [
    ['response.created', { type: 'response.created', sequence_number: 0, response: { ...base, status: 'in_progress', output: [] } }],
    ['response.in_progress', { type: 'response.in_progress', sequence_number: 1, response: { ...base, status: 'in_progress', output: [] } }],
    ['response.output_item.added', { type: 'response.output_item.added', sequence_number: 2, output_index: 0, item: inProgress }],
    ['response.output_item.done', { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: done }],
    ['response.completed', { type: 'response.completed', sequence_number: 4, response: { ...base, status: 'completed', completed_at: now, output: [done], usage: usageNode(usage) } }],
  ];
  return events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
}
