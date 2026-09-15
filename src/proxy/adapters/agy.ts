import type { AgentAdapter, BackendAdapter, CommonRequest, CommonEvent, CommonResponse, StreamCtx, CommonMessage, CommonToolDef } from '../types.js';
import { resolveChoice } from '../models.js';
import { sseData as sse, sseHeaders, toText } from './util.js';

// --- Format Converters --------------------------------------------------------

export function geminiContentsToCommon(contents: any[]): CommonMessage[] {
  const out: CommonMessage[] = [];
  for (const c of contents || []) {
    if (!c) continue;
    const role = c.role === 'model' ? 'assistant' : 'user';
    const parts = Array.isArray(c.parts) ? c.parts : [];

    const textParts: string[] = [];
    const toolCalls: any[] = [];

    for (const p of parts) {
      if (!p) continue;
      if (typeof p.text === 'string') {
        textParts.push(p.text);
      } else if (p.functionCall) {
        const fn = p.functionCall;
        toolCalls.push({
          id: fn.id || fn.name,
          name: fn.name,
          arguments: typeof fn.args === 'string' ? fn.args : JSON.stringify(fn.args || {}),
        });
      } else if (p.functionResponse) {
        const fn = p.functionResponse;
        const res = fn.response;
        const content = typeof res === 'string'
          ? res
          : (typeof res?.output === 'string' ? res.output : JSON.stringify(res ?? {}));
        out.push({
          role: 'tool',
          toolName: fn.name,
          toolCallId: fn.id || fn.name,
          content,
        });
      }
    }

    if (textParts.length || toolCalls.length) {
      out.push({
        role,
        content: textParts.join('\n'),
        toolCalls: toolCalls.length ? toolCalls : undefined,
      });
    }
  }
  return out;
}

export function geminiContentsFromCommon(messages: CommonMessage[]): any[] {
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue; // handled by systemInstruction
    if (m.role === 'tool') {
      let responseObj: any = { output: m.content };
      try { responseObj = JSON.parse(m.content); } catch {}
      out.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: m.toolName || m.toolCallId || 'tool',
            response: responseObj,
          },
        }],
      });
      continue;
    }
    if (m.role === 'assistant') {
      const parts: any[] = [];
      if (m.content) parts.push({ text: m.content });
      if (m.toolCalls?.length) {
        for (const tc of m.toolCalls) {
          let args: any = {};
          try { args = JSON.parse(tc.arguments); } catch { args = { raw: tc.arguments }; }
          parts.push({
            functionCall: {
              name: tc.name,
              args,
            },
          });
        }
      }
      out.push({ role: 'model', parts: parts.length ? parts : [{ text: '' }] });
      continue;
    }
    // user
    out.push({ role: 'user', parts: [{ text: m.content }] });
  }
  return out;
}

export function geminiToolsToCommon(tools: any): CommonToolDef[] | undefined {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const out: CommonToolDef[] = [];
  for (const t of tools) {
    const fns = t?.functionDeclarations;
    if (Array.isArray(fns)) {
      for (const fn of fns) {
        if (!fn?.name) continue;
        out.push({
          name: fn.name,
          description: fn.description,
          parameters: fn.parametersJsonSchema || fn.parameters,
        });
      }
    }
  }
  return out.length ? out : undefined;
}

export function geminiToolsFromCommon(tools?: CommonToolDef[]): any[] | undefined {
  if (!tools || !tools.length) return undefined;
  return [{
    functionDeclarations: tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'OBJECT', properties: {} },
    })),
  }];
}

// --- Agent Adapter (agy wire -> COMMON) ------------------------------

export const agyAgent: AgentAdapter = {
  parseRequest(path: string, body: any): CommonRequest {
    // Model from URL path or body
    const match = path.match(/\/models\/([^/:]+)/);
    const model = match ? match[1] : (body.model || 'gemini-2.5-pro');

    const systemParts = Array.isArray(body.systemInstruction?.parts)
      ? body.systemInstruction.parts
      : (body.systemInstruction?.text ? [{ text: body.systemInstruction.text }] : []);
    const system = systemParts.map((p: any) => p?.text || '').join('\n') || undefined;

    const messages = geminiContentsToCommon(body.contents);
    const tools = geminiToolsToCommon(body.tools);

    const cfg = body.generationConfig || {};
    const stream = path.includes('streamGenerateContent') || !!body.stream;

    return {
      model,
      system,
      messages,
      tools,
      stream,
      temperature: cfg.temperature,
      maxTokens: cfg.maxOutputTokens,
    };
  },

  streamHeaders: sseHeaders,

  formatStreamChunk(ev: CommonEvent, ctx: StreamCtx): string {
    if (!ctx.items) ctx.items = [];

    if (ev.type === 'text') {
      return sse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{ text: ev.text }],
          },
        }],
      });
    }

    if (ev.type === 'tool_call') {
      ctx.items.push(ev.id);
      let args: any = {};
      try { args = JSON.parse(ev.arguments); } catch { args = { raw: ev.arguments }; }
      return sse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              functionCall: {
                name: ev.name,
                args,
              },
            }],
          },
        }],
      });
    }

    if (ev.type === 'done') {
      const reason = ctx.items.length ? 'STOP' : (ev.finishReason === 'length' ? 'MAX_TOKENS' : 'STOP');
      return sse({
        candidates: [{
          finishReason: reason,
          content: {
            role: 'model',
            parts: [],
          },
        }],
      });
    }

    if (ev.type === 'error') {
      return sse({
        candidates: [{
          finishReason: 'SAFETY',
          content: {
            role: 'model',
            parts: [{ text: ev.message }],
          },
        }],
      });
    }

    return '';
  },

  formatResponse(resp: CommonResponse, _req: CommonRequest) {
    const parts: any[] = [];
    if (resp.text) parts.push({ text: resp.text });
    if (resp.toolCalls?.length) {
      for (const tc of resp.toolCalls) {
        let args: any = {};
        try { args = JSON.parse(tc.arguments); } catch { args = { raw: tc.arguments }; }
        parts.push({
          functionCall: {
            name: tc.name,
            args,
          },
        });
      }
    }
    return {
      candidates: [{
        content: {
          role: 'model',
          parts: parts.length ? parts : [{ text: '' }],
        },
        finishReason: resp.finishReason || 'STOP',
      }],
    };
  },

  formatModels(choices) {
    return {
      models: choices.map((c) => ({
        name: `models/${c.id}`,
        baseModelId: c.model,
        version: '001',
        displayName: c.id,
        description: 'via ASX Proxy',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      })),
    };
  },
};

// --- Backend Adapter (COMMON -> upstream Google Gemini API) -------------------

export const agyBackend: BackendAdapter = {
  buildRequest(req: CommonRequest, cred: string) {
    const choice = resolveChoice('agy', req.model);
    const contents = geminiContentsFromCommon(req.messages);

    const body: any = {
      contents,
      generationConfig: {},
    };

    if (req.system) {
      body.systemInstruction = {
        parts: [{ text: req.system }],
      };
    }

    if (req.temperature != null) body.generationConfig.temperature = req.temperature;
    if (req.maxTokens != null) body.generationConfig.maxOutputTokens = req.maxTokens;

    const tools = geminiToolsFromCommon(req.tools);
    if (tools) body.tools = tools;

    let url = `https://generativelanguage.googleapis.com/v1beta/models/${choice.model}:streamGenerateContent?alt=sse`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    try {
      const json = JSON.parse(cred);
      if (json.access_token) {
        headers.Authorization = `Bearer ${json.access_token}`;
      } else if (json.key) {
        headers['x-goog-api-key'] = json.key;
      } else {
        headers['x-goog-api-key'] = cred;
      }
    } catch {
      headers['x-goog-api-key'] = cred;
    }

    return {
      url,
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

      const cand = j.candidates?.[0];
      const parts = cand?.content?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (typeof p.text === 'string' && p.text) {
            out.push({ type: 'text', text: p.text });
          }
          if (p.functionCall) {
            const fn = p.functionCall;
            const args = typeof fn.args === 'string' ? fn.args : JSON.stringify(fn.args || {});
            out.push({
              type: 'tool_call',
              id: fn.id || fn.name,
              name: fn.name,
              arguments: args,
            });
          }
        }
      }

      if (cand?.finishReason) {
        out.push({ type: 'done', finishReason: cand.finishReason });
      }
    }
    return out;
  },
};

// Backward-compatible aliases
export const geminiAgent = agyAgent;
export const geminiBackend = agyBackend;
