// GET /v1/models, /v1beta/models and /v1beta/models/{m} response shapes.
// Format selection follows CLIProxyAPI unifiedModelsHandler (server_routes.go):
//   grok-shell UA → Grok Shell list; ?client_version= → Codex catalog;
//   Anthropic-Version header or claude-cli UA → Anthropic list; else OpenAI.
// /v1beta paths always answer in Gemini shape.
import type http from 'node:http';
import { pickAgent } from '../proxy/adapters/index.js';
import type { VirtualModelInfo } from './types.js';

export type ModelsFormat = 'gemini' | 'grok-shell' | 'codex' | 'anthropic' | 'openai';

export function selectModelsFormat(urlPath: string, rawUrl: string, headers: http.IncomingHttpHeaders): ModelsFormat {
  if (urlPath.includes('v1beta')) return 'gemini';
  const ua = String(headers['user-agent'] || '');
  if (ua.toLowerCase().includes('grok-shell')) return 'grok-shell';
  try {
    if (new URL(rawUrl || '/', 'http://127.0.0.1').searchParams.has('client_version')) return 'codex';
  } catch {}
  if (headers['anthropic-version'] || ua.startsWith('claude-cli')) return 'anthropic';
  return 'openai';
}

function choicesOf(models: VirtualModelInfo[]) {
  return models.map((m) => ({
    id: m.id,
    model: m.realModel,
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.efforts ? { efforts: m.efforts } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
  }));
}

/** Gemini model object for one virtual model (`name: models/<id>`). */
export function geminiModelObject(m: VirtualModelInfo): any {
  return {
    name: `models/${m.id}`,
    baseModelId: m.realModel,
    version: '001',
    displayName: m.id,
    description: 'via ASX Proxy',
    ...(m.contextWindow ? { inputTokenLimit: m.contextWindow } : {}),
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
  };
}

export function formatModelsList(format: ModelsFormat, models: VirtualModelInfo[], aliases: string[] = []): any {
  switch (format) {
    case 'gemini':
      return { models: models.map(geminiModelObject) };
    case 'anthropic':
      return pickAgent('claude')!.formatModels!(choicesOf(models));
    case 'codex':
      return pickAgent('codex')!.formatModels!(choicesOf(models));
    case 'grok-shell':
      return {
        object: 'list',
        data: models.map((m) => ({
          id: m.id,
          model: m.id,
          name: m.id,
          ...(m.contextWindow ? { context_window: m.contextWindow } : {}),
          api_backend: 'responses',
          supported_in_api: true,
          ...(m.efforts?.length ? { reasoning_efforts: m.efforts.map((value) => ({ value })) } : {}),
        })),
      };
    default:
      return {
        object: 'list',
        data: [
          ...models.map((m) => ({
            id: m.id,
            object: 'model',
            created: 1700000000,
            owned_by: m.accountName,
            display_name: m.displayName,
            real_model: m.realModel,
            provider: m.provider,
          })),
          ...aliases.map((a) => ({ id: a, object: 'model', created: 1700000000, owned_by: 'asx-alias' })),
        ],
      };
  }
}

/**
 * Single-model lookup for GET /v1beta/models/{m}: a presented id, display name,
 * or real model id (first account in the list wins).
 */
export function findModelForLookup(models: VirtualModelInfo[], name: string): VirtualModelInfo | undefined {
  const id = name.replace(/^models\//, '');
  return models.find((m) => m.id === id || m.displayName === id) || models.find((m) => m.realModel === id);
}
