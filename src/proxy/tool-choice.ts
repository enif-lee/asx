// COMMON tool_choice: every agent wire parses into one shape, every backend
// renders its own. Passing the sender's raw object through broke cross-wire
// sessions (OpenAI `{type:'function',function:{name}}` reached Anthropic and
// Responses verbatim).
export type CommonToolChoice = 'auto' | 'none' | 'required' | { type: 'tool'; name: string };

/** Any wire's tool_choice (OpenAI chat, Responses, Anthropic, Gemini mode) → COMMON. */
export function normalizeToolChoice(tc: any): CommonToolChoice | undefined {
  if (tc == null) return undefined;
  if (typeof tc === 'string') {
    const s = tc.toLowerCase();
    if (s === 'auto') return 'auto';
    if (s === 'none') return 'none';
    if (s === 'required' || s === 'any') return 'required';
    return undefined;
  }
  if (typeof tc !== 'object') return undefined;
  const name = tc.name ?? tc.function?.name;
  switch (tc.type) {
    case 'auto': return 'auto';
    case 'none': return 'none';
    case 'any': case 'required': return 'required';
    case 'tool': case 'function': case 'custom':
      return typeof name === 'string' && name ? { type: 'tool', name } : 'required';
    default:
      // Responses allowed_tools / hosted-tool choices: nearest safe equivalent.
      if (tc.type === 'allowed_tools') return tc.mode === 'required' ? 'required' : 'auto';
      if (typeof name === 'string' && name) return { type: 'tool', name };
      return 'auto';
  }
}

/**
 * A forced choice naming a tool the backend didn't receive as a function
 * (a hosted tool such as web_search, or one dropped cross-wire) becomes
 * "some tool" — naming it would 400 upstream.
 */
export function fitToolChoice(tc: CommonToolChoice | undefined, names: Iterable<string>): CommonToolChoice | undefined {
  if (!tc || typeof tc === 'string') return tc;
  return new Set(names).has(tc.name) ? tc : 'required';
}

/** OpenAI Chat Completions (grok, zai, cursor chat). */
export function chatToolChoice(tc: CommonToolChoice | undefined): any {
  if (!tc) return undefined;
  if (typeof tc === 'string') return tc;
  return { type: 'function', function: { name: tc.name } };
}

/** OpenAI Responses (codex). Custom (freeform) tools need `type:'custom'`. */
export function responsesToolChoice(tc: CommonToolChoice | undefined, customTools?: Set<string>): any {
  if (!tc) return undefined;
  if (typeof tc === 'string') return tc;
  return customTools?.has(tc.name) ? { type: 'custom', name: tc.name } : { type: 'function', name: tc.name };
}

/** Anthropic Messages. */
export function anthropicToolChoice(tc: CommonToolChoice | undefined): any {
  if (!tc) return undefined;
  if (tc === 'auto') return { type: 'auto' };
  if (tc === 'required') return { type: 'any' };
  if (tc === 'none') return { type: 'none' };
  return { type: 'tool', name: tc.name };
}

/** Gemini toolConfig.functionCallingConfig. */
export function geminiToolConfig(tc: CommonToolChoice | undefined): any {
  if (!tc) return undefined;
  if (tc === 'auto') return { functionCallingConfig: { mode: 'AUTO' } };
  if (tc === 'none') return { functionCallingConfig: { mode: 'NONE' } };
  if (tc === 'required') return { functionCallingConfig: { mode: 'ANY' } };
  return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [tc.name] } };
}
