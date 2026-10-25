import type { CommonToolChoice } from './tool-choice.js';

// ASX Proxy — hub-and-spoke transcoder types.
//
//   agent wire ──parse──▶ COMMON ──build──▶ backend wire
//   agent wire ◀─format── COMMON ◀─parse─── backend wire
//
// Every adapter only knows its own wire <-> COMMON. N adapters, not N*N converters.

// A single tool the model may call. `arguments` is the raw JSON string of args
// (kept as a string so it round-trips losslessly across wire formats).
export interface CommonToolCall {
  id: string;            // provider correlation id (Anthropic tool_use id / Responses call_id / chat tool_call id)
  name: string;
  arguments: string;
  // Gemini thoughtSignature attached to a functionCall part — gemini-3 models
  // require it echoed back verbatim on the next turn. Only valid same-family.
  signature?: string;
}

// Carriers shared by messages and streamed responses. `image` data is raw base64
// (never a data: URL). `thinking.signature` is provider-signed and only valid when
// re-injected into the same provider family — cross-wire paths must drop it.
// `opaque` marks a signature-only block (e.g. Anthropic redacted_thinking) that is
// reinjection-only: always dropped on cross-wire paths.
// One server-side web search a backend ran (xAI / ChatGPT Responses
// web_search_call, url_citation annotations). Agents that have a native
// shape for it (Anthropic server_tool_use + web_search_tool_result) render it;
// others drop it — the model's text already carries the findings.
export interface WebSearchResult { url: string; title?: string }

export type CommonPart =
  | { type: 'web_search'; id: string; query: string; results: WebSearchResult[] }
  | { type: 'text'; text: string }
  | { type: 'image'; mime: string; data: string }
  | { type: 'thinking'; text: string; signature?: string; opaque?: boolean };

export interface CommonMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  // Normalized block list. When present, adapters read parts instead of content;
  // content stays populated as the text-only fallback for adapters that predate parts.
  parts?: CommonPart[];
  // assistant turns may carry the tool calls the model requested this turn.
  toolCalls?: CommonToolCall[];
  // tool turns carry the result of a prior call; toolCallId links back to it.
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;     // tool turns: the tool execution failed (Anthropic tool_result.is_error)
}

/**
 * A provider's "context window exceeded" error in any wording. Harnesses only
 * compact on their own phrasing (Claude Code: 400 "prompt is too long", Codex:
 * code context_length_exceeded), so agents re-phrase these.
 */
export function isContextOverflowMessage(message: string | undefined): boolean {
  const m = message || '';
  // Quota / rate wording ("monthly token limit", "tokens per minute") is not an overflow.
  if (/per (minute|hour|day)|monthly|quota|rate.?limit/i.test(m)) return false;
  return /prompt is too long|context[_ .-]?(length|window)[_ .-]?exceeded|exceeds? (the )?(model'?s? )?(maximum )?context|maximum context length|input token count .* exceeds|maximum prompt length is|prompt exceeds max length|input (is )?too (long|large)|request too large for model/i.test(m);
}

// A tool the agent exposes to the model, normalized to name + JSON-schema params.
export interface CommonToolDef {
  name: string;
  description?: string;
  parameters?: any;      // JSON schema object
  strict?: boolean;      // strict structured-args enforcement (OpenAI/Chat)
  builtinType?: string;  // provider built-in tool type passthrough (e.g. Anthropic 'bash_20250124')
  // Provider-native builtin the function shape cannot express (Anthropic web_search_*,
  // Codex namespace group, ...). kind is a stable label ('web_search', 'anthropic_builtin',
  // 'codex_namespace'); raw is the tool def in the sender's own schema. Backends emit the
  // kinds they know and drop the rest — a builtin never becomes a fake function tool.
  native?: { kind: string; raw: unknown };
}

export interface CommonRequest {
  model: string;          // model the agent asked for (backend usually maps to its own)
  system?: string;        // system prompt / instructions
  messages: CommonMessage[];
  tools?: CommonToolDef[]; // normalized tool definitions (translated across wires)
  // Codex namespace tool groups (e.g. 'multi_agent_v1') flattened into `${ns}__${name}` defs;
  // the response side needs this list to split flat names back into namespaced calls.
  toolNamespaces?: string[];
  toolChoice?: CommonToolChoice; // normalized by every agent (proxy/tool-choice.ts); backends render their wire
  parallelToolCalls?: boolean; // allow the model to emit multiple tool calls per turn
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: string;
  // on/off/auto thinking switch (Claude thinking.type, Z.AI thinking.type, Cursor
  // bracket thinking=…). reasoningEffort stays the level (low/high/…).
  thinking?: 'enabled' | 'disabled' | 'auto';
  // Wire family of the agent that sent this request ('messages' | 'responses' |
  // 'generateContent' | 'chat-completions'). Set by the proxy/gateway server so
  // backends can apply family-specific rules (e.g. Claude keeps thinking only for
  // Claude-family agents that can store signed thinking blocks).
  sourceFamily?: string;
  /** Anthropic auto-mode body field. Opaque; only the Claude backend echoes it. */
  anthropicSafeguards?: unknown;
  /** Agent `anthropic-beta` values, split and trimmed. Claude backend merges them. */
  anthropicBeta?: string[];
}

// Events flow backend -> COMMON -> agent.
//   - Backends emit `text`, `tool_call_delta` (fragments), `done`, `error`.
//   - Backends also emit `usage` whenever the upstream wire reports token
//     counts (never forwarded to the agent wire — the gateway consumes them
//     for per-request stats). A stream may carry several (Anthropic sends
//     message_start + message_delta); merge by taking the max per field.
//   - The proxy server accumulates `tool_call_delta` by index into a complete
//     `tool_call` event, which is what agent adapters consume.
export interface CommonUsage {
  /** Total input tokens (cache-read portion included). */
  input: number;
  /** Total output tokens (reasoning included). */
  output: number;
  /** Input tokens served from cache (subset of input). */
  cached?: number;
  /** Output tokens spent on reasoning (subset of output). */
  reasoning?: number;
}

export type CommonEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking_delta'; text?: string; signature?: string }
  | { type: 'image'; mime: string; data: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argsDelta?: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string; signature?: string }
  | { type: 'usage'; usage: CommonUsage }
  | { type: 'web_search'; id: string; query: string; results: WebSearchResult[] }
  // Anthropic auto-mode classifier verdicts (message_delta.delta.safeguard_results).
  | { type: 'safeguard_results'; results: unknown }
  // Native backend reason, translated by each agent (limits/refusals are not normal stops).
  | { type: 'done'; finishReason?: string }
  | { type: 'error'; message: string };

export interface CommonResponse {
  text: string;
  parts?: CommonPart[];
  toolCalls?: CommonToolCall[];
  finishReason?: string;
  usage?: CommonUsage;
  /** Anthropic auto-mode classifier verdicts, keyed by tool-use id. */
  safeguardResults?: unknown;
}

// Provider acting as the AGENT (the binary talking TO the proxy).
export interface AgentAdapter {
  // Parse an incoming inference request into COMMON.
  parseRequest(path: string, body: any): CommonRequest;
  // HTTP headers for a streaming response.
  streamHeaders(): Record<string, string>;
  // Turn one COMMON event into wire SSE text (may be '' for ignored events).
  // `ctx` persists across the response (id/created/model, first-chunk flag).
  formatStreamChunk(ev: CommonEvent, ctx: StreamCtx): string;
  // Non-stream: full wire response body.
  formatResponse(resp: CommonResponse, req: CommonRequest): any;
  // GET /models body in this agent's wire format (drives its `/model` picker). Each choice is
  // a backend model the proxy exposes; the agent frames it however its CLI expects.
  // contextWindow is catalog-provided when known (per-model token window).
  formatModels(choices: Array<{ id: string; model: string; effort?: string; efforts?: readonly string[]; contextWindow?: number }>): any;
}

// Provider acting as the BACKEND (the real upstream the proxy calls).
export interface BackendAdapter {
  // Build the upstream HTTP call from COMMON + the profile credential (raw stored secret).
  // Binary-wire backends (Cursor Connect-RPC) return the framed bytes as body.
  buildRequest(req: CommonRequest, cred: string): {
    url: string;
    headers: Record<string, string>;
    body: string | Uint8Array;
  };
  // Parse one upstream SSE event block into COMMON events.
  parseStreamChunk(eventBlock: string): CommonEvent[];
  // Optional per-stream stateful SSE parser (blocks whose meaning depends on an
  // earlier block, e.g. Anthropic server_tool_use input deltas). When present
  // the server uses a fresh one per upstream stream instead of parseStreamChunk.
  createEventParser?(): (eventBlock: string) => CommonEvent[];
  // Binary-wire backends implement this instead: per-stream stateful parsing of
  // raw response chunks. When present the server feeds raw bytes here and never
  // calls parseStreamChunk.
  createBinaryParser?(): {
    push(chunk: Uint8Array): CommonEvent[];
    flush(): CommonEvent[];
  };
  // Provider-specific retry decision from a non-stream response (e.g. z.ai returns a 200 whose
  // body carries {"error":{"code":"1305"}} on overload). The server already retries generic
  // transport failures (network errors, 429/5xx); this only adds per-provider body cases.
  isRetryable?(status: number, body: string): boolean;
  // Custom transport for wires fetch cannot speak (Cursor agent RPC is HTTP/2-only).
  // When present the server calls it instead of fetch; the returned Response must
  // expose status/headers/body like a fetch Response (ReadableStream body). Throw
  // on transport failure so the server's retry loop applies.
  executeRequest?(req: { url: string; headers: Record<string, string>; body: string | Uint8Array }): Promise<Response>;
  // The downstream client aborted before the response finished. Long-lived
  // transports (Cursor bidi runs waiting on tool results) should release their
  // upstream resources — no follow-up request will ever deliver those results.
  abortRequest?(req: { url: string; headers: Record<string, string>; body: string | Uint8Array }): void;
}

export interface StreamCtx {
  id: string;
  created: number;
  model: string;
  first: boolean;
  acc?: string;      // accumulated text (for adapters that need the full text at 'done')
  itemId?: string;   // stable output item id (Responses wire)
  textOpen?: boolean;    // agent has opened its text block/item
  textIndex?: number;    // output/content index reserved for streamed text
  nextIndex?: number;    // next free output index (text item + one per tool call)
  items?: any[];         // wire output items assembled so far (for final framing)
  thinkingOpen?: boolean;    // a thinking/reasoning block is currently open
  thinkingIndex?: number;    // output index reserved for the open thinking block
  thinkingAcc?: string;      // accumulated thinking text (for final framing)
  toolNamespaces?: string[]; // from CommonRequest — split `${ns}__${name}` back into namespaced calls
  customTools?: Set<string>; // tool names declared as codex custom/freeform — emit custom_tool_call
  webSearches?: number;      // web_search result blocks already emitted (Anthropic agent)
  safeguardResults?: unknown; // Anthropic auto-mode verdicts to put on the final message_delta
  usageAcc?: CommonUsage;    // merged token usage from backend `usage` events (agents put it on the final frame)
}

export interface ProxyStartOptions {
  sourceProvider: string;   // agent (binary)
  targetProvider: string;   // backend (profile)
  targetCredential: { raw?: string; apiKey?: string };
  tmpDir?: string;
  port?: number;
  /** Test seam: disable the startup remote-model prefetch. */
  refreshModels?: false;
}

export interface ProxyHandle {
  url: string;
  port: number;
  stop: () => void;
}

// kept for back-compat with cli.ts cred shape
