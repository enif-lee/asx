import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  backendChoices,
  resolveChoice,
  refreshBackendChoices,
  clearRemoteModelCache,
  cursorModelsToChoices,
  grokModelsToChoices,
  claudeModelsToChoices,
  codexModelsToChoices,
  detectAgentTier,
  pickTierChoice,
  rankZaiModelId,
  sortZaiChoices,
  uniquePickerChoices,
  splitEffortSuffix,
  canonicalizeModelId,
  restoreDevinWireModel,
  slugPresentedModelId,
  modelCacheFilePath,
  contextWindowForModelId,
} from './models.js';

const ENV = ['ASX_CODEX_MODELS', 'ASX_GROK_MODELS', 'ASX_ZAI_MODELS', 'ASX_CLAUDE_MODELS', 'ASX_MODELS_CONFIG', 'ASX_MODEL_CACHE'];
let cacheDir = '';
beforeEach(() => {
  isolatedCache();
});
afterEach(() => {
  for (const k of ENV) delete process.env[k];
  clearRemoteModelCache();
  if (cacheDir) {
    try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch {}
    cacheDir = '';
  }
});

function isolatedCache(): string {
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-model-cache-'));
  const file = path.join(cacheDir, 'model-cache.json');
  process.env.ASX_MODEL_CACHE = file;
  return file;
}

describe('backend model choices — external config injection', () => {
  it('defaults to unique Codex base models (effort is not a picker id)', () => {
    const ids = backendChoices('codex').map((c) => c.id);
    expect(ids).toEqual(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.some((id) => /-(high|low|medium|xhigh|max|ultra)$/.test(id))).toBe(false);
    expect(resolveChoice('codex', 'gpt-5.6-sol-xhigh')).toMatchObject({
      id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', effort: 'xhigh',
    });
    expect(resolveChoice('codex', 'gpt-5.6-sol[effort=low]')).toMatchObject({
      id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', effort: 'low',
    });
    expect(resolveChoice('codex', 'gpt-5.6-terra-high')).toMatchObject({
      id: 'gpt-5.6-terra', model: 'gpt-5.6-terra', effort: 'high',
    });
    expect(resolveChoice('codex', 'gpt-5.6-sol')).toMatchObject({
      id: 'gpt-5.6-sol', model: 'gpt-5.6-sol',
    });
  });

  it('maps Claude tier aliases (haiku/sonnet/opus) to lower/mid/flagship tiers', () => {
    expect(detectAgentTier('haiku')).toBe('haiku');
    expect(detectAgentTier('claude-haiku-4-5-20251001')).toBe('haiku');
    expect(detectAgentTier('claude-sonnet-4-6')).toBe('sonnet');
    expect(detectAgentTier('claude-opus-4-8')).toBe('opus');

    // Subagent `model: "haiku"` stays on Sol with low effort (not preview-gated Luna).
    expect(resolveChoice('codex', 'haiku')).toMatchObject({
      id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', effort: 'low',
    });
    expect(resolveChoice('codex', 'claude-haiku-4-5-20251001')).toMatchObject({
      id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', effort: 'low',
    });
    expect(resolveChoice('codex', 'sonnet').effort).toBe('medium');
    expect(resolveChoice('codex', 'opus').model).toBe('gpt-5.6-sol');
    expect(resolveChoice('codex', 'fable').effort).toBe('xhigh');

    expect(resolveChoice('codex', 'claude-asx-gpt-5.6-sol-low')).toMatchObject({
      id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', effort: 'low',
    });
  });

  it('pickTierChoice prefers low-effort default-family for haiku', () => {
    const list = backendChoices('codex');
    const haiku = pickTierChoice(list, 'haiku');
    expect(haiku.model).toBe('gpt-5.6-sol');
    expect(haiku.effort).toBe('low');
    expect(resolveChoice('codex', 'gpt-5.6-luna-medium').model).toBe('gpt-5.6-luna');
  });

  it('env ASX_<PROV>_MODELS overrides the list (unique base + default effort)', () => {
    process.env.ASX_CODEX_MODELS = 'gpt-5.5:high,gpt-5.5:low';
    const c = backendChoices('codex');
    expect(c.map((x) => x.id)).toEqual(['gpt-5.5']);
    expect(c[0]).toEqual({ id: 'gpt-5.5', model: 'gpt-5.5', effort: 'high' });
  });

  it('config file overrides defaults; accepts strings and objects', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'asx-models-')), 'models.json');
    fs.writeFileSync(f, JSON.stringify({
      codex: ['gpt-5.5:high', { id: 'fast', model: 'gpt-4o', effort: 'low' }],
    }));
    process.env.ASX_MODELS_CONFIG = f;
    const c = backendChoices('codex');
    expect(c.map((x) => x.id)).toEqual(['gpt-5.5', 'fast']);
    expect(resolveChoice('codex', 'fast')).toEqual({ id: 'fast', model: 'gpt-4o', effort: 'low' });
  });

  it('env takes precedence over the config file', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'asx-models-')), 'models.json');
    fs.writeFileSync(f, JSON.stringify({ codex: ['from-file'] }));
    process.env.ASX_MODELS_CONFIG = f;
    process.env.ASX_CODEX_MODELS = 'from-env';
    expect(backendChoices('codex').map((x) => x.id)).toEqual(['from-env']);
  });
});

describe('grokModelsToChoices', () => {
  it('keeps one row per model and does not explode reasoning_efforts', () => {
    const choices = grokModelsToChoices([
      {
        id: 'grok-4.5',
        model: 'grok-4.5',
        supports_reasoning_effort: true,
        reasoning_efforts: [
          { id: 'low', value: 'low', default: false },
          { id: 'high', value: 'high', default: true },
          { id: 'medium', value: 'medium', default: false },
        ],
      },
      { id: 'grok-composer-2.5-fast', model: 'grok-composer-2.5-fast' },
    ]);
    expect(choices.map((c) => c.id)).toEqual(['grok-4.5', 'grok-composer-2.5-fast']);
    expect(choices[0]).toEqual({ id: 'grok-4.5', model: 'grok-4.5' });
  });

  it('keeps provider display names when present', () => {
    const choices = grokModelsToChoices([
      { id: 'grok-4.5', model: 'grok-4.5', display_name: 'Grok 4.5' },
    ]);
    expect(choices[0]).toEqual({ id: 'grok-4.5', model: 'grok-4.5', name: 'Grok 4.5' });
  });

  it('uniquePickerChoices collapses effort-suffixed duplicates', () => {
    const collapsed = uniquePickerChoices([
      { id: 'gpt-5.6-sol-high', model: 'gpt-5.6-sol', effort: 'high' },
      { id: 'gpt-5.6-sol-low', model: 'gpt-5.6-sol', effort: 'low' },
      { id: 'glm-5.2', model: 'glm-5.2' },
      { id: 'glm-5.2-max', model: 'glm-5.2', effort: 'max' },
    ]);
    expect(collapsed.map((c) => c.id)).toEqual(['gpt-5.6-sol', 'glm-5.2']);
    expect(splitEffortSuffix('gpt-5.6-sol-high')).toEqual({ model: 'gpt-5.6-sol', effort: 'high' });
    expect(splitEffortSuffix('glm-4.5-air')).toEqual({ model: 'glm-4.5-air' });
  });

  it('uniquePickerChoices folds Devin effort-priority catalog ids onto the base', () => {
    const collapsed = uniquePickerChoices([
      { id: 'gpt-5-6-sol-high-priority', model: 'gpt-5-6-sol-high-priority' },
      { id: 'gpt-5-6-sol-xhigh-priority', model: 'gpt-5-6-sol-xhigh-priority' },
      { id: 'gpt-5-6-sol', model: 'gpt-5-6-sol' },
      { id: 'glm-5-2-max-1m', model: 'glm-5-2-max-1m' },
      { id: 'glm-5-2-1m', model: 'glm-5-2-1m' },
      { id: 'swe-1-6-fast', model: 'swe-1-6-fast' },
      { id: 'swe-1-6', model: 'swe-1-6' },
    ]);
    expect(collapsed.map((c) => c.id)).toEqual([
      'gpt-5-6-sol',
      'glm-5-2-1m',
      'swe-1-6-fast',
      'swe-1-6',
    ]);
    expect(collapsed.find((c) => c.id === 'gpt-5-6-sol')?.model).toBe('gpt-5-6-sol-high-priority');
    expect(collapsed.find((c) => c.id === 'glm-5-2-1m')?.model).toBe('glm-5-2-max-1m');
  });

  it('canonicalizes hyphen versions, Devin effort, and priority suffixes', () => {
    expect(canonicalizeModelId('GLM-5-3')).toBe('glm-5.3');
    expect(canonicalizeModelId('glm-5.3')).toBe('glm-5.3');
    expect(canonicalizeModelId('glm-5-3')).toBe('glm-5.3');
    expect(canonicalizeModelId('glm-5-3-max')).toBe('glm-5.3');
    expect(canonicalizeModelId('gpt-5.6-sol-high-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5-6-sol-high-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5-6-sol-xhigh-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5-6-sol-none-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5-6-sol-max-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5-6-sol-medium-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5-6-sol-low-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5.6-sol-xhigh')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('gpt-5.6-sol-none-priority')).toBe('gpt-5.6-sol');
    expect(canonicalizeModelId('claude-opus-4-8-high-fast')).toBe('claude-opus-4.8');
    expect(canonicalizeModelId('claude-opus-4-8-xhigh-fast')).toBe('claude-opus-4.8');
    expect(canonicalizeModelId('glm-4.5-air')).toBe('glm-4.5-air');
    expect(canonicalizeModelId('glm-5.2[1m]')).toBe('glm-5.2-1m');
    expect(canonicalizeModelId('glm-5-2-1m')).toBe('glm-5.2-1m');
    expect(canonicalizeModelId('glm-5-2-max-1m')).toBe('glm-5.2-1m');
    expect(canonicalizeModelId('glm-5-2-none-1m')).toBe('glm-5.2-1m');
    expect(canonicalizeModelId('swe-1-6-fast')).toBe('swe-1.6-fast');
    expect(canonicalizeModelId('swe-1-6')).toBe('swe-1.6');
    expect(canonicalizeModelId('kimi-k2-6')).toBe('kimi-k2.6');
    expect(slugPresentedModelId('p.grok Grok 4.6')).toBe('p.grok-grok-4.6');
    expect(slugPresentedModelId('p.devin Claude Opus 5')).toBe('p.devin-claude-opus-5');
  });

  it('restores Devin chat variant ids that the picker collapsed', () => {
    expect(restoreDevinWireModel('grok-4-6')).toBe('grok-4-6-high');
    expect(restoreDevinWireModel('swe-2')).toBe('swe-2-high');
    expect(restoreDevinWireModel('claude-opus-5')).toBe('claude-opus-5-medium');
    expect(restoreDevinWireModel('gpt-5-6-sol')).toBe('gpt-5-6-sol-medium');
    expect(restoreDevinWireModel('gpt-5-6-sol-medium-priority')).toBe('gpt-5-6-sol-medium');
    expect(restoreDevinWireModel('claude-opus-4-8-high-fast')).toBe('claude-opus-4-8-high');
    expect(restoreDevinWireModel('swe-1-6-fast')).toBe('swe-1-6-fast');
    expect(restoreDevinWireModel('adaptive')).toBe('adaptive');
    expect(restoreDevinWireModel('grok-4-6', 'low')).toBe('grok-4-6-low');
    expect(restoreDevinWireModel('grok-4-6-high', 'low')).toBe('grok-4-6-low');
    expect(restoreDevinWireModel('grok-4-6-high', 'xhigh')).toBe('grok-4-6-xhigh');
    expect(restoreDevinWireModel('claude-opus-5-medium', 'high')).toBe('claude-opus-5-high');
    expect(restoreDevinWireModel('swe-1-6-fast', 'high')).toBe('swe-1-6-fast');
    expect(restoreDevinWireModel('swe-2', 'low')).toBe('swe-2-medium');
    expect(restoreDevinWireModel('swe-2-high', 'low')).toBe('swe-2-medium');
    expect(restoreDevinWireModel('swe-2[effort=low]')).toBe('swe-2-medium');
    expect(restoreDevinWireModel('gpt-5-6-sol', 'high')).toBe('gpt-5-6-sol-high');
  });

  it('snaps Devin efforts onto variants each family actually accepts', () => {
    // Bare ids these families reject get the default variant.
    expect(restoreDevinWireModel('claude-sonnet-5')).toBe('claude-sonnet-5-medium');
    expect(restoreDevinWireModel('grok-4-5')).toBe('grok-4-5-high');
    expect(restoreDevinWireModel('deepseek-v4-pro')).toBe('deepseek-v4-pro-high');
    expect(restoreDevinWireModel('swe-1-7')).toBe('swe-1-7-medium');
    // Requested efforts pass through when the family accepts them.
    expect(restoreDevinWireModel('claude-sonnet-5', 'xhigh')).toBe('claude-sonnet-5-xhigh');
    expect(restoreDevinWireModel('claude-sonnet-5', 'ultra')).toBe('claude-sonnet-5-max');
    expect(restoreDevinWireModel('kimi-k3', 'low')).toBe('kimi-k3-low');
    // Unsupported requests snap to the nearest accepted variant.
    expect(restoreDevinWireModel('grok-4-5', 'max')).toBe('grok-4-5-high');
    expect(restoreDevinWireModel('deepseek-v4-pro', 'medium')).toBe('deepseek-v4-pro-high');
    expect(restoreDevinWireModel('inkling', 'medium')).toBe('inkling-high');
    // Bare-only families drop the effort and send the id verbatim.
    expect(restoreDevinWireModel('kimi-k2-6', 'high')).toBe('kimi-k2-6');
    expect(restoreDevinWireModel('glm-5-2', 'low')).toBe('glm-5-2');
    expect(restoreDevinWireModel('opus-4-7-review', 'high')).toBe('opus-4-7-review');
  });

  it('maps Devin private enum aliases onto MODEL_* wire ids', () => {
    // CPA specialDevinAliases — private enums opaque to variant resolution.
    expect(restoreDevinWireModel('claude-sonnet-4-5')).toBe('MODEL_PRIVATE_2');
    expect(restoreDevinWireModel('claude-sonnet-4-5', 'none')).toBe('MODEL_PRIVATE_2');
    expect(restoreDevinWireModel('claude-sonnet-4-5', 'high')).toBe('MODEL_PRIVATE_3');
    expect(restoreDevinWireModel('claude-sonnet-4-5-high')).toBe('MODEL_PRIVATE_3');
    expect(restoreDevinWireModel('claude-sonnet-4-5-20241022')).toBe('MODEL_PRIVATE_2');
    expect(restoreDevinWireModel('claude-haiku-4-5')).toBe('MODEL_PRIVATE_11');
    expect(restoreDevinWireModel('gpt-4-1')).toBe('MODEL_CHAT_GPT_4_1_2025_04_14');
  });
});

describe('Z.AI model ranking (flagship first)', () => {
  it('ranks newer GLM ids above older ones', () => {
    expect(rankZaiModelId('glm-5.2')).toBeGreaterThan(rankZaiModelId('glm-5.1'));
    expect(rankZaiModelId('glm-5.1')).toBeGreaterThan(rankZaiModelId('glm-5'));
    expect(rankZaiModelId('glm-5')).toBeGreaterThan(rankZaiModelId('glm-5-turbo'));
    expect(rankZaiModelId('glm-5-turbo')).toBeGreaterThan(rankZaiModelId('glm-4.7'));
    expect(rankZaiModelId('glm-4.5')).toBeGreaterThan(rankZaiModelId('glm-4.5-air'));
    expect(rankZaiModelId('glm-5.2')).toBeGreaterThan(rankZaiModelId('glm-5.2[1m]'));
  });

  it('sorts API oldest-first order into flagship-first for Claude slots', () => {
    // Live Z.AI /models order (oldest first) — first 4 would hide 5.1/5.2 without sort.
    const apiOrder = [
      'glm-4.5', 'glm-4.5-air', 'glm-4.6', 'glm-4.7',
      'glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5.2',
    ].map((id) => ({ id, model: id }));
    const sorted = sortZaiChoices(apiOrder).map((c) => c.id);
    expect(sorted.slice(0, 4)).toEqual(['glm-5.2', 'glm-5.1', 'glm-5', 'glm-5-turbo']);
    expect(sorted[sorted.length - 1]).toBe('glm-4.5-air');
  });
});

describe('refreshBackendChoices — remote Z.AI API', () => {
  it('loads models and sorts flagship first (not API order)', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({
        object: 'list',
        data: [
          { id: 'glm-4.5' },
          { id: 'glm-4.5-air' },
          { id: 'glm-4.6' },
          { id: 'glm-4.7' },
          { id: 'glm-5' },
          { id: 'glm-5-turbo' },
          { id: 'glm-5.1' },
          { id: 'glm-5.2' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    ) as any;

    const c = await refreshBackendChoices('zai', { credential: 'sk-test', fetchImpl });
    expect(c.map((x) => x.id).slice(0, 4)).toEqual([
      'glm-5.2', 'glm-5.1', 'glm-5', 'glm-5-turbo',
    ]);
    // glm-5.x thinking models get effort: high (except air-like names)
    expect(c[0]).toEqual({ id: 'glm-5.2', model: 'glm-5.2', effort: 'high' });
    expect(backendChoices('zai').map((x) => x.id)[0]).toBe('glm-5.2');
  });
});

describe('refreshBackendChoices — Antigravity Code Assist (OAuth)', () => {
  const cred = JSON.stringify({
    token: { access_token: 'ya29.t', refresh_token: 'rt', expiry: '2099-01-01' },
  });

  it('loads models from fetchAvailableModels, filters internal, recommended first', async () => {
    const fetchImpl = (async (url: string, init?: any) => {
      if (String(url).includes('loadCodeAssist')) {
        return new Response(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers' }), { status: 200 });
      }
      if (String(url).includes('fetchAvailableModels')) {
        expect(JSON.parse(init.body)).toEqual({ project: 'aicode-consumers' });
        expect(init.headers['User-Agent']).toMatch(/^antigravity\//);
        expect(init.headers.Authorization).toBe('Bearer ya29.t');
        return new Response(JSON.stringify({
          models: {
            'chat_20706': { displayName: 'internal', isInternal: true },
            'tab_x': { displayName: 'tab' },
            'gemini-2.5-flash': { displayName: 'Gemini 2.5 Flash', maxTokens: 1048576, recommended: true },
            'gemini-3.1-pro-high': { displayName: 'Gemini 3.1 Pro', maxTokens: 1048576, recommended: true },
            'gemini-2.5-pro': { displayName: 'Gemini 2.5 Pro', maxTokens: 1048576 },
          },
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const c = await refreshBackendChoices('agy', { credential: cred, fetchImpl });
    const ids = c.map((x) => x.id);
    expect(ids).toContain('gemini-2.5-pro');
    expect(ids).not.toContain('chat_20706');
    expect(ids).not.toContain('tab_x');
    // Recommended first; `-high` variants win the collapsed row for their base.
    expect(ids[0]).toBe('gemini-3.1-pro');
    const pro = c.find((x) => x.id === 'gemini-3.1-pro')!;
    expect(pro.model).toBe('gemini-3.1-pro-high');
    const g25 = c.find((x) => x.id === 'gemini-2.5-pro')!;
    expect(g25.name).toBe('Gemini 2.5 Pro');
    expect(g25.contextWindow).toBe(1048576);
  });

  it('falls back to defaults when the OAuth model fetch fails', async () => {
    clearRemoteModelCache();
    const fetchImpl = (async (url: string) => {
      if (String(url).includes('loadCodeAssist')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response('denied', { status: 403 });
    }) as any;
    const c = await refreshBackendChoices('agy', { credential: cred, fetchImpl });
    expect(c.map((x) => x.id)).toContain('gemini-2.5-pro');
  });
});

describe('refreshBackendChoices — remote Grok API', () => {
  it('loads models from /v1/models and caches them for backendChoices', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({
        object: 'list',
        data: [
          {
            id: 'grok-4.5',
            model: 'grok-4.5',
            supports_reasoning_effort: true,
            reasoning_efforts: [
              { id: 'high', value: 'high', default: true },
              { id: 'low', value: 'low', default: false },
            ],
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    ) as any;

    // Without refresh, default is hardcoded grok-build.
    expect(backendChoices('grok').map((c) => c.id)).toEqual(['grok-build']);

    const c = await refreshBackendChoices('grok', {
      credential: JSON.stringify({ 'https://auth.x.ai::x': { key: 'tok' } }),
      fetchImpl,
    });
    expect(c.map((x) => x.id)).toEqual(['grok-4.5']);
    expect(backendChoices('grok').map((x) => x.id)).toEqual(['grok-4.5']);
    expect(resolveChoice('grok', 'grok-4.5-low')).toMatchObject({ id: 'grok-4.5', model: 'grok-4.5', effort: 'low' });
  });

  it('loads API-key accounts from api.x.ai/v1/models', async () => {
    let seen = '';
    const fetchImpl = (async (url: string) => {
      seen = String(url);
      return new Response(JSON.stringify({ data: [{ id: 'grok-3' }] }), { status: 200 });
    }) as any;
    const c = await refreshBackendChoices('grok', { credential: 'xai-test-key', fetchImpl });
    expect(seen).toBe('https://api.x.ai/v1/models');
    expect(c.map((x) => x.id)).toEqual(['grok-3']);
  });

  it('does not call the API when ASX_GROK_MODELS is set', async () => {
    process.env.ASX_GROK_MODELS = 'pinned-model';
    let calls = 0;
    const fetchImpl = (async () => { calls++; return new Response('nope', { status: 500 }); }) as any;
    const c = await refreshBackendChoices('grok', { credential: 'tok', fetchImpl });
    expect(c.map((x) => x.id)).toEqual(['pinned-model']);
    expect(calls).toBe(0);
  });

  it('falls back to defaults when fetch fails', async () => {
    isolatedCache();
    const fetchImpl = (async () => { throw new Error('network down'); }) as any;
    const c = await refreshBackendChoices('grok', { credential: 'tok', fetchImpl });
    expect(c.map((x) => x.id)).toEqual(['grok-build']);
  });
});

describe('refreshBackendChoices — remote Devin API', () => {
  it('loads account model configs and caches them', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      clientModelConfigs: [
        { label: 'Sonnet', modelOrAlias: { model: 'claude-sonnet-5-medium' } },
        { label: 'Dead', modelOrAlias: { model: 'adaptive' } },
        { label: 'Legacy', modelOrAlias: { model: 'MODEL_PRIVATE_2' } },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as any;
    const c = await refreshBackendChoices('devin', {
      credential: 'windsurf_api_key = "devin-key"',
      fetchImpl,
      readTeamSettings: () => null,
    });
    // 'adaptive' is dead upstream (every variant is permission_denied) — filtered.
    expect(c.map((x) => x.id)).toEqual(['claude-sonnet-5']);
    expect(c[0]).toMatchObject({ id: 'claude-sonnet-5', model: 'claude-sonnet-5-medium', name: 'Sonnet' });
    expect(c[0].efforts).toEqual(['medium', 'high', 'low', 'xhigh', 'max']);
    expect(backendChoices('devin').map((x) => x.id)).toEqual(['claude-sonnet-5']);
  });

  it('falls back to defaults when the API rejects the session', async () => {
    isolatedCache();
    const fetchImpl = (async () => new Response('{}', { status: 403 })) as any;
    const c = await refreshBackendChoices('devin', {
      credential: 'windsurf_api_key = "devin-key"',
      fetchImpl,
      readTeamSettings: () => null,
    });
    expect(c[0].id).toBe('swe-2');
  });
});

describe('refreshBackendChoices — remote Cursor API', () => {
  it('defaults to base cursor models (effort rides the request)', () => {
    expect(backendChoices('cursor').map((c) => c.id)).toEqual([
      'composer-2.5',
      'claude-opus-4-8',
      'claude-sonnet-4-6',
      'gpt-5-mini',
    ]);
  });

  it('harvests model ids from an undocumented payload and collapses variants', () => {
    expect(
      cursorModelsToChoices({ models: [{ model: 'composer-2.5' }, { name: 'gpt-5-mini' }, { name: 'claude-opus-5-high' }], noise: [1, true, 'xy'] }).map((c) => c.id),
    ).toEqual(['composer-2.5', 'gpt-5-mini', 'claude-opus-5']);
  });

  it('collects accepted efforts per base from variant slugs', () => {
    const choices = cursorModelsToChoices({
      models: [
        { name: 'grok-4.6-low-fast' },
        { name: 'grok-4.6-high' },
        { name: 'grok-4.6-xhigh' },
        { name: 'composer-2.5' },
      ],
    });
    const grok = choices.find((c) => c.id === 'grok-4.6');
    expect([...(grok?.efforts || [])].sort()).toEqual(['high', 'low', 'xhigh']);
    expect(choices.find((c) => c.id === 'composer-2.5')?.efforts).toBeUndefined();
  });

  it('loads models from AvailableModels and caches them', async () => {
    const fetchImpl = jsonFetch({ available: [{ id: 'composer-9' }] });
    const c = await refreshBackendChoices('cursor', {
      credential: JSON.stringify({ accessToken: 'jwt' }),
      fetchImpl,
    });
    expect(c.map((x) => x.id)).toEqual(['composer-9']);
    expect(backendChoices('cursor').map((x) => x.id)).toEqual(['composer-9']);
  });

  it('falls back to defaults when fetch fails', async () => {
    isolatedCache();
    const fetchImpl = (async () => { throw new Error('network down'); }) as any;
    const c = await refreshBackendChoices('cursor', {
      credential: JSON.stringify({ accessToken: 'jwt' }),
      fetchImpl,
    });
    expect(c.map((x) => x.id)).toEqual([
      'composer-2.5',
      'claude-opus-4-8',
      'claude-sonnet-4-6',
      'gpt-5-mini',
    ]);
  });
});

function jsonFetch(body: unknown, status = 200) {
  return (async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  ) as any;
}

describe('refreshBackendChoices — Claude / Codex / Grok / ZAI cache', () => {
  it('parses Claude models API, caches, updates on second refresh, pin skips fetch, failure keeps previous', async () => {
    isolatedCache();
    const first = jsonFetch({
      data: [
        { id: 'claude-opus-4-8', display_name: 'Opus' },
        { id: 'claude-sonnet-4-6', display_name: 'Sonnet' },
      ],
    });
    const parsed = claudeModelsToChoices({
      data: [{ id: 'claude-opus-4-8' }, { id: 'claude-sonnet-4-6' }],
    });
    expect(parsed.map((c) => c.id)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);

    const c1 = await refreshBackendChoices('claude', {
      credential: JSON.stringify({ claudeAiOauth: { accessToken: 'atok' } }),
      fetchImpl: first,
    });
    expect(c1.map((x) => x.id)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
    expect(backendChoices('claude').map((x) => x.id)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
    expect(fs.existsSync(modelCacheFilePath())).toBe(true);

    clearRemoteModelCache();
    expect(backendChoices('claude').map((x) => x.id)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);

    const second = jsonFetch({ data: [{ id: 'claude-haiku-4-5' }] });
    const c2 = await refreshBackendChoices('claude', {
      credential: JSON.stringify({ claudeAiOauth: { accessToken: 'atok' } }),
      fetchImpl: second,
    });
    expect(c2.map((x) => x.id)).toEqual(['claude-haiku-4-5']);
    expect(backendChoices('claude').map((x) => x.id)).toEqual(['claude-haiku-4-5']);

    let calls = 0;
    process.env.ASX_CLAUDE_MODELS = 'pinned-claude';
    const pinned = await refreshBackendChoices('claude', {
      credential: 'atok',
      fetchImpl: (async () => { calls++; return new Response('nope', { status: 500 }); }) as any,
    });
    expect(pinned.map((x) => x.id)).toEqual(['pinned-claude']);
    expect(calls).toBe(0);
    delete process.env.ASX_CLAUDE_MODELS;
    clearRemoteModelCache();

    const kept = await refreshBackendChoices('claude', {
      credential: JSON.stringify({ claudeAiOauth: { accessToken: 'atok' } }),
      fetchImpl: (async () => { throw new Error('network down'); }) as any,
    });
    expect(kept.map((x) => x.id)).toEqual(['claude-haiku-4-5']);
  });

  it('parses Codex models API and glm alias of zai, keeps previous cache on non-OK', async () => {
    isolatedCache();
    expect(codexModelsToChoices({
      models: { 'gpt-5.6-sol': { display_name: 'Sol' }, 'gpt-5.5': {} },
    }).map((c) => c.id)).toEqual(['gpt-5.6-sol', 'gpt-5.5']);

    const c1 = await refreshBackendChoices('codex', {
      credential: JSON.stringify({ tokens: { access_token: 'ctok', account_id: 'acct' } }),
      fetchImpl: jsonFetch({ data: [{ id: 'gpt-5.6-sol' }, { id: 'gpt-5.6-terra' }] }),
    });
    expect(c1.map((x) => x.id)).toEqual(['gpt-5.6-sol', 'gpt-5.6-terra']);
    expect(backendChoices('codex').map((x) => x.id)).toEqual(['gpt-5.6-sol', 'gpt-5.6-terra']);

    const c2 = await refreshBackendChoices('codex', {
      credential: JSON.stringify({ tokens: { access_token: 'ctok' } }),
      fetchImpl: jsonFetch({ data: [{ id: 'gpt-5.6-luna' }] }),
    });
    expect(c2.map((x) => x.id)).toEqual(['gpt-5.6-luna']);

    const failed = await refreshBackendChoices('codex', {
      credential: JSON.stringify({ tokens: { access_token: 'ctok' } }),
      fetchImpl: jsonFetch({ error: 'nope' }, 503),
    });
    expect(failed.map((x) => x.id)).toEqual(['gpt-5.6-luna']);

    process.env.ASX_CODEX_MODELS = 'pinned-codex';
    let calls = 0;
    const pin = await refreshBackendChoices('codex', {
      credential: 'ctok',
      fetchImpl: (async () => { calls++; return new Response('nope', { status: 500 }); }) as any,
    });
    expect(pin.map((x) => x.id)).toEqual(['pinned-codex']);
    expect(calls).toBe(0);
    delete process.env.ASX_CODEX_MODELS;

    const glm = await refreshBackendChoices('glm', {
      credential: 'sk-glm',
      fetchImpl: jsonFetch({ data: [{ id: 'glm-5.2' }, { id: 'glm-4.5-air' }] }),
    });
    expect(glm.map((x) => x.id)[0]).toBe('glm-5.2');
    expect(backendChoices('zai').map((x) => x.id)[0]).toBe('glm-5.2');
  });
});

describe('contextWindowForModelId', () => {
  it('resolves known upstream ids through normalization', () => {
    expect(contextWindowForModelId('gpt-5.6-sol')).toBe(272000);
    expect(contextWindowForModelId('gpt-5-6-sol-high-priority')).toBe(272000);
    expect(contextWindowForModelId('grok-4.5')).toBe(256000);
    expect(contextWindowForModelId('gemini-3-pro-high')).toBe(1000000);
    expect(contextWindowForModelId('kimi-k2-5-1m')).toBe(1000000);
    expect(contextWindowForModelId('kimi-k2-5[1m]')).toBe(1000000);
    expect(contextWindowForModelId('glm-4.5')).toBe(128000);
    expect(contextWindowForModelId('swe-2')).toBeUndefined();
    expect(contextWindowForModelId('p.devin SWE 2')).toBeUndefined();
    expect(contextWindowForModelId(undefined)).toBeUndefined();
  });
});
