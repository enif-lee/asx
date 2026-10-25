import { createHash } from 'node:crypto';
import { isContextOverflowMessage } from '../types.js';
import { geminiFinishReason } from '../finish-reason.js';
import { fitToolChoice, geminiToolConfig } from '../tool-choice.js';
import type { AgentAdapter, BackendAdapter, CommonRequest, CommonEvent, CommonResponse, StreamCtx, CommonMessage, CommonPart, CommonToolDef } from '../types.js';
import { geminiUsage } from '../usage-events.js';
import { resolveChoice } from '../models.js';
import { sseData as sse, sseHeaders, toText } from './util.js';
import { crossWireFunctionTool } from '../native-tools.js';
import {
  AGY_CODEASSIST_BASE,
  AGY_SIG_BYPASS,
  agyCodeAssistHeaders,
  agyOAuthFromCred,
  agyProjectForCred,
  agySignatureForCall,
  recordAgyCallSignature,
  resolveAgySignature,
  tagAgySignature,
  wrapCodeAssistRequest,
} from '../agy-codeassist.js';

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
      if ((typeof p.text === 'string' || typeof p.thoughtSignature === 'string')
        && !p.functionCall && !p.functionResponse && !p.inlineData && !p.inline_data) {
        // Gemini marks chain-of-thought with `thought: true` on a text part; that text is
        // not user-visible content, so it stays out of the `content` fallback.
        // `thoughtSignature` can ride on a bare {"text":""} part — keep it as a
        // thinking part so the signature survives a same-family round-trip.
        if (p.thought === true || typeof p.thoughtSignature === 'string') {
          commonParts.push({
            type: 'thinking',
            text: typeof p.text === 'string' ? p.text : '',
            ...(typeof p.thoughtSignature === 'string' ? { signature: p.thoughtSignature } : {}),
          });
        } else { textParts.push(p.text); commonParts.push({ type: 'text', text: p.text }); }
      } else if (p.inlineData?.data || p.inline_data?.data) {
        const d = p.inlineData || p.inline_data;
        commonParts.push({ type: 'image', mime: d.mimeType || d.mime_type || 'image/png', data: d.data });
      } else if (p.functionCall) {
        const fn = p.functionCall;
        toolCalls.push({
          id: fn.id || fn.name,
          name: fn.name,
          arguments: typeof fn.args === 'string' ? fn.args : JSON.stringify(fn.args || {}),
          ...(typeof p.thoughtSignature === 'string' ? { signature: p.thoughtSignature } : {}),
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

export function geminiContentsFromCommon(messages: CommonMessage[], opts: { preserveSignatures?: boolean } = {}): any[] {
  const keepSigs = opts.preserveSignatures === true;
  const out: any[] = [];

  const appendUserParts = (parts: any[]) => {
    const last = out[out.length - 1];
    if (last && last.role === "user") {
      last.parts.push(...parts);
    } else {
      out.push({ role: "user", parts: [...parts] });
    }
  };

  for (const m of messages) {
    if (m.role === "system") continue; // handled by systemInstruction
    if (m.role === "tool") {
      let responseObj: any = { output: m.content };
      try { responseObj = JSON.parse(m.content); } catch {}
      // functionResponse.response must be a protobuf Struct (object). Tool
      // output can parse to a scalar/array ("5", "0", "[...]") — wrap those,
      // else Gemini rejects the request with "Invalid value at
      // ... function_response.response ... google.protobuf.Struct".
      if (responseObj === null || typeof responseObj !== 'object' || Array.isArray(responseObj)) {
        responseObj = { output: responseObj };
      }
      appendUserParts([{
        functionResponse: {
          name: m.toolName || m.toolCallId || "tool",
          response: responseObj,
        },
      }]);
      continue;
    }
    if (m.role === "assistant") {
      const parts: any[] = [];
      if (m.parts?.length) {
        for (const p of m.parts) {
          if (p.type === "text" && p.text) parts.push({ text: p.text });
          else if (p.type === "image") parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
          else if (p.type === "thinking") {
            const sig = resolveAgySignature(p.signature, keepSigs);
            if (sig) parts.push({ text: p.text || "", thought: true, thoughtSignature: sig });
          }
        }
      } else if (m.content) parts.push({ text: m.content });
      if (m.toolCalls?.length) {
        for (const tc of m.toolCalls) {
          let args: any = {};
          try { args = JSON.parse(tc.arguments); } catch { args = { raw: tc.arguments }; }
          const callKey = `${tc.name}:${tc.arguments}`;
          const sig = resolveAgySignature(tc.signature, keepSigs)
            ?? agySignatureForCall(tc.id, callKey)
            ?? AGY_SIG_BYPASS;
          parts.push({
            functionCall: {
              name: tc.name,
              args,
            },
            thoughtSignature: sig,
          });
        }
      }
      out.push({ role: "model", parts: parts.length ? parts : [{ text: "" }] });
      continue;
    }
    // user
    if (m.parts?.length) {
      const parts: any[] = [];
      for (const p of m.parts) {
        if (p.type === "text" && p.text) parts.push({ text: p.text });
        else if (p.type === "image") parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
      }
      if (parts.length) { appendUserParts(parts); continue; }
    }
    appendUserParts([{ text: m.content }]);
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

// Gemini's function_declarations.parameters maps to a proto `Schema` — strict
// JSON->proto parsing rejects JSON-Schema constructs Codex/MCP tools emit:
// `type` arrays ("cannot start list"), `anyOf`/`oneOf`/`allOf`/`const`,
// `additionalProperties`, `$schema`, `encrypted`, etc. Normalize to the proto
// subset. Cross-wire is lossy by design: unions collapse to their first
// non-null member and set `nullable` when "null" was an option.
const GEMINI_SCHEMA_KEYS = new Set([
  'type', 'format', 'description', 'title', 'nullable', 'enum',
  'items', 'properties', 'required', 'propertyOrdering',
  'minItems', 'maxItems', 'minProperties', 'maxProperties',
  'minimum', 'maximum', 'pattern', 'example', 'default',
]);

export function sanitizeGeminiSchema(node: any): any {
  if (Array.isArray(node)) {
    // Bare union ([{type:'string'},{type:'null'}]) where a Schema was expected.
    const hasNull = node.some((n) => n && (n.type === 'null' || n.type === 'NULL' || n.const === null));
    const nonNull = node.filter((n) => n && !(n.type === 'null' || n.type === 'NULL' || n.const === null));
    const picked = sanitizeGeminiSchema(nonNull[0]);
    const out = picked && typeof picked === 'object' ? picked : { type: 'object' };
    if (hasNull) out.nullable = true;
    return out;
  }
  if (!node || typeof node !== 'object') return { type: 'object' };

  const src: Record<string, any> = { ...node };

  // Merge combinators the proto Schema cannot express.
  if (Array.isArray(src.allOf)) {
    const merged = src.allOf.filter((m) => m && typeof m === 'object');
    for (const m of merged) Object.assign(src, m);
    delete src.allOf;
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(src[key])) {
      const variants = src[key] as any[];
      const hasNull = variants.some((v) => v && (v.type === 'null' || v.type === 'NULL' || v.const === null));
      const nonNull = variants.filter((v) => v && !(v.type === 'null' || v.type === 'NULL' || v.const === null));
      const picked = nonNull[0];
      if (picked && typeof picked === 'object') Object.assign(src, picked);
      if (hasNull) src.nullable = true;
      delete src[key];
    }
  }
  if ('const' in src) {
    src.enum = [src.const];
    delete src.const;
  }
  if (Array.isArray(src.type)) {
    const types = src.type as any[];
    const nonNull = types.filter((t) => t !== 'null' && t !== 'NULL');
    src.type = nonNull[0] ?? 'string';
    if (nonNull.length !== types.length) src.nullable = true;
  }

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!GEMINI_SCHEMA_KEYS.has(k)) continue;
    if (k === 'properties') {
      const props: Record<string, any> = {};
      if (Array.isArray(v)) {
        // Pair-list form: [{name|key: "x", value: {...}}] — some generators emit
        // properties as a list, which the proto map rejects ("cannot start list").
        for (const entry of v) {
          const name = entry?.name ?? entry?.key;
          if (typeof name === 'string' && name) props[name] = sanitizeGeminiSchema(entry.value);
        }
      } else if (v && typeof v === 'object') {
        for (const [pk, pv] of Object.entries(v)) props[pk] = sanitizeGeminiSchema(pv);
      }
      out.properties = props;
    } else if (k === 'items') {
      out.items = sanitizeGeminiSchema(v);
    } else {
      out[k] = v;
    }
  }
  // A node that lost every key (e.g. only $ref/additionalProperties) must still
  // be a valid Schema — fall back to a generic object.
  if (!Object.keys(out).length) out.type = 'object';
  // The proto Schema requires `items` on every array type — a bare
  // {type:'array'} (e.g. tuple arrays that only carried prefixItems, which the
  // proto cannot express) is rejected with "items: missing field".
  if (out.type === 'array' && !out.items) out.items = { type: 'string' };
  return out;
}

export function geminiToolsFromCommon(tools?: CommonToolDef[]): any[] | undefined {
  if (!tools || !tools.length) return undefined;
  const out: any[] = [];
  const fns: any[] = [];
  const builtins: any[] = [];
  for (const declared of tools) {
    if (declared.native?.kind === 'gemini_builtin') { builtins.push(declared.native.raw); continue; }
    if (declared.native?.kind === 'web_search') { builtins.push({ google_search: {} }); continue; }
    const t = crossWireFunctionTool(declared);
    if (!t) continue; // other providers' builtins — dropped, never faked as a function
    fns.push({
      name: t.name,
      description: t.description || '',
      parameters: sanitizeGeminiSchema(t.parameters || { type: 'object', properties: {} }),
    });
  }
  if (fns.length) out.unshift({ functionDeclarations: fns });
  // Server-side builtins (google_search etc.) cannot mix with function calling on
  // the Code Assist endpoint — it 400s asking for tool_config.include_server_side_
  // tool_invocations, which it does not actually accept. Drop them when functions
  // are present rather than fail every cross-wire request.
  if (!fns.length) out.push(...builtins);
  return out.length ? out : undefined;
}

// --- Agent Adapter (agy wire -> COMMON) ------------------------------

export const agyAgent: AgentAdapter = {
  parseRequest(path: string, body: any): CommonRequest {
    // The proxy/gateway writes the routed upstream model into body.model; a raw
    // Gemini client only has it in the (URI-encoded) path.
    const match = path.match(/\/models\/([^/:]+)/);
    let pathModel: string | undefined;
    try { pathModel = match ? decodeURIComponent(match[1]) : undefined; } catch { pathModel = match?.[1]; }
    const model = body.model || pathModel || 'gemini-2.5-pro';

    const systemParts = Array.isArray(body.systemInstruction?.parts)
      ? body.systemInstruction.parts
      : (body.systemInstruction?.text ? [{ text: body.systemInstruction.text }] : []);
    const system = systemParts.map((p: any) => p?.text || '').join('\n') || undefined;

    const messages = geminiContentsToCommon(body.contents);
    const tools = geminiToolsToCommon(body.tools);

    const cfg = body.generationConfig || {};
    const stream = path.includes('streamGenerateContent') || !!body.stream;

    const fcc = body.toolConfig?.functionCallingConfig ?? body.tool_config?.function_calling_config;
    const allowed = fcc?.allowedFunctionNames ?? fcc?.allowed_function_names;
    const mode = String(fcc?.mode || '').toUpperCase();
    const toolChoice = !fcc ? undefined
      : mode === 'NONE' ? 'none' as const
        : mode === 'ANY' ? (Array.isArray(allowed) && allowed.length === 1 ? { type: 'tool' as const, name: String(allowed[0]) } : 'required' as const)
          : 'auto' as const;

    return {
      model,
      system,
      messages,
      tools,
      ...(toolChoice ? { toolChoice } : {}),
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
      if (!ev.text && !ev.signature) return '';
      const sig = resolveAgySignature(ev.signature, true); // strip the agy1. tag
      return sse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              text: ev.text || '',
              thought: true,
              ...(sig ? { thoughtSignature: sig } : {}),
            }],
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
      const sig = resolveAgySignature(ev.signature, true);
      return sse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              functionCall: {
                name: ev.name,
                args,
              },
              ...(sig ? { thoughtSignature: sig } : {}),
            }],
          },
        }],
      });
    }

    if (ev.type === 'done') {
      const reason = geminiFinishReason(ev.finishReason);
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
      // Gemini API error payload (the shape google-genai raises on), not a
      // SAFETY finish that the CLI would treat as a blocked answer.
      const overflow = isContextOverflowMessage(ev.message);
      const rate = /rate.?limit|429|resource.?exhausted/i.test(ev.message);
      return sse({ error: { code: overflow ? 400 : rate ? 429 : 503, message: `[asx-gateway] ${ev.message}`, status: overflow ? 'INVALID_ARGUMENT' : rate ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE' } });
    }

    return '';
  },

  formatResponse(resp: CommonResponse, _req: CommonRequest) {
    const parts: any[] = [];
    for (const p of resp.parts || []) {
      if (p.type === 'text' && p.text) parts.push({ text: p.text });
      else if (p.type === 'thinking' && (p.text || p.signature)) {
        const sig = resolveAgySignature(p.signature, true);
        parts.push({
          text: p.text || '',
          thought: true,
          ...(sig ? { thoughtSignature: sig } : {}),
        });
      } else if (p.type === 'image') parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
    }
    if (!parts.length && resp.text) parts.push({ text: resp.text });
    if (resp.toolCalls?.length) {
      for (const tc of resp.toolCalls) {
        let args: any = {};
        try { args = JSON.parse(tc.arguments); } catch { args = { raw: tc.arguments }; }
        const sig = resolveAgySignature(tc.signature, true);
        parts.push({
          functionCall: {
            name: tc.name,
            args,
          },
          ...(sig ? { thoughtSignature: sig } : {}),
        });
      }
    }
    return {
      candidates: [{
        content: {
          role: 'model',
          parts: parts.length ? parts : [{ text: '' }],
        },
        finishReason: geminiFinishReason(resp.finishReason),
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
    // Signed thinking parts round-trip only inside the Gemini family — a
    // signature minted by another provider (Anthropic thinking blocks) is
    // meaningless to the Gemini endpoint and must be dropped.
    const contents = geminiContentsFromCommon(req.messages, {
      preserveSignatures: !req.sourceFamily || req.sourceFamily === 'generateContent',
    });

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
    if (tools) {
      body.tools = tools;
      const fnNames = tools.flatMap((t: any) => (t.functionDeclarations || []).map((f: any) => f.name));
      const toolConfig = fnNames.length ? geminiToolConfig(fitToolChoice(req.toolChoice, fnNames)) : undefined;
      if (toolConfig) body.toolConfig = toolConfig;
    }

    // OAuth credentials talk to the Code Assist v1internal surface — the
    // GenerateContentRequest rides inside an envelope and the endpoint streams
    // {"response": {...}} chunks. API keys use the public Gemini API.
    const oauth = agyOAuthFromCred(cred);
    if (oauth) {
      return {
        url: `${AGY_CODEASSIST_BASE}/v1internal:streamGenerateContent?alt=sse`,
        headers: agyCodeAssistHeaders(oauth.accessToken),
        body: JSON.stringify(wrapCodeAssistRequest(choice.model, body, agyProjectForCred(cred))),
      };
    }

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
      // Code Assist v1internal wraps each chunk: {"response": {<GenerateContentResponse>}}
      if (j && typeof j === 'object' && j.response && typeof j.response === 'object') j = j.response;

      const u = geminiUsage(j.usageMetadata);
      if (u) out.push({ type: 'usage', usage: u });

      const cand = j.candidates?.[0];
      const blockReason = j.promptFeedback?.blockReason;
      if (!j.candidates?.length && typeof blockReason === 'string' && blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
        const detail = j.promptFeedback.blockReasonMessage;
        out.push({ type: 'error', message: `Gemini blocked the prompt: ${blockReason}${detail ? ` - ${detail}` : ''}` });
        continue;
      }
      if (j.error) {
        out.push({ type: 'error', message: j.error.message || 'Gemini upstream error' });
        continue;
      }
      const parts = cand?.content?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (typeof p.text === 'string' && p.text) {
            out.push(p.thought === true
              ? { type: 'thinking_delta', text: p.text, ...(p.thoughtSignature ? { signature: tagAgySignature(p.thoughtSignature) } : {}) }
              : { type: 'text', text: p.text });
          }
          // Bare {"thoughtSignature": "..."} carriers arrive with empty/absent text.
          if (!p.text && typeof p.thoughtSignature === 'string') {
            out.push({ type: 'thinking_delta', signature: tagAgySignature(p.thoughtSignature) });
          }
          const inline = p.inlineData || p.inline_data;
          if (inline?.data) {
            out.push({ type: 'image', mime: inline.mimeType || inline.mime_type || 'image/png', data: inline.data });
          }
          if (p.functionCall) {
            const fn = p.functionCall;
            const args = typeof fn.args === 'string' ? fn.args : JSON.stringify(fn.args || {});
            const callKey = `${fn.name}:${args}`;
            const id = fn.id || fn.name;
            // Stash the upstream signature under both unique id and callKey so
            // cross-family replays deterministically recover it across all subsequent turns.
            recordAgyCallSignature(id, p.thoughtSignature, callKey);
            out.push({
              type: 'tool_call',
              id,
              name: fn.name,
              arguments: args,
              ...(p.thoughtSignature ? { signature: tagAgySignature(p.thoughtSignature) } : {}),
            });
          }
        }
      }

      if (cand?.finishReason) {
        out.push(cand.finishReason === 'MALFORMED_FUNCTION_CALL'
          ? { type: 'error', message: 'Gemini response finished with MALFORMED_FUNCTION_CALL' }
          : { type: 'done', finishReason: cand.finishReason });
      }
    }
    return out;
  },
};

// Backward-compatible aliases
export const geminiAgent = agyAgent;
export const geminiBackend = agyBackend;
