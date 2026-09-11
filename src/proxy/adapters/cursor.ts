// Cursor backend adapter: agent RPC to the Cursor inference host.
//
// Transport: HTTP/2 bidi-streaming AgentService/Run (fetch cannot speak h2,
// so this backend plugs a custom executeRequest into the proxy server).
// Model + effort map to RequestedModel {model_id, parameters} exactly like
// the CLI (`--model 'base[effort=high]'`); legacy suffixed slugs are split
// into base + params. Agent tools ride as MCP tool definitions and come back
// as MCP tool calls the proxy can execute.

import { randomUUID } from 'node:crypto';
import type { BackendAdapter, CommonEvent, CommonRequest } from '../types.js';
import { cursorTokenFromCred } from '../../providers/cursor.js';
import { backendChoices, resolveChoice, cursorBaseForVariant } from '../models.js';
import {
  CURSOR_RUN_PATH,
  buildAgentRunFrame,
  cursorAgentBaseUrl,
  cursorRunHeaders,
  executeH2Post,
  runAgentTurn,
  parseCursorModelRef,
  splitCursorVariant,
  CursorRunParser,
  type CursorHistoryToolCall,
} from './cursor-proto.js';
import { dlog } from '../../utils/log.js';

export interface CursorResolvedModel {
  modelId: string;
  params: Record<string, string>;
  isVariantString: boolean;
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
  if (effort) params.effort = effort;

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

function toHistoryToolCalls(list: CommonRequest['messages'][number]['toolCalls']): CursorHistoryToolCall[] | undefined {
  if (!list?.length) return undefined;
  return list.map((t) => ({ id: t.id, name: t.name, argsJson: t.arguments }));
}

/**
 * Flatten the full turn history into one role-marked user text. Cursor turns
 * are stateful server-side (encrypted state blobs); the proxy instead runs
 * every turn stateless (fresh conversation, empty state) with the transcript
 * inlined — the model still sees all prior turns and tool results.
 *
 * When tools are declared, an explicit tool manifest leads the message: the
 * model otherwise prefers its built-in shell/read/edit tools, which the proxy
 * cannot execute. Only calls to the listed MCP tools can run.
 */
export function flattenTranscript(req: CommonRequest): string {
  const parts: string[] = [];
  const tools = req.tools || [];
  if (tools.length > 0) {
    const lines = tools.map((t) => `- ${t.name}${t.description ? `: ${t.description.split('\n')[0].slice(0, 160)}` : ''}`);
    parts.push(`[available tools — these are your ONLY tools]\n${lines.join('\n')}\n\nCall ONLY these tools by exact name with JSON arguments. Built-in shell, file, edit, search, task, or any other non-listed tool DOES NOT EXIST here: calling one fails the turn. If no listed tool fits, say so in text.`);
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

export const cursorBackend = {
  buildRequest(req: CommonRequest, cred: string) {
    const token = cursorTokenFromCred(cred);
    if (!token) throw new Error('cursor backend: no access token in stored credential');
    const sel = resolveCursorModel(req);
    const requestId = randomUUID();
    const body = buildAgentRunFrame({
      modelId: sel.modelId,
      modelParams: sel.params,
      isVariantString: sel.isVariantString,
      messages: [{ role: 'user', content: flattenTranscript(req) }],
      tools: req.tools?.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      conversationId: randomUUID(),
      includeHistory: false,
    });
    dlog(`[cursor-backend] model=${sel.modelId} params=${JSON.stringify(sel.params)} turns=${req.messages.length} tools=${req.tools?.length || 0} bytes=${body.length}`);
    return {
      url: `${cursorAgentBaseUrl()}${CURSOR_RUN_PATH}`,
      headers: cursorRunHeaders(token, requestId),
      body,
    };
  },

  executeRequest(req: { url: string; headers: Record<string, string>; body: string | Uint8Array }) {
    const body = typeof req.body === 'string' ? new TextEncoder().encode(req.body) : req.body;
    return runAgentTurn({ url: req.url, headers: req.headers, body }, { onLog: (m) => dlog(m) });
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
