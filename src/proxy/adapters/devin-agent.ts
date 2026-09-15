// Devin CLI as an agent — Connect-JSON / proto-JSON shape used by GetChatMessage.
// Proto field numbers live in src/gateway/devin-rpc.ts (best-effort from CLI field-name order).

import type { AgentAdapter, CommonEvent, CommonRequest, CommonResponse, StreamCtx } from '../types.js';
import { slugPresentedModelId } from '../model-id.js';

function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join('\n');
  if (v && typeof v === 'object' && 'text' in v && typeof (v as any).text === 'string') return (v as any).text;
  if (v && typeof v === 'object' && 'content' in v) return textOf((v as any).content);
  return '';
}

export function parseDevinChatRequest(_path: string, body: any): CommonRequest {
  const model = body?.modelOrAlias?.model
    || body?.model_or_alias?.model
    || body?.modelUid
    || body?.model_uid
    || body?.model
    || 'asx-proxy';
  const rawMsgs = Array.isArray(body?.messages) ? body.messages : [];
  const messages: CommonRequest['messages'] = [];
  let system: string | undefined;
  for (const m of rawMsgs) {
    const role = String(m?.role || 'user').toLowerCase();
    const content = textOf(m?.content ?? m?.text ?? '');
    if (role === 'system') {
      system = [system, content].filter(Boolean).join('\n') || undefined;
      continue;
    }
    messages.push({
      role: role === 'assistant' || role === 'tool' ? role : 'user',
      content,
    });
  }
  if (!messages.length && typeof body?.prompt === 'string' && body.prompt) {
    messages.push({ role: 'user', content: body.prompt });
  }
  const tools = Array.isArray(body?.tools)
    ? body.tools.map((t: any) => ({
      name: String(t?.name || ''),
      description: typeof t?.description === 'string' ? t.description : undefined,
      parameters: t?.parameters,
    })).filter((t: { name: string }) => t.name)
    : undefined;
  const cfg = body?.completionConfig || body?.completion_config || {};
  if (typeof body?.system === 'string' && body.system) {
    system = [body.system, system].filter(Boolean).join('\n') || undefined;
  }
  return {
    model,
    system,
    messages,
    tools,
    stream: true,
    maxTokens: cfg.maxTokens ?? cfg.max_tokens,
    temperature: cfg.temperature,
    reasoningEffort: cfg.effort,
  };
}

export function formatDevinChatEvent(ev: CommonEvent, ctx: StreamCtx): Record<string, unknown> | null {
  if (ev.type === 'text') {
    if (ctx.first) ctx.first = false;
    return { deltaTokens: ev.text, deltaText: ev.text };
  }
  if (ev.type === 'thinking_delta' && ev.text) {
    return { deltaThinking: ev.text };
  }
  if (ev.type === 'tool_call') {
    return {
      deltaToolCalls: [{
        id: ev.id,
        name: ev.name,
        argumentsJson: ev.arguments || '{}',
        isCustomToolCall: true,
      }],
    };
  }
  if (ev.type === 'error') {
    return { deltaTokens: ev.message, finishReason: 'error', stopReason: 'error' };
  }
  if (ev.type === 'done') {
    return { finishReason: ev.finishReason || 'stop', stopReason: ev.finishReason || 'stop' };
  }
  return null;
}

export const devinAgent: AgentAdapter = {
  parseRequest: parseDevinChatRequest,

  streamHeaders() {
    return {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
    };
  },

  formatStreamChunk(ev, ctx) {
    const obj = formatDevinChatEvent(ev, ctx);
    return obj ? `${JSON.stringify(obj)}\n` : '';
  },

  formatResponse(resp: CommonResponse, req: CommonRequest) {
    return {
      message: { role: 'assistant', content: resp.text || '' },
      deltaTokens: resp.text || '',
      finishReason: resp.finishReason || 'stop',
      model: req.model,
    };
  },

  formatModels(choices) {
    return {
      clientModelConfigs: choices.map((c, i) => {
        const slug = slugPresentedModelId(c.id);
        return {
          modelUid: slug,
          modelOrAlias: { model: slug },
          label: c.id,
          isRecommended: i === 0,
          modelInfo: {
            modelName: c.id,
            chatModelName: c.id,
            maxOutputTokens: 8192,
          },
          modelFeatures: { supportsToolCalls: true },
        };
      }),
    };
  },
};
