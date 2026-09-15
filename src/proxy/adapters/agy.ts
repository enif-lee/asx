import type { AgentAdapter, BackendAdapter, CommonRequest, CommonEvent, CommonResponse, StreamCtx, CommonMessage, CommonPart, CommonToolDef } from '../types.js';
import { geminiUsage } from '../usage-events.js';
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
    const commonParts: CommonPart[] = [];
    const toolCalls: any[] = [];

    for (const p of parts) {
      if (!p) continue;
      if (typeof p.text === 'string') {
        // Gemini marks chain-of-thought with `thought: true` on a text part; that text is
        // not user-visible content, so it stays out of the `content` fallback.
        if (p.thought === true) commonParts.push({ type: 'thinking', text: p.text });
        else { textParts.push(p.text); commonParts.push({ type: 'text', text: p.text }); }
      } else if (p.inlineData?.data || p.inline_data?.data) {
        const d = p.inlineData || p.inline_data;
        commonParts.push({ type: 'image', mime: d.mimeType || d.mime_type || 'image/png', data: d.data });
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

    if (textParts.length || commonParts.length || toolCalls.length) {
      out.push({
        role,
        content: textParts.join('\n'),
        toolCalls: toolCalls.length ? toolCalls : undefined,
        ...(commonParts.some((p) => p.type !== 'text') ? { parts: commonParts } : {}),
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
      if (m.parts?.length) {
        for (const p of m.parts) {
          if (p.type === 'text' && p.text) parts.push({ text: p.text });
          else if (p.type === 'image') parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
          // thinking parts: Gemini CoT is output-only — replaying it would be forged
          // chain-of-thought, so it is dropped on this cross-wire path.
        }
      } else if (m.content) parts.push({ text: m.content });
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
    if (m.parts?.length) {
      const parts: any[] = [];
      for (const p of m.parts) {
        if (p.type === 'text' && p.text) parts.push({ text: p.text });
        else if (p.type === 'image') parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
      }
      if (parts.length) { out.push({ role: 'user', parts }); continue; }
    }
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
      continue;
    }
    // Gemini builtins (google_search, url_context, code_execution, ...) have no
    // functionDeclarations — keep the raw entry as a native builtin.
    const key = t && typeof t === 'object' ? Object.keys(t)[0] : undefined;
    if (key) {
      out.push({ name: key, native: { kind: key === 'google_search' ? 'web_search' : 'gemini_builtin', raw: t } });
    }
  }
  return out.length ? out : undefined;
}

export function geminiToolsFromCommon(tools?: CommonToolDef[]): any[] | undefined {
  if (!tools || !tools.length) return undefined;
  const out: any[] = [];
  const fns: any[] = [];
  for (const t of tools) {
    if (t.native) {
      if (t.native.kind === 'gemini_builtin') { out.push(t.native.raw); continue; }
      if (t.native.kind === 'web_search') { out.push({ google_search: {} }); continue; }
      continue; // unknown builtin — dropped, never faked as a function
    }
    fns.push({
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'OBJECT', properties: {} },
    });
  }
  if (fns.length) out.unshift({ functionDeclarations: fns });
  return out.length ? out : undefined;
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

    if (ev.type === 'thinking_delta') {
      if (!ev.text) return '';
      return sse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{ text: ev.text, thought: true }],
          },
        }],
      });
    }

    if (ev.type === 'image') {
      return sse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{ inlineData: { mimeType: ev.mime, data: ev.data } }],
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
    for (const p of resp.parts || []) {
      if (p.type === 'text' && p.text) parts.push({ text: p.text });
      else if (p.type === 'thinking' && p.text) parts.push({ text: p.text, thought: true });
      else if (p.type === 'image') parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
    }
    if (!parts.length && resp.text) parts.push({ text: resp.text });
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

export const AGY_API_BASE = 'https://generativelanguage.googleapis.com';

export function agyAuthHeaders(cred: string): Record<string, string> {
  try {
    const json = JSON.parse(cred);
    const token = json.token?.access_token || json.access_token;
    if (token) return { Authorization: `Bearer ${token}` };
    const key = json.key || json.api_key || json.apiKey;
    if (key) return { 'x-goog-api-key': key };
  } catch {}
  return { 'x-goog-api-key': cred };
}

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
    if (req.thinking === 'enabled' || req.thinking === 'auto') body.generationConfig.thinkingConfig = { includeThoughts: true };
    else if (req.thinking === 'disabled') body.generationConfig.thinkingConfig = { includeThoughts: false, thinkingBudget: 0 };

    const tools = geminiToolsFromCommon(req.tools);
    if (tools) body.tools = tools;

    const url = `${AGY_API_BASE}/v1beta/models/${choice.model}:streamGenerateContent?alt=sse`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...agyAuthHeaders(cred),
    };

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

      const u = geminiUsage(j.usageMetadata);
      if (u) out.push({ type: 'usage', usage: u });

      const cand = j.candidates?.[0];
      const parts = cand?.content?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (typeof p.text === 'string' && p.text) {
            out.push(p.thought === true ? { type: 'thinking_delta', text: p.text } : { type: 'text', text: p.text });
          }
          const inline = p.inlineData || p.inline_data;
          if (inline?.data) {
            out.push({ type: 'image', mime: inline.mimeType || inline.mime_type || 'image/png', data: inline.data });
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
