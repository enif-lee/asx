// Codex (ChatGPT subscription) backend adapter — speaks the ChatGPT Responses API.
// Verified contract (Pro account, 2026-06):
//   POST https://chatgpt.com/backend-api/codex/responses
//   headers: Authorization: Bearer <access_token>, chatgpt-account-id: <account_id>,
//            OpenAI-Beta: responses=experimental, originator: codex_cli_rs, accept: text/event-stream
//   body: { model, instructions, input:[{type:message,role,content:[{type:input_text,text}]}],
//           stream:true, store:false, tools:[...], tool_choice, parallel_tool_calls, reasoning:{effort}, include:[] }
//   SSE: response.output_text.delta {delta}, response.output_text.done {text},
//        response.output_item.added/done {item:{type:function_call,...}},
//        response.function_call_arguments.delta {delta}, response.completed.
import { isContextOverflowMessage } from '../types.js';
import { responsesTerminal } from '../finish-reason.js';
import { claudeUuidFromSeed } from './claude.js';
import { fitToolChoice, normalizeToolChoice, responsesToolChoice } from '../tool-choice.js';
import { randomUUID, createHash } from 'node:crypto';
import type { AgentAdapter, BackendAdapter, CommonRequest, CommonEvent, CommonResponse, CommonMessage, CommonPart, CommonToolDef, StreamCtx } from '../types.js';
import { responsesUsage } from '../usage-events.js';
import { resolveChoice, normalizeDevinEffort } from '../models.js';
import { contextWindowForModelId } from '../model-id.js';
import { sseEvent as resp, sseHeaders, toText, chatContentParts } from './util.js';
import { crossWireFunctionTool } from '../native-tools.js';
import { decodeJwtClaims } from '../../utils/jwt.js';

export const CODEX_URL = 'https://chatgpt.com/backend-api/codex/responses';

export function codexAuthFromCred(cred: string): { token: string; account: string } {
  try {
    const d = JSON.parse(cred);
    const t = d.tokens || d;
    let account = t.account_id || d.account_id || '';
    if (!account && t.id_token) {
      // auth.json often stores no account_id; the id_token carries it as
      // claims['https://api.openai.com/auth'].chatgpt_account_id (codex jwt_parser).
      const claims = decodeJwtClaims(t.id_token);
      account = claims?.['https://api.openai.com/auth']?.chatgpt_account_id || '';
    }
    return { token: t.access_token || t.id_token || '', account };
  } catch {
    return { token: cred, account: '' }; // cred was a bare token, not an auth.json
  }
}

// COMMON tool defs -> Responses flat function tools. Provider-native builtins pass
// through for the kinds Codex knows; the rest are dropped, never faked as functions.
export function toResponsesTools(tools?: CommonToolDef[]): any[] {
  return (tools || [])
    .map((declared) => {
      if (declared.native?.kind === 'web_search') return { type: 'web_search' };
      if (declared.native?.kind === 'codex_builtin' || declared.native?.kind === 'codex_custom') return declared.native.raw as any;
      const t = crossWireFunctionTool(declared);
      if (!t) return null;
      return {
        type: 'function',
        name: t.name,
        description: t.description || '',
        parameters: t.parameters || { type: 'object', properties: {} },
        strict: t.strict ?? false,
      };
    })
    .filter(Boolean);
}

// COMMON parts -> Responses content items (image parts become input_image/output_image).
function responsesContent(parts: CommonPart[] | undefined, fallback: string, assistant: boolean): any[] {
  const textType = assistant ? 'output_text' : 'input_text';
  const imgType = assistant ? 'output_image' : 'input_image';
  const items: any[] = [];
  for (const p of parts || []) {
    if (p.type === 'text' && p.text) items.push({ type: textType, text: p.text });
    else if (p.type === 'image') items.push({ type: imgType, image_url: `data:${p.mime};base64,${p.data}` });
    // thinking parts are Responses-internal reasoning items — rebuilt by reasoningItems()
  }
  if (items.length) return items;
  return [{ type: textType, text: fallback }];
}

// --- Input item id hygiene (X6) -------------------------------------------------
// Codex caps input item ids at 64 chars and expects type prefixes
// (msg/rs/fc/ctc/ctco). Overlong ids are hash-shortened with a deterministic
// sha256 suffix — mirrors CLIProxyAPI helps.SanitizeCodexInputItemIDs.
const CODEX_ITEM_ID_LIMIT = 64;
const CODEX_ITEM_ID_PREFIX: Record<string, string> = {
  message: 'msg',
  reasoning: 'rs',
  function_call: 'fc',
  custom_tool_call: 'ctc',
  custom_tool_call_output: 'ctco',
};

function shortenCodexItemId(id: string): string {
  const runes = [...id];
  if (runes.length <= CODEX_ITEM_ID_LIMIT) return id;
  const suffix = '_' + createHash('sha256').update(id).digest('hex').slice(0, 16);
  return runes.slice(0, CODEX_ITEM_ID_LIMIT - suffix.length).join('') + suffix;
}

// `seed` is the stable value the id derives from (call id, encrypted blob, seq).
function codexItemId(type: string, seed: string): string {
  const prefix = CODEX_ITEM_ID_PREFIX[type];
  let id = seed;
  if (prefix && id && !id.startsWith(prefix)) id = `${prefix}_${id}`;
  return shortenCodexItemId(id);
}

// Extract displayable text from a reasoning item's summary/content part arrays
// ({type:'summary_text'|'reasoning_text', text} or bare strings).
function reasoningText(parts: any): string {
  if (!Array.isArray(parts)) return '';
  return parts.map((s: any) => (typeof s === 'string' ? s : s?.text) || '').filter(Boolean).join('\n');
}

// thinking parts -> Responses `reasoning` input items. Only same-family replays
// carry `encrypted_content` (a signature is provider-signed and invalid on any
// other family — cross-wire thinking stays dropped, as before).
function reasoningItems(parts: CommonPart[] | undefined, replay: boolean): any[] {
  if (!replay) return [];
  const out: any[] = [];
  for (const p of parts || []) {
    if (p.type !== 'thinking') continue;
    if (!p.signature && !p.text) continue;
    const item: any = {
      type: 'reasoning',
      id: codexItemId('reasoning', p.signature || p.text || 'reasoning'),
      summary: p.text ? [{ type: 'summary_text', text: p.text }] : [],
    };
    if (p.signature) item.encrypted_content = p.signature;
    out.push(item);
  }
  return out;
}

// True when the message carries user/assistant-visible content (text/image part or
// non-empty content string) — a thinking-only assistant turn emits reasoning items
// and no empty message.
function hasVisibleContent(m: CommonMessage): boolean {
  if (m.content) return true;
  return (m.parts || []).some((p) => (p.type === 'text' && !!p.text) || p.type === 'image');
}

// COMMON messages -> Responses `input` items, preserving reasoning items, tool
// calls and results so a multi-turn tool session survives the round trip.
/**
 * prompt_cache_key / session_id for a request. Normal turns key on the
 * conversation (system + first user message) so one session keeps one warm
 * cache. Tool-less side calls — Claude Code's auto-mode security monitor,
 * titles, summaries — carry a large fixed system prompt and a different user
 * message every time; keyed per conversation they never hit the cache (a
 * ~28k-token verdict prompt went fully uncached on every tool call). They key
 * on the full system prompt alone, so every call shares the cached prefix.
 */
export function codexCacheKey(system: string, req: Pick<CommonRequest, 'tools' | 'messages'>): string {
  if (!req.tools?.length) return claudeUuidFromSeed(`asx:codex:side:${createHash('sha256').update(system).digest('hex')}`);
  const firstUser = req.messages.find((m) => m.role === 'user');
  return claudeUuidFromSeed(`asx:codex:session:${system.slice(0, 2000)}\u0000${firstUser?.content ?? ''}`);
}

export function messagesToInput(messages: CommonMessage[], replayReasoning: boolean): any[] {
  const out: any[] = [];
  let msgSeq = 0;
  // Some agents (Devin) omit call ids; ChatGPT rejects an empty call_id. Give
  // id-less calls a stable id and pair id-less results with the oldest
  // still-unanswered call.
  let synthSeq = 0;
  const pending: string[] = [];
  const callIdFor = (id: string | undefined) => id || `call_asx_${++synthSeq}`;
  // Tool-result images (Claude Read on a png, grok read_file) ride an
  // input_image user message after the run of outputs; function_call_output is text.
  let pendingImages: any[] = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    out.push({ type: 'message', id: `msg_${msgSeq++}`, role: 'user', content: [{ type: 'input_text', text: 'Image(s) returned by the tool call(s) above:' }, ...pendingImages] });
    pendingImages = [];
  };
  for (const m of messages) {
    if (m.role === 'system') continue; // folded into instructions
    if (m.role !== 'tool') flushImages();
    if (m.role === 'tool') {
      for (const p of m.parts || []) {
        if (p.type === 'image') pendingImages.push({ type: 'input_image', image_url: `data:${p.mime};base64,${p.data}` });
      }
      let callId = m.toolCallId || '';
      if (!callId) {
        const paired = pending.shift();
        if (!paired) {
          // No call to answer: a dangling function_call_output 400s upstream,
          // so keep the content as plain context instead.
          out.push({ type: 'message', id: `msg_${msgSeq++}`, role: 'user', content: [{ type: 'input_text', text: `Tool result: ${m.content ?? ''}` }] });
          continue;
        }
        callId = paired;
      } else { const i = pending.indexOf(callId); if (i >= 0) pending.splice(i, 1); }
      // function_call_output's item id is optional; ChatGPT now rejects any id
      // not shaped like its own (`fc…`), e.g. Gemini's UUID call ids. The
      // call_id alone links the output to its function_call.
      out.push({
        type: 'function_call_output',
        call_id: callId,
        output: m.content || (m.parts?.some((p) => p.type === 'image') ? '(image attached below)' : ''),
      });
      continue;
    }
    if (m.role === 'assistant') {
      pending.length = 0; // results only answer the immediately preceding assistant turn
      out.push(...reasoningItems(m.parts, replayReasoning));
      if (hasVisibleContent(m)) {
        out.push({ type: 'message', id: `msg_${msgSeq++}`, role: 'assistant', content: responsesContent(m.parts, m.content, true) });
      }
      for (const tc of m.toolCalls || []) {
        const callId = callIdFor(tc.id);
        pending.push(callId);
        out.push({
          type: 'function_call',
          id: codexItemId('function_call', callId),
          call_id: callId,
          name: tc.name,
          arguments: tc.arguments || '{}',
        });
      }
      continue;
    }
    out.push({
      type: 'message',
      id: `msg_${msgSeq++}`,
      role: 'user',
      content: responsesContent(m.parts, m.content, false),
    });
  }
  flushImages();
  return out;
}

export const codexBackend: BackendAdapter = {
  buildRequest(req: CommonRequest, cred: string) {
    const { token, account } = codexAuthFromCred(cred);
    // Codex Responses forbids role=system in `input` — system goes only in `instructions`.
    // Fold any system-role messages (some agents leave them in the array) into instructions.
    const sys = [req.system, ...req.messages.filter((m) => m.role === 'system').map((m) => m.content)]
      .filter(Boolean).join('\n');
    // Reasoning items replay only same-family: encrypted_content is a signed blob
    // another provider family could not have produced (and must never receive).
    const input = messagesToInput(req.messages, req.sourceFamily === 'responses');
    // A system-only request (grok helper roles do this) leaves no input items;
    // ChatGPT 400s on an empty input, so hand the instructions a user turn.
    if (!input.length) input.push({ type: 'message', id: 'msg_0', role: 'user', content: [{ type: 'input_text', text: 'Follow the instructions above.' }] });
    // The agent sends the picked choice id (e.g. "gpt-5.6-sol-high") as the model.
    const choice = resolveChoice('codex', req.model);
    const tools = toResponsesTools(req.tools);
    const conversationKey = codexCacheKey(sys, req);
    const body = {
      model: choice.model,
      instructions: sys || 'You are a helpful assistant.',
      input,
      stream: true,           // codex backend only streams; server accumulates if agent wanted non-stream
      store: false,
      tools,
      tool_choice: responsesToolChoice(fitToolChoice(req.toolChoice, tools.map((t: any) => t.name).filter(Boolean)), new Set((req.tools || []).filter((t) => t.native?.kind === 'codex_custom').map((t) => t.name))) || 'auto',
      parallel_tool_calls: req.parallelToolCalls ?? false,
      reasoning: { effort: req.reasoningEffort || choice.effort || 'low' },
      // Ask for signed reasoning blobs so the next turn's input can replay them,
      // and for the pages a server-side web_search visited.
      include: ['reasoning.encrypted_content', ...(tools.some((t: any) => t.type === 'web_search') ? ['web_search_call.action.sources'] : [])],
      // Stable per conversation so ChatGPT's prompt cache hits across turns
      // (a fresh key per request made every cross-wire turn a cold prefill).
      prompt_cache_key: conversationKey,
    };
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'OpenAI-Beta': 'responses=experimental',
      originator: 'codex_cli_rs',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      session_id: conversationKey,
    };
    if (account) headers['chatgpt-account-id'] = account; // omit, never send ''
    return {
      url: CODEX_URL,
      headers,
      body: JSON.stringify(body),
    };
  },

  parseStreamChunk(block: string): CommonEvent[] {
    const out: CommonEvent[] = [];
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let j: any;
      try { j = JSON.parse(payload); } catch { continue; }
      const u = responsesUsage(j);
      if (u) out.push({ type: 'usage', usage: u });
      if (j.type === 'response.output_text.delta' && typeof j.delta === 'string') {
        out.push({ type: 'text', text: j.delta });
      } else if (j.type === 'response.reasoning_summary_text.delta' && typeof j.delta === 'string') {
        // Reasoning summaries surface as thinking deltas; unsigned, so they never replay upstream.
        out.push({ type: 'thinking_delta', text: j.delta });
      } else if (j.type === 'response.output_item.added' && j.item?.type === 'function_call') {
        // Opening fragment carries id + name (and sometimes complete args inline).
        out.push({
          type: 'tool_call_delta',
          index: j.output_index ?? 0,
          id: j.item.call_id || j.item.id,
          name: j.item.name,
          argsDelta: typeof j.item.arguments === 'string' && j.item.arguments ? j.item.arguments : undefined,
        });
      } else if (j.type === 'response.function_call_arguments.delta' && typeof j.delta === 'string') {
        out.push({ type: 'tool_call_delta', index: j.output_index ?? 0, argsDelta: j.delta });
      } else if (j.type === 'response.output_item.done' && j.item?.type === 'web_search_call') {
        const a = j.item.action || {};
        const query = a.query || (Array.isArray(a.queries) ? a.queries.join(' | ') : '') || '';
        const results = (Array.isArray(a.sources) ? a.sources : [])
          .filter((s: any) => s?.url).map((s: any) => ({ url: s.url, ...(s.title ? { title: s.title } : {}) }));
        if (query || results.length) out.push({ type: 'web_search', id: j.item.id || `ws_${j.output_index ?? 0}`, query, results });
      } else if (j.type === 'response.output_item.done' && j.item?.type === 'message') {
        // url_citation annotations: the pages the answer cites (sources can be absent).
        const seen = new Set<string>();
        const results: Array<{ url: string; title?: string }> = [];
        for (const c of j.item.content || []) {
          for (const an of c?.annotations || []) {
            if (an?.type !== 'url_citation' || !an.url || seen.has(an.url)) continue;
            seen.add(an.url);
            results.push({ url: an.url, ...(an.title ? { title: an.title } : {}) });
          }
        }
        if (results.length) out.push({ type: 'web_search', id: `cite_${j.item.id || j.output_index || 0}`, query: '', results });
      } else if (j.type === 'response.output_item.done' && j.item?.type === 'reasoning') {
        // Completed reasoning items carry summary/content parts (+ encrypted_content
        // with include). Surface the text as thinking; the blob is never signed for
        // other families, so it is intentionally not attached to the event.
        const text = reasoningText(j.item.summary) || reasoningText(j.item.content);
        if (text) out.push({ type: 'thinking_delta', text });
      } else if (j.type === 'response.completed' || j.type === 'response.incomplete') {
        // response.incomplete (e.g. max_output_tokens) still ends the stream.
        out.push({ type: 'done', finishReason: j.type === 'response.incomplete' ? j.response?.incomplete_details?.reason || 'incomplete' : 'stop' });
      } else if (j.type === 'response.failed' || j.type === 'error') {
        out.push({ type: 'error', message: j.response?.error?.message || j.message || 'codex error' });
      }
    }
    return out;
  },
};

// Codex CLI agent adapter — the codex binary speaks the ChatGPT Responses API to the proxy.
// Turn a Responses `input` array into COMMON messages, preserving function_call /
// function_call_output items so tool sessions replayed by the agent are not dropped.
function responsesInputToMessages(input: any): CommonMessage[] {
  const items = Array.isArray(input) ? input : input ? [input] : [];
  const out: CommonMessage[] = [];
  const callIdToName = new Map<string, string>();

  // First pass: collect call_id -> tool name mapping so function_call_output
  // items can carry the original tool name downstream for backends (Gemini etc.)
  for (const it of items) {
    if (it && (it.type === 'function_call' || it.type === 'custom_tool_call')) {
      const callId = it.call_id || it.id || '';
      const name = (it.namespace ? `${it.namespace}__` : '') + (it.name || '');
      if (callId && name) callIdToName.set(callId, name);
    }
  }

  for (const it of items) {
    if (typeof it === 'string') { out.push({ role: 'user', content: it }); continue; }
    if (!it) continue;
    if (it.type === 'function_call') {
      const callId = it.call_id || it.id || '';
      const name = (it.namespace ? `${it.namespace}__` : '') + (it.name || '');
      out.push({
        role: 'assistant',
        content: '',
        toolCalls: [{
          id: callId,
          // Replayed namespaced calls carry {name, namespace} — re-flatten so history
          // matches the flattened tool defs the backend saw.
          name,
          arguments: typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments ?? {}),
        }],
      });
      continue;
    }
    if (it.type === 'function_call_output') {
      const callId = it.call_id || it.id || '';
      const toolName = it.name || callIdToName.get(callId) || '';
      // Content-item outputs (view_image returns [{type:'input_image', image_url}])
      // keep their images as parts instead of a JSON dump of base64.
      const items = Array.isArray(it.output) ? chatContentParts(it.output) : undefined;
      out.push({
        role: 'tool',
        toolName: toolName || undefined,
        content: items ? items.text : typeof it.output === 'string' ? it.output : JSON.stringify(it.output ?? ''),
        ...(items?.parts ? { parts: items.parts } : {}),
        toolCallId: callId,
      });
      continue;
    }
    // Freeform tool calls replay as {input} — re-wrap to the {input: string}
    // JSON shape the function-wire backend saw, so history stays consistent.
    if (it.type === 'custom_tool_call') {
      out.push({
        role: 'assistant',
        content: '',
        toolCalls: [{
          id: it.call_id || it.id || '',
          name: it.name || '',
          arguments: JSON.stringify({ input: typeof it.input === 'string' ? it.input : (it.input ?? '') }),
        }],
      });
      continue;
    }
    if (it.type === 'custom_tool_call_output') {
      out.push({
        role: 'tool',
        content: typeof it.output === 'string' ? it.output : JSON.stringify(it.output ?? ''),
        toolCallId: it.call_id || it.id || '',
      });
      continue;
    }
    if (it.type === 'reasoning') {
      // Reasoning items replayed by the agent (the proxy asked for
      // reasoning.encrypted_content). The blob rides CommonPart.thinking.signature
      // and only re-emerges on a same-family backend build.
      const summary = reasoningText(it.summary) || reasoningText(it.content);
      const enc = typeof it.encrypted_content === 'string' && it.encrypted_content ? it.encrypted_content : undefined;
      if (summary || enc) {
        out.push({
          role: 'assistant',
          content: '',
          parts: [{ type: 'thinking', text: summary, ...(enc ? { signature: enc } : {}), ...(summary ? {} : { opaque: true }) }],
        });
      }
      continue;
    }
    // Codex uses the `developer` role for instructions; COMMON has no such role, so fold
    // it into `system` (real Anthropic/chat backends reject an unknown "developer" role).
    const role = it.role === 'developer' ? 'system' : (it.role || 'user');
    const { parts, text } = chatContentParts(it.content ?? it.text);
    if (text || parts?.length) out.push({ role, content: text, ...(parts ? { parts } : {}) });
  }
  return out;
}

// Responses tool defs (flat `{type:'function', name, ...}`, nested `{function:{...}}`, or codex
// namespace groups `{type:'namespace', name, tools:[{type:'function',...}]}`) -> COMMON.
// Codex ships multi-agent tools as a namespace group (e.g. multi_agent_v1 containing spawn_agent)
// and expects calls back as {name:'spawn_agent', namespace:'multi_agent_v1'} — so we flatten
// members to `${ns}__${name}` for backends (Anthropic tool names forbid '.') and record the
// namespaces so the response side can split the flat name back apart.
function parseTools(tools: any): { defs?: CommonToolDef[]; namespaces?: string[] } {
  if (!Array.isArray(tools) || !tools.length) return {};
  const defs: CommonToolDef[] = [];
  const namespaces: string[] = [];
  for (const t of tools) {
    if (!t) continue;
    if (t.type === 'namespace' && t.name && Array.isArray(t.tools)) {
      namespaces.push(t.name);
      for (const nt of t.tools) {
        if (!nt?.name) continue;
        defs.push({ name: `${t.name}__${nt.name}`, description: nt.description, parameters: nt.parameters, strict: nt.strict });
      }
      continue;
    }
    if (t.type === 'custom' && t.name) {
      // Freeform tools (apply_patch) take a raw text input, not JSON args.
      // Function-wire backends need a schema — give them {input: string} so the
      // model fills it, then unwrap it back to custom_tool_call.input below.
      defs.push({
        name: t.name,
        description: t.description,
        parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false },
        native: { kind: 'codex_custom', raw: t },
      });
      continue;
    }
    const fn = t.function || t;
    if (!fn.name) {
      // Built-in tools (web_search, image_generation, ...) have no function shape — keep
      // the raw def as a native builtin so same-family backends can replay it and mapped
      // kinds (web_search) survive cross-wire.
      if (t.type && t.type !== 'function') {
        defs.push({
          name: t.name || t.type,
          native: { kind: t.type === 'web_search' ? 'web_search' : 'codex_builtin', raw: t },
        });
      }
      continue;
    }
    defs.push({ name: fn.name, description: fn.description, parameters: fn.parameters, strict: t.strict ?? fn.strict });
  }
  return { defs: defs.length ? defs : undefined, namespaces: namespaces.length ? namespaces : undefined };
}

/** JSON args of a custom-declared tool -> the raw freeform input string. */
function customCallInput(args: string): string {
  try {
    const p = JSON.parse(args);
    if (typeof p?.input === 'string') return p.input;
    if (typeof p?.patch === 'string') return p.patch;
  } catch { /* not JSON — treat the raw string as the input */ }
  return args;
}

/** Names of tools the request declared as codex custom/freeform. */
function customToolNames(tools?: CommonToolDef[]): Set<string> {
  return new Set((tools || []).filter((t) => t.native?.kind === 'codex_custom').map((t) => t.name));
}

// Reverse of the parseTools flattening: `multi_agent_v1__spawn_agent` -> {namespace, name}.
// Only splits under a namespace the request actually declared — MCP tool names legitimately
// contain '__' and must pass through untouched.
function splitNamespaced(flat: string, namespaces?: string[]): { name: string; namespace?: string } {
  for (const ns of namespaces || []) {
    if (flat.startsWith(ns + '__')) return { namespace: ns, name: flat.slice(ns.length + 2) };
  }
  return { name: flat };
}

export const codexAgent: AgentAdapter = {
  parseRequest(_path, body): CommonRequest {
    const all = responsesInputToMessages(body.input);
    const messages = all.filter((m) => m.role !== 'system');
    const sysFromInput = all.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const { defs: tools, namespaces } = parseTools(body.tools);
    // Combine top-level instructions with any developer/system input (don't drop either).
    return {
      model: body.model || 'codex',
      system: [body.instructions, sysFromInput].filter(Boolean).join('\n') || undefined,
      messages,
      tools,
      toolNamespaces: namespaces,
      toolChoice: normalizeToolChoice(body.tool_choice),
      parallelToolCalls: body.parallel_tool_calls,
      stream: body.stream !== false,
      maxTokens: body.max_output_tokens,
      temperature: body.temperature,
      reasoningEffort: body.reasoning?.effort,
    };
  },

  streamHeaders: sseHeaders,

  formatStreamChunk(ev: CommonEvent, ctx: StreamCtx): string {
    if (ctx.nextIndex == null) ctx.nextIndex = 0;
    if (!ctx.items) ctx.items = [];
    let out = '';
    // response.created exactly once, even when the first event is done/error.
    if (ctx.first) {
      ctx.first = false;
      out += resp('response.created', { type: 'response.created', response: { id: ctx.id, object: 'response', status: 'in_progress', model: ctx.model, output: [] } });
    }
    const openText = (): string => {
      if (ctx.textOpen) return '';
      ctx.textOpen = true;
      ctx.textIndex = ctx.nextIndex!++;
      // Text can be split by tool calls / web searches: each item needs its own id.
      ctx.itemId = ctx.textIndex === 0 ? 'msg_' + ctx.id : `msg_${ctx.id}_${ctx.textIndex}`;
      ctx.acc = '';
      return resp('response.output_item.added', { type: 'response.output_item.added', output_index: ctx.textIndex, item: { id: ctx.itemId, type: 'message', role: 'assistant', content: [] } })
        + resp('response.content_part.added', { type: 'response.content_part.added', item_id: ctx.itemId, output_index: ctx.textIndex, content_index: 0, part: { type: 'output_text', text: '' } });
    };
    const closeText = (): string => {
      if (!ctx.textOpen) return '';
      ctx.textOpen = false;
      const text = ctx.acc || '';
      const item = { id: ctx.itemId, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
      ctx.items!.push(item);
      return resp('response.output_text.done', { type: 'response.output_text.done', item_id: ctx.itemId, output_index: ctx.textIndex, content_index: 0, text })
        + resp('response.content_part.done', { type: 'response.content_part.done', item_id: ctx.itemId, output_index: ctx.textIndex, content_index: 0, part: { type: 'output_text', text } })
        + resp('response.output_item.done', { type: 'response.output_item.done', output_index: ctx.textIndex, item });
    };

    if (ev.type === 'text') {
      out += openText();
      ctx.acc = (ctx.acc || '') + ev.text;
      return out + resp('response.output_text.delta', { type: 'response.output_text.delta', item_id: ctx.itemId, output_index: ctx.textIndex, content_index: 0, delta: ev.text });
    }

    if (ev.type === 'web_search') {
      // A backend's server-side search (e.g. Anthropic web_search) as the
      // Responses item Codex renders ("Searched …"). Citation-only events add nothing.
      if (!ev.query) return out;
      out += closeText();
      const idx = ctx.nextIndex!++;
      const item = {
        id: `ws_${String(ev.id).replace(/[^A-Za-z0-9_]/g, '').slice(-40) || idx}`,
        type: 'web_search_call',
        status: 'completed',
        action: { type: 'search', query: ev.query, ...(ev.results.length ? { sources: ev.results.map((r) => ({ type: 'url', url: r.url })) } : {}) },
      };
      ctx.items!.push(item);
      return out
        + resp('response.output_item.added', { type: 'response.output_item.added', output_index: idx, item: { ...item, status: 'in_progress' } })
        + resp('response.output_item.done', { type: 'response.output_item.done', output_index: idx, item });
    }
    if (ev.type === 'tool_call') {
      out += closeText(); // finish any open text item before starting a function call
      const idx = ctx.nextIndex!++;
      // Custom/freeform tools (apply_patch) went upstream as {input: string}
      // function defs — unwrap back to a custom_tool_call with raw text input.
      if (ctx.customTools?.has(ev.name)) {
        const itemId = 'ctc_' + (ev.id || idx);
        const callId = ev.id || itemId;
        const input = customCallInput(ev.arguments || '');
        const citem = { id: itemId, type: 'custom_tool_call', call_id: callId, name: ev.name, input };
        ctx.items!.push(citem);
        return out
          + resp('response.output_item.added', { type: 'response.output_item.added', output_index: idx, item: { id: itemId, type: 'custom_tool_call', call_id: callId, name: ev.name, input: '' } })
          + resp('response.custom_tool_call_input.delta', { type: 'response.custom_tool_call_input.delta', item_id: itemId, output_index: idx, delta: input })
          + resp('response.custom_tool_call_input.done', { type: 'response.custom_tool_call_input.done', item_id: itemId, output_index: idx, input })
          + resp('response.output_item.done', { type: 'response.output_item.done', output_index: idx, item: citem });
      }
      const itemId = 'fc_' + (ev.id || idx);
      const callId = ev.id || itemId;
      const args = ev.arguments || '{}';
      // Namespace-flattened names go back as {name, namespace} — codex routes on the pair.
      const { name, namespace } = splitNamespaced(ev.name, ctx.toolNamespaces);
      const nsField = namespace ? { namespace } : {};
      const item = { id: itemId, type: 'function_call', call_id: callId, name, ...nsField, arguments: args };
      ctx.items!.push(item);
      return out
        + resp('response.output_item.added', { type: 'response.output_item.added', output_index: idx, item: { id: itemId, type: 'function_call', call_id: callId, name, ...nsField, arguments: '' } })
        + resp('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: itemId, output_index: idx, delta: args })
        + resp('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: itemId, output_index: idx, arguments: args })
        + resp('response.output_item.done', { type: 'response.output_item.done', output_index: idx, item });
    }

    // thinking_delta/image events have no agent-side carrier here — drop them.
    // (Codex reasoning summaries require the reasoning item wrapper the agent did not ask for.)
    if (ev.type === 'thinking_delta' || ev.type === 'image' || ev.type === 'tool_call_delta') return out;

    // done or error: surface any error text, ensure at least one well-formed item, then complete.
    if (ev.type === 'error') {
      // Responses mid-stream failure: Codex retries the turn on response.failed.
      out += closeText();
      const code = isContextOverflowMessage(ev.message) ? 'context_length_exceeded'
        : /rate.?limit|429/i.test(ev.message) ? 'rate_limit_exceeded' : 'server_error';
      return out + resp('response.failed', { type: 'response.failed', response: { id: ctx.id, object: 'response', status: 'failed', model: ctx.model, output: ctx.items, error: { code, message: `[asx-gateway] ${ev.message}` } } });
    }
    if (!ctx.textOpen && !ctx.items!.length) out += openText();
    out += closeText();
    const terminal = responsesTerminal(ev.type === 'done' ? ev.finishReason : undefined);
    const type = terminal.status === 'incomplete' ? 'response.incomplete' : 'response.completed';
    return out + resp(type, { type, response: { id: ctx.id, object: 'response', ...terminal, model: ctx.model, output: ctx.items } });
  },

  formatResponse(resp: CommonResponse, req: CommonRequest) {
    const output: any[] = [];
    if (resp.text) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: resp.text }] });
    const custom = customToolNames(req.tools);
    for (const tc of resp.toolCalls || []) {
      if (custom.has(tc.name)) {
        output.push({ id: 'ctc_' + tc.id, type: 'custom_tool_call', call_id: tc.id, name: tc.name, input: customCallInput(tc.arguments || '') });
        continue;
      }
      const { name, namespace } = splitNamespaced(tc.name, req.toolNamespaces);
      output.push({ id: 'fc_' + tc.id, type: 'function_call', call_id: tc.id, name, ...(namespace ? { namespace } : {}), arguments: tc.arguments || '{}' });
    }
    if (!output.length) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] });
    return { id: 'resp_asx', object: 'response', ...responsesTerminal(resp.finishReason), output };
  },

  // Codex 0.142.x deserializes GET /models into { models: ModelInfo[] } where ModelInfo has many
  // required fields (slug/display_name/truncation_policy/...). Anything less makes codex fall back
  // to degraded metadata and leaves the `/model` picker empty.
  formatModels(choices) {
    return { models: choices.map((c, i) => codexModelInfo(c.id, i, { effort: c.effort, efforts: c.efforts, contextWindow: c.contextWindow })) };
  },
};

// Include xhigh/max/ultra so GPT-5.6 catalog entries (Sol/Terra/Luna) advertise the
// same effort ladder Codex's own models_cache.json uses.
const REASONING_LEVELS = [
  { effort: 'low', description: 'Fast responses with lighter reasoning' },
  { effort: 'medium', description: 'Balances speed and reasoning depth' },
  { effort: 'high', description: 'Greater reasoning depth for complex problems' },
  { effort: 'xhigh', description: 'Extra-high reasoning for hard multi-step work' },
  { effort: 'max', description: 'Maximum reasoning budget' },
  { effort: 'ultra', description: 'Ultra reasoning (Sol/Terra)' },
];

// Codex picker level → the Devin wire variant it normalizes to. `ultra` rides
// `max` upstream, so a model that accepts `max` offers Ultra too.
function codexLevelsForEfforts(efforts?: readonly string[]) {
  if (!efforts?.length) return REASONING_LEVELS;
  const allowed = new Set(efforts.map((e) => normalizeDevinEffort(e) || e));
  const seen = new Set<string>();
  return REASONING_LEVELS.filter((l) => {
    const norm = normalizeDevinEffort(l.effort) || l.effort;
    if (!allowed.has(norm) || seen.has(norm)) return false;
    seen.add(norm);
    return true;
  });
}

export function codexModelInfo(slug: string, priority = 0, opts: { effort?: string; efforts?: readonly string[]; provider?: string; hidden?: boolean; visibility?: 'list' | 'hide'; contextWindow?: number } = {}) {
  const contextWindow = opts.contextWindow ?? contextWindowForModelId(slug) ?? 200000;
  const levels = codexLevelsForEfforts(opts.efforts);
  const defaultLevel = opts.effort && levels.some((l) => (normalizeDevinEffort(l.effort) || l.effort) === (normalizeDevinEffort(opts.effort) || opts.effort))
    ? opts.effort
    : levels[0]?.effort || 'medium';
  return {
    slug,
    display_name: slug,
    description: null,
    default_reasoning_level: defaultLevel,
    supported_reasoning_levels: levels,
    shell_type: 'shell_command',
    visibility: opts.visibility || 'list',
    supported_in_api: true,
    priority,
    availability_nux: null,
    upgrade: null,
    base_instructions: '',
    supports_reasoning_summaries: true,
    default_reasoning_summary: 'none',
    support_verbosity: false,
    default_verbosity: null,
    apply_patch_tool_type: 'freeform',
    web_search_tool_type: 'text_and_image',
    truncation_policy: { mode: 'tokens', limit: 10000 },
    supports_parallel_tool_calls: true,
    supports_image_detail_original: true,
    context_window: contextWindow,
    max_context_window: contextWindow,
    auto_compact_token_limit: null,
    experimental_supported_tools: [],
    input_modalities: ['text', 'image'],
    supports_search_tool: false,
    service_tiers: [],
    additional_speed_tiers: [],
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.hidden !== undefined ? { hidden: opts.hidden } : {}),
  };
}
