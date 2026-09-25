import type { BackendAdapter, CommonRequest, CommonEvent } from '../types.js';
import { chatToolChoice, fitToolChoice } from '../tool-choice.js';
import { chatUsage } from '../usage-events.js';
import { resolveChoice } from '../models.js';
import { chatMessagesFromCommon, chatToolsFromCommon, parseChatToolDeltas } from './util.js';

export const ZAI_URL = 'https://api.z.ai/api/coding/paas/v4/chat/completions';

function chatDeltaText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (part && typeof part === 'object' && typeof (part as any).text === 'string') return (part as any).text;
    return '';
  }).join('');
}

// z.ai signals transient overload/rate limits with these codes — sometimes on a 200 body
// ({"error":{"code":"1305","message":"...temporarily overloaded..."}}), which generic 5xx/429
// retry would miss. Kept here (not the server) so overload semantics live with the provider.
const ZAI_RETRY_CODES = ['1305', '1304', '1302', '1301'];

export function isZaiOverload(body: string): boolean {
  if (!body) return false;
  if (ZAI_RETRY_CODES.some((c) => body.includes(`"${c}"`))) return true;
  return /overload|try again later|rate limit|too many requests/i.test(body);
}

export const zaiBackend: BackendAdapter = {
  isRetryable(_status: number, body: string) { return isZaiOverload(body); },

  buildRequest(req: CommonRequest, cred: string) {
    const choice = resolveChoice('zai', req.model);
    // GLM text models 400 on any image in history; only the V (vision) line takes them.
    const messages = chatMessagesFromCommon(req.system, req.messages, { images: /glm-?\d[\d.]*v/i.test(choice.model) });
    const body: any = {
      model: choice.model,
      messages,
      stream: true,
      max_tokens: req.maxTokens,
      temperature: req.temperature,
    };
    // GLM reasoning control. z.ai's coding endpoint takes `thinking: {type}` (not OpenAI's
    // reasoning_effort). Cross-family agents cannot store GLM thinking blocks, so default off.
    const effort = req.reasoningEffort || choice.effort;
    const crossFamily = req.sourceFamily != null && req.sourceFamily !== 'chat-completions';
    // Default off: GLM-5.x otherwise streams reasoning_content and may never emit `content`.
    if (req.thinking === 'enabled') body.thinking = { type: 'enabled' };
    else if (req.thinking === 'disabled' || crossFamily) body.thinking = { type: 'disabled' };
    else if (effort && effort !== 'none' && effort !== 'off') body.thinking = { type: 'enabled' };
    else body.thinking = { type: 'disabled' };
    const tools = chatToolsFromCommon(req.tools);
    if (tools) { body.tools = tools; if (req.toolChoice) body.tool_choice = chatToolChoice(fitToolChoice(req.toolChoice, tools.map((t: any) => t.function?.name))); }
    return {
      url: ZAI_URL,
      headers: {
        Authorization: `Bearer ${cred}`,
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US,en',
      },
      body: JSON.stringify(body),
    };
  },

  parseStreamChunk(block: string): CommonEvent[] {
    const out: CommonEvent[] = [];
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let j: any; try { j = JSON.parse(payload); } catch { continue; }
      const u = chatUsage(j.usage);
      if (u) out.push({ type: 'usage', usage: u });
      const ch = j.choices?.[0];
      const reasoning = ch?.delta?.reasoning_content ?? ch?.message?.reasoning_content;
      if (typeof reasoning === 'string' && reasoning) out.push({ type: 'thinking_delta', text: reasoning });
      const text = chatDeltaText(ch?.delta?.content ?? ch?.message?.content);
      if (text) out.push({ type: 'text', text });
      const toolCalls = ch?.delta?.tool_calls ?? ch?.message?.tool_calls;
      if (Array.isArray(toolCalls)) out.push(...parseChatToolDeltas(toolCalls));
      if (ch?.finish_reason) out.push({ type: 'done', finishReason: ch.finish_reason });
    }
    return out;
  },
};
