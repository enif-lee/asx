// Wire-family detection for the same-schema passthrough decision.
//
// A "wire family" is the request/response schema an endpoint speaks, not the
// provider's name: claude -> Anthropic Messages, codex -> Responses,
// agy/gemini -> generateContent, grok/zai/pi -> Chat Completions. Cursor and
// devin are binary RPC wires that can never passthrough.
//
//   same family  -> passthrough (rewrite auth + model, preserve body/stream)
//   cross family -> COMMON transcode (agent.parseRequest -> backend.buildRequest)

export type WireFamily = 'messages' | 'responses' | 'generateContent' | 'chat-completions' | 'binary';

/** Provider id (agent harness id or credential provider) -> wire family. */
export function wireFamilyForProvider(provider: string): WireFamily {
  const p = (provider || '').toLowerCase();
  if (p.includes('claude')) return 'messages';
  if (p === 'codex' || p === 'openai') return 'responses';
  if (p === 'agy' || p === 'gemini') return 'generateContent';
  if (p === 'grok' || p === 'xai' || p === 'pi' || p === 'zai' || p === 'glm') return 'chat-completions';
  return 'binary';
}

/**
 * The request path decides the wire schema the agent actually sent — not the
 * agent's name (a codex-UA client POSTing /chat/completions sent a chat body).
 * Returns undefined for paths outside the known inference surfaces.
 */
export function wireFamilyForPath(urlPath: string): WireFamily | undefined {
  if (urlPath.includes('/messages')) return 'messages';
  if (urlPath.includes('/responses')) return 'responses';
  // `:generateContent` / `:streamGenerateContent` — the action suffix carries the schema.
  if (/generatecontent/i.test(urlPath)) return 'generateContent';
  if (urlPath.includes('/chat/completions') || urlPath.includes('/completions')) return 'chat-completions';
  return undefined;
}

/**
 * True when the agent's request wire and the backend's upstream wire share a
 * schema, so the gateway can rewrite auth+model and pipe bytes instead of
 * transcoding through COMMON. Binary wires (Cursor Connect-RPC, Devin) never
 * passthrough — they need the transcoder or a dedicated surface.
 */
export function sameWireFamily(source: WireFamily | undefined, target: WireFamily): boolean {
  return source != null && source !== 'binary' && source === target;
}

/**
 * True when the backend can natively serve the given wire family — either its
 * primary wire or a secondary upstream surface. Grok's cli-chat-proxy exposes
 * /v1/responses (used by the CLI's server-side web_search tool) in addition to
 * /v1/chat/completions; transcoding those through COMMON drops the server-side
 * tool and turns a ~1s search into a full LLM generation.
 */
export function providerServesFamily(provider: string, family: WireFamily | undefined): boolean {
  if (!family) return false;
  const p = (provider || '').toLowerCase();
  if ((p === 'grok' || p === 'xai') && family === 'responses') return true;
  return sameWireFamily(family, wireFamilyForProvider(p));
}

// xAI's /v1/responses accepts only its own tool and item vocabulary. A Codex
// request carrying freeform `custom` tools, custom_tool_call history,
// OpenAI-encrypted reasoning or compaction items 422s there — those go through
// COMMON instead (which maps custom tools to functions and back).
const XAI_RESPONSES_TOOLS = new Set(['function', 'web_search', 'x_search', 'image_generation', 'collections_search', 'file_search', 'code_execution', 'code_interpreter', 'mcp', 'shell', 'tool_search']);
const XAI_RESPONSES_ITEMS = new Set(['message', 'function_call', 'function_call_output', 'web_search_call', 'x_search_call']);

/** True when a secondary-surface passthrough can forward this body untouched. */
export function secondarySurfaceAccepts(provider: string, family: WireFamily | undefined, body: any): boolean {
  const p = provider.toLowerCase();
  if ((p === 'grok' || p === 'xai') && family === 'responses') {
    const tools = Array.isArray(body?.tools) ? body.tools : [];
    if (!tools.every((t: any) => XAI_RESPONSES_TOOLS.has(t?.type || 'function'))) return false;
    const input = Array.isArray(body?.input) ? body.input : [];
    return input.every((it: any) => !it?.type || XAI_RESPONSES_ITEMS.has(it.type));
  }
  return true;
}
