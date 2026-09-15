// Devin / Cognition backend — Connect-JSON unary GetChatMessage on server.codeium.com.
// Proto-JSON drops unknown fields: the request is repeated `messages` (role/content)
// plus ChatToolDefinition tools — not a `prompt` string or OpenAI tool wrappers.

import type { BackendAdapter, CommonEvent, CommonRequest, CommonToolDef } from '../types.js';
import {
  DEVIN_CHAT_PATH,
  DEVIN_DEFAULT_SERVER,
  devinApiKeyFromCred,
  devinMetadata,
  devinServerUrlFromCred,
} from '../../providers/devin.js';
import { resolveChoice } from '../models.js';

export function devinMessagesFromCommon(req: CommonRequest): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  if (req.system) out.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    let content = m.content || '';
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const calls = m.toolCalls.map((t) => `${t.name}(${t.arguments || ''})`).join('; ');
      content = [content, calls].filter(Boolean).join('\n');
    }
    out.push({ role: m.role, content });
  }
  return out;
}

/** Cognition ChatToolDefinition: name / description / parameters (JSON schema). */
export function devinToolsFromCommon(tools?: CommonToolDef[]): Array<{ name: string; description: string; parameters: any }> | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: t.description || '',
    parameters: t.parameters || { type: 'object', properties: {} },
  }));
}

function collectText(value: any, out: string[]): void {
  if (value == null) return;
  if (typeof value === 'string') {
    if (value) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
    return;
  }
  if (typeof value !== 'object') return;
  if (typeof value.text === 'string' && value.text) out.push(value.text);
  else if (typeof value.content === 'string' && value.content) out.push(value.content);
  else if (typeof value.delta === 'string' && value.delta) out.push(value.delta);
  if (value.result) collectText(value.result, out);
  if (value.message) collectText(value.message, out);
  if (value.delta && typeof value.delta === 'object') collectText(value.delta, out);
  if (value.choices?.[0]) collectText(value.choices[0], out);
}

function tryJson(raw: string): any {
  try { return JSON.parse(raw); } catch { return undefined; }
}

export const devinBackend: BackendAdapter = {
  buildRequest(req: CommonRequest, cred: string) {
    const apiKey = devinApiKeyFromCred(cred);
    if (!apiKey) throw new Error('devin backend: no windsurf_api_key in stored credential');
    const choice = resolveChoice('devin', req.model);
    const tools = devinToolsFromCommon(req.tools);
    const body: any = {
      metadata: devinMetadata(apiKey),
      messages: devinMessagesFromCommon(req),
      modelOrAlias: { model: choice.model },
    };
    if (req.maxTokens != null || req.temperature != null || req.reasoningEffort || choice.effort) {
      body.completionConfig = {
        ...(req.maxTokens != null ? { maxTokens: req.maxTokens } : {}),
        ...(req.temperature != null ? { temperature: req.temperature } : {}),
        ...(req.reasoningEffort || choice.effort ? { effort: req.reasoningEffort || choice.effort } : {}),
      };
    }
    if (tools) body.tools = tools;
    const server = devinServerUrlFromCred(cred) || DEVIN_DEFAULT_SERVER;
    return {
      url: `${server.replace(/\/+$/, '')}${DEVIN_CHAT_PATH}`,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'Connect-Accept-Encoding': 'identity',
        'User-Agent': 'asx-devin/0.3.0',
      },
      body: JSON.stringify(body),
    };
  },

  parseStreamChunk(block: string): CommonEvent[] {
    const trimmed = block.trim();
    if (!trimmed) return [];

    // Unary JSON body (GetChatMessage). Proto-JSON has no stream `done` flag.
    const unary = tryJson(trimmed) ?? tryJson(trimmed.replace(/^data:\s*/, ''));
    if (unary && typeof unary === 'object') {
      if (unary.error) {
        const msg = unary.error.message || unary.error.code || 'devin error';
        return [{ type: 'error', message: String(msg) }, { type: 'done' }];
      }
      const texts: string[] = [];
      collectText(unary, texts);
      const out: CommonEvent[] = texts.map((text) => ({ type: 'text' as const, text }));
      out.push({ type: 'done' });
      return out;
    }

    const out: CommonEvent[] = [];
    for (const rawLine of trimmed.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
      if (!payload || payload === '[DONE]') {
        if (payload === '[DONE]' || line === 'data: [DONE]') out.push({ type: 'done' });
        continue;
      }
      const json = tryJson(payload);
      if (!json) continue;
      if (json.error) {
        out.push({ type: 'error', message: String(json.error.message || json.error.code || 'devin error') });
        continue;
      }
      const texts: string[] = [];
      collectText(json, texts);
      for (const text of texts) out.push({ type: 'text', text });
    }
    if (out.length && !out.some((e) => e.type === 'done' || e.type === 'error')) out.push({ type: 'done' });
    return out;
  },
};
