// Cursor backend adapter: agent RPC to the Cursor inference host.
//
// Transport: HTTP/2 bidi-streaming AgentService/Run (fetch cannot speak h2).
// Conversation semantics mirror the real cursor-agent CLI (reverse-engineered
// from the 2026.09.10 bundle):
//   - conversation_id = a random UUID minted once per conversation (the CLI's
//     agentId); conversation_group_id defaults to it; agent_session_id unset.
//   - conversation_state echoes the latest conversation_checkpoint_update the
//     server pushed (minus the usage tree the CLI strips before sending).
//   - turn history lives in the state's blob ids; the server fetches them back
//     over the run's KV channel from our persistent per-conversation blob map.
//   - MCP tool calls arrive as exec_server_message; the run stays open and the
//     agent's tool results return as exec_client_message mcp_result replies on
//     the same stream — the turn never ends for a tool call.
//   - client_heartbeat every 5s while a run is open.
// Model + effort map to RequestedModel {model_id, parameters} exactly like
// the CLI (`--model 'base[effort=high]'`); legacy suffixed slugs are split
// into base + params.

import { createHash, randomUUID } from 'node:crypto';
import type { BackendAdapter, CommonEvent, CommonRequest, CommonToolDef } from '../types.js';
import { crossWireTools } from '../native-tools.js';
import { cursorTokenFromCred } from '../../providers/cursor.js';
import { backendChoices, resolveChoice, cursorBaseForVariant } from '../models.js';
import {
  CURSOR_RUN_PATH,
  buildAgentRunFrame,
  buildConversationActionFrame,
  buildMcpResultFrame,
  buildNativeResultFrames,
  concat,
  cursorAgentBaseUrl,
  cursorRunHeaders,
  CursorBlobStore,
  CursorRun,
  CursorRunParser,
  parseCursorModelRef,
  splitCursorVariant,
  stripConversationStateForSend,
  type CursorHistoryToolCall,
} from './cursor-proto.js';
import { dlog } from '../../utils/log.js';
import { normalizeDevinEffort } from '../model-id.js';

export interface CursorResolvedModel {
  modelId: string;
  params: Record<string, string>;
  isVariantString: boolean;
}

/** Reasoning-effort rank on the Cursor ladder (variant-derived). */
const CURSOR_EFFORT_RANK: Record<string, number> = {
  none: 0, minimal: 0, low: 1, medium: 2, high: 3, 'extra-high': 4, xhigh: 4, max: 5,
};

/**
 * Snap a requested effort onto the effort tokens this base's catalog variants
 * actually accept (e.g. codex `max`/`ultra` on grok-4.6 → `xhigh`). Models with
 * no known variant ladder get the request verbatim.
 */
export function snapCursorEffort(effort: string, allowed?: readonly string[]): string {
  const want = effort.toLowerCase();
  if (!allowed?.length) return want;
  if (allowed.includes(want)) return want;
  const norm = normalizeDevinEffort(want) || want;
  if (allowed.includes(norm)) return norm;
  const target = CURSOR_EFFORT_RANK[norm] ?? 2;
  return [...allowed].sort((a, b) => {
    const da = Math.abs((CURSOR_EFFORT_RANK[a] ?? 2) - target);
    const db = Math.abs((CURSOR_EFFORT_RANK[b] ?? 2) - target);
    return da - db || allowed.indexOf(a) - allowed.indexOf(b);
  })[0];
}

/**
 * Resolve (agent model id, request effort) to a cursor model selection.
 * Precedence: request effort > bracket params > slug-derived/choice default.
 * Exact legacy slugs the splitter cannot decompose are sent verbatim.
 */
export function resolveCursorModel(req: CommonRequest): CursorResolvedModel {
  const choice = resolveChoice('cursor', req.model);
  const ref = parseCursorModelRef(req.model);
  const params: Record<string, string> = {};
  let base: string;
  if (ref.hasBrackets) {
    base = ref.base || choice.model;
    Object.assign(params, ref.params);
  } else {
    const split = splitCursorVariant(choice.model);
    base = split.base;
    if (split.effort) params.effort = split.effort;
    if (split.thinking) params.thinking = 'true';
    if (split.fast) params.fast = 'true';
  }
  const effort = req.reasoningEffort || (ref.hasBrackets ? params.effort : undefined) || choice.effort;
  if (effort) params.effort = snapCursorEffort(effort, choice.efforts);

  // Known-but-unparseable legacy slug (no brackets, no params derived): send verbatim.
  const raw = ref.hasBrackets ? '' : req.model.trim();
  if (raw && Object.keys(params).length === 0) {
    const knownBase = cursorBaseForVariant(raw);
    if (knownBase && knownBase !== raw) {
      return { modelId: raw, params: {}, isVariantString: true };
    }
  }
  if (!base) base = backendChoices('cursor')[0]?.model || 'gpt-5-mini';
  return { modelId: base, params, isVariantString: false };
}

/**
 * Flatten messages into one role-marked user text. Used for a conversation's
 * FIRST turn (no checkpoint state exists yet, so all context must ride the
 * user message) and for orphaned tails when a run died before results could
 * be delivered.
 *
 * When tools are declared, an explicit tool manifest leads the message: the
 * model otherwise prefers its built-in shell/read/edit tools. The proxy maps
 * the common ones onto the agent's tools (native-tools.ts), but direct calls
 * to the listed MCP tools are the reliable path.
 */
export function flattenTranscript(req: CommonRequest): string {
  const parts: string[] = [];
  const tools = crossWireTools(req.tools) || [];
  if (tools.length > 0) {
    const lines = tools.map((t) => `- ${t.name}${t.description ? `: ${t.description.split('\n')[0].slice(0, 160)}` : ''}`);
    parts.push(`[available tools — these are your ONLY tools]\n${lines.join('\n')}\n\nCall ONLY these tools by exact name with JSON arguments. Built-in task, subagent, or any other non-listed tool is unavailable here. If no listed tool fits, say so in text.`);
  }
  if (req.system) {
    parts.push(`[system]\n${req.system}`);
  }
  for (const m of req.messages) {
    if (m.role === 'user') {
      parts.push(`[user]\n${m.content}`);
    } else if (m.role === 'assistant') {
      if (m.content) parts.push(`[assistant]\n${m.content}`);
      for (const t of m.toolCalls || []) {
        parts.push(`[assistant tool call: ${t.name} (id ${t.id})]\n${t.arguments}`);
      }
    } else {
      const head = `[tool result${m.toolName ? ` ${m.toolName}` : ''}${m.toolCallId ? ` (id ${m.toolCallId})` : ''}${m.isError ? ' (error)' : ''}]`;
      parts.push(`${head}\n${m.content}`);
    }
  }
  return parts.join('\n\n');
}

/**
 * Render the not-yet-sent tail of the transcript for a continuing run. The
 * real client sends only the new user message (everything else already lives
 * in the server's checkpoint state); mixed tails — e.g. tool results whose
 * run died — are folded in role-marked like flattenTranscript.
 */
function renderTail(tail: CommonRequest['messages'], _hasTools: boolean): string {
  // Assistant messages are echoes of upstream's own output — the server's
  // checkpoint state already holds them; only user/tool content is new.
  const t = tail.filter((m) => m.role !== 'assistant');
  if (t.length === 1 && t[0].role === 'user') return t[0].content;
  return flattenTranscript({ messages: t } as CommonRequest);
}

// --- per-conversation state --------------------------------------------------
// The downstream agent resends its full transcript each request; the registry
// tracks how much of it we already delivered upstream so each run/action only
// carries the delta — exactly like the CLI, which stores one state per agent.

export interface CursorConv {
  /** Wire conversation_id — minted once (the CLI's agentId = randomUUID). */
  conversationId: string;
  /** Latest conversation_checkpoint_update payload (raw bytes). */
  state: Uint8Array | null;
  /** KV blob store shared by all runs of this conversation (bounded LRU — C1). */
  blobs: CursorBlobStore;
  /** Open run awaiting MCP tool results, if any. */
  run: CursorRun | null;
  /** How many transcript messages were already delivered upstream. */
  consumedCount: number;
  /** Hash of the consumed prefix — detects compaction/forks/rewrites. */
  consumedHash: string;
  touchedAt: number;
}

/** Conversation registry — exported for tests; use cursorConversationKey for keys. */
export const conversations = new Map<string, CursorConv>();
const CONV_TTL_MS = 6 * 60 * 60 * 1000;
const CONV_MAX = 64;

/** Internal registry key (NOT sent on the wire): one agent conversation. */
export function cursorConversationKey(req: CommonRequest, modelId: string): string {
  const firstUser = req.messages.find((m) => m.role === 'user')?.content
    || req.messages[0]?.content
    || '';
  return createHash('sha256')
    .update(modelId)
    .update('\n')
    .update(req.system || '')
    .update('\n')
    .update(firstUser)
    .digest('hex');
}

/** Canonical hash of transcript messages (exported for tests). */
export function transcriptHash(msgs: CommonRequest['messages']): string {
  const h = createHash('sha256');
  for (const m of msgs) {
    h.update(m.role).update('\0')
      .update(m.content || '').update('\0')
      .update(m.toolCallId || '').update('\0')
      .update(m.toolName || '').update('\0')
      .update(m.isError ? '1' : '0').update('\0')
      .update((m.toolCalls || []).map((t) => `${t.id}${t.name}${t.arguments}`).join(','))
      .update('\n');
  }
  return h.digest('hex');
}

function sweepConversations() {
  const now = Date.now();
  for (const [k, c] of conversations) {
    if (now - c.touchedAt > CONV_TTL_MS || conversations.size > CONV_MAX) {
      c.run?.close();
      conversations.delete(k);
    }
  }
}

/**
 * Get (or create) the conversation for this request. If the already-consumed
 * prefix no longer matches (history rewrite/compaction), reset it — a fresh
 * conversationId, empty state and blob store, like a brand-new CLI agent.
 */
function conversationFor(key: string, req: CommonRequest): { conv: CursorConv; tail: CommonRequest['messages'] } {
  sweepConversations();
  let conv = conversations.get(key);
  if (!conv) {
    conv = {
      conversationId: randomUUID(),
      state: null,
      blobs: new CursorBlobStore(),
      run: null,
      consumedCount: 0,
      consumedHash: '',
      touchedAt: Date.now(),
    };
    conversations.set(key, conv);
  }
  if (conv.consumedCount > 0) {
    const prefix = req.messages.slice(0, conv.consumedCount);
    const ok = req.messages.length >= conv.consumedCount && transcriptHash(prefix) === conv.consumedHash;
    if (!ok) {
      conv.conversationId = randomUUID();
      conv.state = null;
      conv.blobs.clear();
      conv.run?.close();
      conv.run = null;
      conv.consumedCount = 0;
      conv.consumedHash = '';
    }
  }
  conv.touchedAt = Date.now();
  return { conv, tail: req.messages.slice(conv.consumedCount) };
}

/** Test hook: drop all conversation state. */
export function resetCursorConversations() {
  for (const c of conversations.values()) c.run?.close();
  conversations.clear();
}

// --- request planning ---------------------------------------------------------

interface FreshPlan {
  kind: 'fresh';
  conv: CursorConv;
  /** Tools the agent declared (native exec ops run through them). */
  tools?: CommonToolDef[];
  commit: () => void;
}

interface ContinuePlan {
  kind: 'continue';
  conv: CursorConv;
  run: CursorRun;
  frames: Uint8Array[];
  resolved: string[];
  delivered: boolean;
  /** Re-encoded run request used when the open run died before delivery. */
  fallback: { body: Uint8Array };
  /** Tools the agent declared (native exec ops run through them). */
  tools?: CommonToolDef[];
  commit: () => void;
}

type CursorPlan = FreshPlan | ContinuePlan;
const plans = new WeakMap<Uint8Array, CursorPlan>();

export const cursorBackend = {
  buildRequest(req: CommonRequest, cred: string) {
    const token = cursorTokenFromCred(cred);
    if (!token) throw new Error('cursor backend: no access token in stored credential');
    const sel = resolveCursorModel(req);
    const requestId = randomUUID();
    const url = `${cursorAgentBaseUrl()}${CURSOR_RUN_PATH}`;
    const headers = cursorRunHeaders(token, requestId);
    // Cursor sees function-shaped tools only; home-provider builtins are dropped.
    const mcpTools = crossWireTools(req.tools)?.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    const hasTools = (mcpTools?.length || 0) > 0;
    const { conv, tail } = conversationFor(cursorConversationKey(req, sel.modelId), req);
    const commit = () => {
      conv.consumedCount = req.messages.length;
      conv.consumedHash = transcriptHash(req.messages);
      conv.touchedAt = Date.now();
    };
    const run = conv.run;

    // Continue a live run: the real client answers exec tool calls on the same
    // stream; the turn never ended for them.
    if (run && !run.closed && run.pendingCalls.size > 0) {
      const frames: Uint8Array[] = [];
      const resolved: string[] = [];
      const rest: CommonRequest['messages'] = [];
      for (const m of tail) {
        const call = m.role === 'tool' && m.toolCallId ? run.pendingCalls.get(m.toolCallId) : undefined;
        if (call) {
          frames.push(...(call.native ? buildNativeResultFrames(call, m.content, !!m.isError) : [buildMcpResultFrame(call, m.content, !!m.isError)]));
          resolved.push(m.toolCallId!);
        } else if (m.role === 'assistant') {
          // Echo of upstream output (text + the very tool calls being answered):
          // the server already has it — the real client never resends it.
          continue;
        } else {
          rest.push(m);
        }
      }
      if (resolved.length > 0) {
        // Anything left over (e.g. a user message typed while tools ran) goes
        // as a mid-run conversation_action — the CLI's steering channel.
        if (rest.length > 0) frames.push(buildConversationActionFrame(renderTail(rest, hasTools), hasTools));
        const body = concat(...frames);
        const fallbackBody = buildAgentRunFrame({
          modelId: sel.modelId,
          modelParams: sel.params,
          isVariantString: sel.isVariantString,
          messages: [{ role: 'user', content: renderTail(tail, hasTools) }],
          tools: mcpTools,
          conversationId: conv.conversationId,
          conversationState: conv.state ? stripConversationStateForSend(conv.state) : undefined,
          includeHistory: false,
        });
        plans.set(body, { kind: 'continue', conv, run, frames, resolved, delivered: false, fallback: { body: fallbackBody }, tools: req.tools, commit });
        dlog(`[cursor-backend] continue run conv=${conv.conversationId.slice(0, 8)} results=${resolved.length} extra=${rest.length}`);
        return { url, headers, body };
      }
      // Tail carries no tool results (e.g. user steered while calls were
      // pending): the run can make no progress — abandon it and start fresh.
      run.close();
      conv.run = null;
    }

    // New run. First turn inlines the flattened transcript (no checkpoint yet);
    // later turns send only the delta — history comes from checkpoint blobs.
    const isFresh = !conv.state;
    const userText = isFresh
      ? flattenTranscript(req)
      : tail.length
        ? renderTail(tail, hasTools)
        : [...req.messages].reverse().find((m) => m.role === 'user')?.content || '';
    const body = buildAgentRunFrame({
      modelId: sel.modelId,
      modelParams: sel.params,
      isVariantString: sel.isVariantString,
      messages: [{ role: 'user', content: userText }],
      tools: mcpTools,
      conversationId: conv.conversationId,
      conversationState: conv.state ? stripConversationStateForSend(conv.state) : undefined,
      includeHistory: false,
    });
    plans.set(body, { kind: 'fresh', conv, tools: req.tools, commit });
    dlog(`[cursor-backend] run conv=${conv.conversationId.slice(0, 8)} model=${sel.modelId} params=${JSON.stringify(sel.params)} state=${conv.state?.length || 0}B tail=${tail.length} tools=${req.tools?.length || 0} bytes=${body.length}`);
    return { url, headers, body };
  },

  async executeRequest(req: { url: string; headers: Record<string, string>; body: string | Uint8Array }) {
    const body = typeof req.body === 'string' ? new TextEncoder().encode(req.body) : req.body;
    const plan = plans.get(body);
    const onLog = (m: string) => dlog(m);

    if (plan?.kind === 'continue') {
      const { conv, run } = plan;
      if (!run.closed) {
        if (!plan.delivered) {
          run.deliver(plan.frames, plan.resolved);
          plan.delivered = true;
        }
        plan.commit();
        return run.attach();
      }
      // The run died between buildRequest and here: restart it as a fresh run
      // carrying the tail as a user message (degraded but lossless).
      const { run: revived, res } = await CursorRun.start(
        { url: req.url, headers: req.headers, body: plan.fallback.body },
        { blobs: conv.blobs, onCheckpoint: (s) => { conv.state = s; } },
        { onLog, tools: plan.tools },
      );
      conv.run = revived;
      plan.commit();
      return res;
    }

    const conv = plan?.conv;
    const deps = conv
      ? { blobs: conv.blobs, onCheckpoint: (s: Uint8Array) => { conv.state = s; } }
      : { blobs: new CursorBlobStore() };
    const { run, res } = await CursorRun.start({ url: req.url, headers: req.headers, body }, deps, { onLog, tools: plan?.tools });
    if (conv) conv.run = run;
    plan?.commit();
    return res;
  },

  /**
   * The downstream client went away mid-request. A run waiting on MCP tool
   * results can never be satisfied now — its pending call ids belong to this
   * dead turn — so close it rather than letting it linger to the tool-wait
   * watchdog. The next request starts a fresh run off the checkpoint state.
   */
  abortRequest(req: { url: string; headers: Record<string, string>; body: string | Uint8Array }) {
    const body = typeof req.body === 'string' ? new TextEncoder().encode(req.body) : req.body;
    const plan = plans.get(body);
    const run = plan?.conv.run;
    if (run && !run.closed && run.pendingCalls.size > 0) {
      run.close();
      if (plan) plan.conv.run = null;
    }
  },

  // Text path is unused: the server prefers createBinaryParser when present.
  parseStreamChunk(_block: string): CommonEvent[] {
    return [];
  },

  createBinaryParser() {
    const parser = new CursorRunParser();
    return {
      push(chunk: Uint8Array): CommonEvent[] {
        return parser.push(chunk) as CommonEvent[];
      },
      flush(): CommonEvent[] {
        return parser.flush() as CommonEvent[];
      },
    };
  },
} satisfies BackendAdapter;
