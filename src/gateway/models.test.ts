import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseModelRoute,
  splitModelDecoration,
  buildVirtualModelsFrom,
  refreshAndBuildVirtualModels,
  humanModelName,
  presentedModelLabel,
  sortVirtualModelsByLabel,
  visibleVirtualModels,
} from './models.js';
import { defaultRoutePriority } from './route-priority.js';
import { clearRemoteModelCache } from '../proxy/models.js';

describe('Virtual Models Routing & Parsing', () => {
  it('correctly parses composite account--model ID', () => {
    const r1 = parseModelRoute('work.codex--gpt-5.6-sol');
    expect(r1.accountName).toBe('work.codex');
    expect(r1.realModel).toBe('gpt-5.6-sol');

    const r2 = parseModelRoute('personal.claude--claude-3-7-sonnet');
    expect(r2.accountName).toBe('personal.claude');
    expect(r2.realModel).toBe('claude-3-7-sonnet');
  });

  it('correctly falls back to header profile if raw model provided', () => {
    const r = parseModelRoute('gpt-4o', 'work.codex');
    expect(r.accountName).toBe('work.codex');
    expect(r.realModel).toBe('gpt-4o');
  });

  it('routes personal.codex virtual model ids to that account', () => {
    const r = parseModelRoute('personal.codex--gpt-5.6-sol');
    expect(r.accountName).toBe('personal.codex');
    expect(r.realModel).toBe('gpt-5.6-sol');
  });

  it('supports colon separator', () => {
    const r = parseModelRoute('alice:gemini-2.5-pro');
    expect(r.accountName).toBe('alice');
    expect(r.realModel).toBe('gemini-2.5-pro');
  });

  it('splits trailing effort and cursor brackets off presented ids', () => {
    expect(splitModelDecoration('p.devin Grok 4.6-high')).toEqual({
      base: 'p.devin Grok 4.6', decoration: '-high',
    });
    expect(splitModelDecoration('p.cursor Composer 2.5[effort=low]')).toEqual({
      base: 'p.cursor Composer 2.5', decoration: '[effort=low]',
    });
    expect(splitModelDecoration('p.devin SWE 1.6 Fast')).toEqual({
      base: 'p.devin SWE 1.6 Fast', decoration: '',
    });
  });

  it('unwraps claude-asx- before splitting account--model', () => {
    const r = parseModelRoute('claude-asx-personal.zai--glm-5.2');
    expect(r.accountName).toBe('personal.zai');
    expect(r.realModel).toBe('glm-5.2');
  });
});

describe('presented model labels', () => {
  it('humanizes common provider ids to short names', () => {
    expect(humanModelName('glm-5.3')).toBe('GLM5.3');
    expect(humanModelName('GLM-5-3')).toBe('GLM5.3');
    expect(humanModelName('glm-5-3')).toBe('GLM5.3');
    expect(humanModelName('glm-5.2[1m]')).toBe('GLM5.2 1m');
    expect(humanModelName('gpt-5-6-sol-high-priority')).toBe('GPT 5.6 Sol');
    expect(humanModelName('glm-5.2')).toBe('GLM5.2');
    expect(humanModelName('muse-1.3')).toBe('Muse 1.3');
    expect(humanModelName('gpt-5.6-sol')).toBe('GPT 5.6 Sol');
    expect(humanModelName('grok-4.5')).toBe('Grok 4.5');
    expect(presentedModelLabel('yano2413.zai', 'glm-5.3')).toBe('yano2413.zai GLM5.3');
    expect(presentedModelLabel('yano2413.cursor', 'muse-1.3')).toBe('yano2413.cursor Muse 1.3');
    expect(presentedModelLabel('ed.codex', 'gpt-5.6-sol')).toBe('ed.codex GPT 5.6 Sol');
  });

  it('uses $profile $name as the public id and still routes to account + real model', () => {
    const models = buildVirtualModelsFrom(
      [
        { name: 'yano2413.zai', provider: 'zai' },
        { name: 'yano2413.cursor', provider: 'cursor' },
        { name: 'ed.codex', provider: 'codex' },
      ],
      (provider) => {
        if (provider === 'zai') return [{ id: 'glm-5.3', name: 'GLM5.3' }];
        if (provider === 'cursor') return [{ id: 'muse-1.3', name: 'Muse 1.3' }];
        if (provider === 'codex') return [{ id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol' }];
        return [];
      },
    );
    const ids = models.map((m) => m.id);
    expect(ids).toEqual([
      'yano2413.zai GLM5.3',
      'yano2413.cursor Muse 1.3',
      'ed.codex GPT 5.6 Sol',
    ]);
    expect(ids.some((id) => id.includes('--'))).toBe(false);

    const sorted = sortVirtualModelsByLabel(models).map((m) => m.id);
    expect(sorted).toEqual([
      'ed.codex GPT 5.6 Sol',
      'yano2413.cursor Muse 1.3',
      'yano2413.zai GLM5.3',
    ]);
    expect([...sorted].sort((a, b) => a.localeCompare(b, 'en-US', { numeric: true, sensitivity: 'base' }))).toEqual(sorted);

    expect(parseModelRoute('yano2413.zai GLM5.3', undefined, models)).toMatchObject({
      accountName: 'yano2413.zai',
      realModel: 'glm-5.3',
    });
    expect(parseModelRoute('ed.codex GPT 5.6 Sol', undefined, models)).toMatchObject({
      accountName: 'ed.codex',
      realModel: 'gpt-5.6-sol',
    });
    expect(parseModelRoute('yano2413.zai--glm-5.3', undefined, models)).toMatchObject({
      accountName: 'yano2413.zai',
      realModel: 'glm-5.3',
    });
    expect(parseModelRoute('ed.codex GPT 5.6 Sol-high', undefined, models)).toMatchObject({
      accountName: 'ed.codex',
      realModel: 'gpt-5.6-sol-high',
    });
    expect(parseModelRoute('yano2413.cursor Muse 1.3[effort=low]', undefined, models)).toMatchObject({
      accountName: 'yano2413.cursor',
      realModel: 'muse-1.3[effort=low]',
    });
    expect(parseModelRoute('yano2413.zai-glm5.3', undefined, models)).toMatchObject({
      accountName: 'yano2413.zai',
      realModel: 'glm-5.3',
    });
    expect(parseModelRoute('ed.codex-gpt-5.6-sol', undefined, models)).toMatchObject({
      accountName: 'ed.codex',
      realModel: 'gpt-5.6-sol',
    });
    expect(parseModelRoute('gpt-5.6-sol', undefined, models)).toMatchObject({
      accountName: 'ed.codex',
      realModel: 'gpt-5.6-sol',
    });
  });

  it('preserves effort and context-window metadata on virtual models', () => {
    const models = buildVirtualModelsFrom(
      [{ name: 'p.devin', provider: 'devin' }],
      () => [{ id: 'swe-2', model: 'swe-2-high', efforts: ['low', 'medium', 'high'], contextWindow: 256000 }],
    );
    expect(models[0]).toMatchObject({
      id: 'p.devin SWE 2',
      realModel: 'swe-2',
      efforts: ['low', 'medium', 'high'],
      contextWindow: 256000,
    });
  });

  it('hides catalog-disabled models from the picker list', () => {
    const models = buildVirtualModelsFrom(
      [{ name: 'ed.codex', provider: 'codex' }],
      () => [{ id: 'gpt-5.6-sol' }, { id: 'gpt-5.2' }],
    );
    const visible = visibleVirtualModels(models, { ...defaultRoutePriority(), catalog: { 'gpt-5.2': false } });
    expect(visible.map((m) => m.realModel)).toEqual(['gpt-5.6-sol']);
  });
});

describe('virtual model union', () => {
  it('includes grok and glm ids and does not duplicate effort variants', () => {
    const models = buildVirtualModelsFrom(
      [
        { name: 'personal.codex', provider: 'codex' },
        { name: 'personal.grok', provider: 'grok' },
        { name: 'personal.zai', provider: 'zai' },
      ],
      (provider) => {
        if (provider === 'codex') return [{ id: 'gpt-5.6-sol' }, { id: 'gpt-5.6-terra' }];
        if (provider === 'grok') return [{ id: 'grok-4.5' }];
        if (provider === 'zai') return [{ id: 'glm-5.2' }];
        return [];
      },
    );
    const ids = models.map((m) => m.id);
    expect(ids).toContain('personal.grok Grok 4.5');
    expect(ids).toContain('personal.zai GLM5.2');
    expect(ids).toContain('personal.codex GPT 5.6 Sol');
    expect(ids.some((id) => /-(high|low|medium|xhigh)$/.test(id))).toBe(false);

    const ordered = [
      ...models.filter((m) => m.accountName === 'personal.codex'),
      ...models.filter((m) => m.accountName !== 'personal.codex'),
    ].map((m) => m.id);
    expect(ordered[0]).toBe('personal.codex GPT 5.6 Sol');
    expect(ordered).toContain('personal.grok Grok 4.5');
    expect(ordered).toContain('personal.zai GLM5.2');
  });

  it('does not expose frontend-only pi accounts as backend models', () => {
    const models = buildVirtualModelsFrom(
      [
        { name: 'personal', provider: 'pi' },
        { name: 'personal.grok', provider: 'grok' },
      ],
      (provider) => provider === 'pi'
        ? [{ id: 'asx-proxy' }]
        : [{ id: 'grok-4.5' }],
    );
    expect(models.map((m) => m.id)).toEqual(['personal.grok Grok 4.5']);
  });

  it('tries every account credential instead of stopping at the first provider failure', async () => {
    const prev = process.env.ASX_MODEL_CACHE;
    process.env.ASX_MODEL_CACHE = path.join(os.tmpdir(), `asx-gw-models-${Date.now()}.json`);
    clearRemoteModelCache();
    const seen: string[] = [];
    const models = await refreshAndBuildVirtualModels(
      [
        { name: 'expired.grok', provider: 'grok' },
        { name: 'live.grok', provider: 'grok' },
      ],
      {
        getCredential: async (_provider, name) => {
          seen.push(name);
          return name === 'live.grok' ? 'live-token' : 'expired-token';
        },
        fetchImpl: (async (_url: string, init?: RequestInit) =>
          new Response(JSON.stringify({
            object: 'list',
            data: [{ id: 'grok-live' }],
          }), { status: 200 })
        ) as any,
      },
    );
    expect(seen).toEqual(['expired.grok', 'live.grok']);
    expect(models.map((m) => m.id)).toContain('live.grok Grok Live');
    expect(models.map((m) => m.id)).toEqual(['expired.grok Grok Live', 'live.grok Grok Live']);
    clearRemoteModelCache();
    try { fs.rmSync(process.env.ASX_MODEL_CACHE, { force: true }); } catch {}
    if (prev === undefined) delete process.env.ASX_MODEL_CACHE;
    else process.env.ASX_MODEL_CACHE = prev;
  });

  it('refreshAndBuildVirtualModels uses live API lists for virtual ids', async () => {
    const prev = process.env.ASX_MODEL_CACHE;
    process.env.ASX_MODEL_CACHE = path.join(os.tmpdir(), `asx-gw-models-${Date.now()}.json`);
    clearRemoteModelCache();
    const models = await refreshAndBuildVirtualModels(
      [{ name: 'work.claude', provider: 'claude' }],
      {
        getCredential: async () => JSON.stringify({ claudeAiOauth: { accessToken: 't' } }),
        fetchImpl: (async () =>
          new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        ) as any,
      },
    );
    expect(models.map((m) => m.id)).toContain('work.claude Claude Sonnet 4.6');
    clearRemoteModelCache();
    try { fs.rmSync(process.env.ASX_MODEL_CACHE, { force: true }); } catch {}
    if (prev === undefined) delete process.env.ASX_MODEL_CACHE;
    else process.env.ASX_MODEL_CACHE = prev;
  });
});
