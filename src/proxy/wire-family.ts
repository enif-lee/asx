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
