// COMMON may carry a native backend reason. Translate it at the agent boundary
// so limits and refusals never become a successful end-of-turn on another wire.
function finishKind(reason?: string): 'stop' | 'length' | 'filter' {
  switch (reason?.toLowerCase()) {
    case 'length': case 'max_tokens': case 'max_output_tokens': case 'max_messages': case 'model_context_window_exceeded':
      return 'length';
    case 'refusal': case 'content_filter': case 'safety': case 'recitation':
    case 'blocklist': case 'prohibited_content': case 'spii': case 'image_safety':
    case 'image_prohibited_content': case 'malformed_response':
      return 'filter';
    default: return 'stop';
  }
}

export function claudeStopReason(reason: string | undefined, hasTools: boolean): string {
  if (reason === 'model_context_window_exceeded' || reason === 'pause_turn' || reason === 'stop_sequence') return reason;
  const kind = finishKind(reason);
  if (kind === 'length') return 'max_tokens';
  if (kind === 'filter') return 'refusal';
  return hasTools ? 'tool_use' : 'end_turn';
}

export function chatFinishReason(reason: string | undefined, hasTools: boolean): string {
  const kind = finishKind(reason);
  if (kind === 'length') return 'length';
  if (kind === 'filter') return 'content_filter';
  return hasTools ? 'tool_calls' : 'stop';
}

export function geminiFinishReason(reason?: string): string {
  const kind = finishKind(reason);
  if (kind === 'length') return 'MAX_TOKENS';
  // Native Gemini reasons (OTHER, LANGUAGE, NO_IMAGE, ...) remain valid on
  // that wire, even when another wire has no equivalent.
  if (reason && /^[A-Z][A-Z_]+$/.test(reason)) return reason;
  if (kind === 'filter') return 'SAFETY';
  return 'STOP';
}

export function responsesTerminal(reason?: string): {
  status: 'completed' | 'incomplete'; incomplete_details?: { reason: string };
} {
  // Preserve Responses-only incomplete reasons when the source supplied one.
  if (reason === 'max_messages' || reason === 'steered') return { status: 'incomplete', incomplete_details: { reason } };
  const kind = finishKind(reason);
  if (kind === 'length') return { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
  if (kind === 'filter') return { status: 'incomplete', incomplete_details: { reason: 'content_filter' } };
  if (reason === 'incomplete') return { status: 'incomplete' };
  return { status: 'completed' };
}
