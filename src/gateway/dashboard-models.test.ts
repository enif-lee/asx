import { describe, expect, it } from 'vitest';
import { assignChipLabels, filterModelGroups, groupModelsByRealId, modelGroupMatchesQuery } from './dashboard-models.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRoutePriority } from './route-priority.js';

describe('groupModelsByRealId', () => {
  const entries = [
    { id: 'ef.codex GPT 5.6 Sol', owned_by: 'ef.codex', real_model: 'gpt-5.6-sol', display_name: 'ef.codex GPT 5.6 Sol', provider: 'codex' },
    { id: 'yano2413.agy GPT 5.6 Sol', owned_by: 'yano2413.agy', real_model: 'gpt-5.6-sol', display_name: 'yano2413.agy GPT 5.6 Sol', provider: 'agy' },
    { id: 'ed.codex GPT 5.6 Sol', owned_by: 'ed.codex', real_model: 'gpt-5.6-sol', display_name: 'ed.codex GPT 5.6 Sol', provider: 'codex' },
    { id: 'yano2413.zai GLM5.3', owned_by: 'yano2413.zai', real_model: 'glm-5.3', display_name: 'yano2413.zai GLM5.3', provider: 'zai' },
  ];

  it('groups by real_model and labels chips as provider, with extras disambiguated', () => {
    const groups = groupModelsByRealId(entries);
    const sol = groups.find((g) => g.modelId === 'gpt-5.6-sol');
    expect(sol?.label).toBe('GPT 5.6 Sol');
    expect(sol?.family).toBe('gpt');
    expect(sol?.accounts.map((a) => a.chipLabel)).toEqual(['agy', 'codex', 'codex: ef']);
    const glm = groups.find((g) => g.modelId === 'glm-5.3');
    expect(glm?.accounts.map((a) => a.chipLabel)).toEqual(['zai']);
  });

  it('maps GLM-5-3 onto glm-5.3 and prefers zai', () => {
    const groups = groupModelsByRealId([
      { id: 'enif.devin GLM 5.3 Max', owned_by: 'enif.devin', real_model: 'glm-5-3-max', provider: 'devin' },
      { id: 'yano2413.cursor GLM-5-3', owned_by: 'yano2413.cursor', real_model: 'GLM-5-3', provider: 'cursor' },
      { id: 'yano2413.zai GLM5.3', owned_by: 'yano2413.zai', real_model: 'glm-5.3', provider: 'zai' },
    ], defaultRoutePriority());
    expect(groups).toHaveLength(1);
    expect(groups[0].modelId).toBe('glm-5.3');
    expect(groups[0].label).toBe('GLM5.3');
    expect(groups[0].family).toBe('glm');
    expect(groups[0].accounts.map((a) => a.chipLabel)).toEqual(['zai', 'cursor', 'devin']);
    expect(groups[0].accounts[0].preferred).toBe(true);
    expect(groups[0].accounts[0].provider).toBe('zai');
  });

  it('folds Devin effort/priority ids into the base GPT model', () => {
    const groups = groupModelsByRealId([
      { id: 'enif.devin GPT 5.6 Sol High Priority', owned_by: 'enif.devin', real_model: 'gpt-5-6-sol-high-priority', provider: 'devin' },
      { id: 'enif.devin GPT 5.6 Sol Xhigh Priority', owned_by: 'enif.devin', real_model: 'gpt-5-6-sol-xhigh-priority', provider: 'devin' },
      { id: 'enif.devin GPT 5.6 Sol None Priority', owned_by: 'enif.devin', real_model: 'gpt-5-6-sol-none-priority', provider: 'devin' },
      { id: 'ed.codex GPT 5.6 Sol', owned_by: 'ed.codex', real_model: 'gpt-5.6-sol', provider: 'codex' },
    ], defaultRoutePriority());
    expect(groups).toHaveLength(1);
    expect(groups[0].modelId).toBe('gpt-5.6-sol');
    expect(groups[0].label).toBe('GPT 5.6 Sol');
    expect(groups[0].accounts.map((a) => a.chipLabel)).toEqual(['codex', 'devin']);
    expect(groups[0].accounts[0].preferred).toBe(true);
  });

  it('keeps GLM 5.2 1m distinct from GLM 5.2 and folds Devin effort-1m variants', () => {
    const groups = groupModelsByRealId([
      { id: 'yano2413.zai GLM5.2', owned_by: 'yano2413.zai', real_model: 'glm-5.2', provider: 'zai' },
      { id: 'yano2413.zai GLM5.2 1m', owned_by: 'yano2413.zai', real_model: 'glm-5.2[1m]', provider: 'zai' },
      { id: 'enif.devin GLM5 2 1m', owned_by: 'enif.devin', real_model: 'glm-5-2-1m', provider: 'devin' },
      { id: 'enif.devin GLM5 2 Max 1m', owned_by: 'enif.devin', real_model: 'glm-5-2-max-1m', provider: 'devin' },
    ], defaultRoutePriority());
    const byId = Object.fromEntries(groups.map((g) => [g.modelId, g]));
    expect(Object.keys(byId).sort()).toEqual(['glm-5.2', 'glm-5.2-1m']);
    expect(byId['glm-5.2'].accounts.map((a) => a.chipLabel)).toEqual(['zai']);
    expect(byId['glm-5.2-1m'].accounts.map((a) => a.chipLabel)).toEqual(['zai', 'devin']);
    expect(byId['glm-5.2'].accounts[0].preferred).toBe(true);
    expect(byId['glm-5.2-1m'].accounts[0].preferred).toBe(true);
  });

  it('prefers kimi for K-series models', () => {
    const groups = groupModelsByRealId([
      { id: 'yano2413.cursor Kimi K2.7', owned_by: 'yano2413.cursor', real_model: 'kimi-k2.7-code', provider: 'cursor' },
      { id: 'work.kimi Kimi K2.7', owned_by: 'work.kimi', real_model: 'kimi-k2.7-code', provider: 'kimi' },
    ], defaultRoutePriority());
    expect(groups[0].family).toBe('kimi');
    expect(groups[0].accounts.map((a) => a.chipLabel)).toEqual(['kimi', 'cursor']);
    expect(groups[0].accounts[0].preferred).toBe(true);
  });

  it('orders GPT backends with codex first when priority is on', () => {
    const groups = groupModelsByRealId(entries, defaultRoutePriority());
    const sol = groups.find((g) => g.modelId === 'gpt-5.6-sol');
    expect(sol?.accounts.map((a) => a.chipLabel)).toEqual(['codex', 'codex: ef', 'agy']);
    expect(sol?.accounts[0].preferred).toBe(true);
    expect(sol?.accounts[0].provider).toBe('codex');
    expect(sol?.accounts.filter((a) => a.preferred)).toHaveLength(1);
  });

  it('honors catalog overrides for the model-card toggle', () => {
    const off = groupModelsByRealId(entries, { ...defaultRoutePriority(), catalog: { 'gpt-5.6-sol': false } });
    expect(off.find((g) => g.modelId === 'gpt-5.6-sol')?.enabled).toBe(false);
    expect(off.find((g) => g.modelId === 'glm-5.3')?.enabled).toBeDefined();
  });

  it('does not mark a preferred chip when priority is off', () => {
    const groups = groupModelsByRealId(entries, { ...defaultRoutePriority(), enabled: false });
    const sol = groups.find((g) => g.modelId === 'gpt-5.6-sol');
    expect(sol?.accounts.every((a) => !a.preferred)).toBe(true);
    expect(sol?.accounts.map((a) => a.chipLabel)).toEqual(['agy', 'codex', 'codex: ef']);
  });

  it('sorts groups by label', () => {
    const groups = groupModelsByRealId([
      { id: 'b.codex Muse 1.3', owned_by: 'b.codex', real_model: 'muse-1.3', display_name: 'b.codex Muse 1.3', provider: 'codex' },
      { id: 'a.codex Adaptive', owned_by: 'a.codex', real_model: 'adaptive', display_name: 'a.codex Adaptive', provider: 'codex' },
    ]);
    expect(groups.map((g) => g.label)).toEqual(['Adaptive', 'Muse 1.3']);
  });

  it('orders Claude backends with claude first when priority is on', () => {
    const groups = groupModelsByRealId([
      { id: 'yano2413.cursor Claude Sonnet 4.6', owned_by: 'yano2413.cursor', real_model: 'claude-sonnet-4-6', provider: 'cursor' },
      { id: 'work.claude Claude Sonnet 4.6', owned_by: 'work.claude', real_model: 'claude-sonnet-4-6', provider: 'claude' },
      { id: 'enif.devin Claude Sonnet 4.6', owned_by: 'enif.devin', real_model: 'claude-sonnet-4-6', provider: 'devin' },
    ], defaultRoutePriority());
    expect(groups[0].family).toBe('claude');
    expect(groups[0].accounts.map((a) => a.chipLabel)).toEqual(['claude', 'cursor', 'devin']);
    expect(groups[0].accounts[0].preferred).toBe(true);
  });

  it('treats real_model case-insensitively as the same group', () => {
    const groups = groupModelsByRealId([
      { id: 'a.grok Grok 4.5', owned_by: 'a.grok', real_model: 'grok-4.5', provider: 'grok' },
      { id: 'b.cursor Grok 4.5', owned_by: 'b.cursor', real_model: 'Grok-4.5', provider: 'cursor' },
    ], defaultRoutePriority());
    expect(groups).toHaveLength(1);
    expect(groups[0].family).toBe('grok');
    expect(groups[0].accounts.map((a) => a.chipLabel)).toEqual(['grok', 'cursor']);
    expect(groups[0].accounts[0].preferred).toBe(true);
  });
});

describe('assignChipLabels', () => {
  it('keeps a lone provider as itself and qualifies extras in given order', () => {
    const chips = assignChipLabels([
      { accountName: 'personal.grok', virtualId: 'x', provider: 'grok' },
      { accountName: 'work.grok', virtualId: 'y', provider: 'grok' },
      { accountName: 'enif.devin', virtualId: 'z', provider: 'devin' },
    ]);
    expect(chips.map((c) => c.chipLabel)).toEqual(['grok', 'grok: work', 'devin']);
  });
});

describe('filterModelGroups', () => {
  const groups = groupModelsByRealId([
    { id: 'ed.codex GPT 5.6 Sol', owned_by: 'ed.codex', real_model: 'gpt-5.6-sol', provider: 'codex' },
    { id: 'yano2413.zai GLM5.3', owned_by: 'yano2413.zai', real_model: 'glm-5.3', provider: 'zai' },
    { id: 'enif.devin GLM5.3', owned_by: 'enif.devin', real_model: 'glm-5-3', provider: 'devin' },
    { id: 'yano2413.cursor Kimi K3', owned_by: 'yano2413.cursor', real_model: 'kimi-k3', provider: 'cursor' },
  ], defaultRoutePriority());

  it('matches spaced queries onto hyphen/dot ids and labels', () => {
    expect(filterModelGroups(groups, 'glm 5.3').map((g) => g.modelId)).toEqual(['glm-5.3']);
    expect(filterModelGroups(groups, 'GPT sol').map((g) => g.modelId)).toEqual(['gpt-5.6-sol']);
    expect(filterModelGroups(groups, 'zai').map((g) => g.modelId)).toEqual(['glm-5.3']);
    expect(filterModelGroups(groups, 'kimi').map((g) => g.family)).toEqual(['kimi']);
  });

  it('matches account names and returns all groups for an empty query', () => {
    expect(filterModelGroups(groups, 'ed.codex').map((g) => g.modelId)).toEqual(['gpt-5.6-sol']);
    expect(filterModelGroups(groups, '   ').map((g) => g.modelId).sort()).toEqual(
      ['glm-5.3', 'gpt-5.6-sol', 'kimi-k3'].sort(),
    );
    expect(filterModelGroups(groups, 'no-such-model')).toEqual([]);
    expect(modelGroupMatchesQuery(groups[0], '')).toBe(true);
  });
});

describe('dashboard models tab', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const app = fs.readFileSync(path.join(root, 'dashboard/src/App.tsx'), 'utf8');
  const api = fs.readFileSync(path.join(root, 'dashboard/src/lib/api.ts'), 'utf8');
  const card = fs.readFileSync(path.join(root, 'dashboard/src/components/ModelCard.tsx'), 'utf8');

  it('renders a model card with name, id, and account chips', () => {
    expect(card).toContain('model-card');
    expect(card).toContain('model-chips');
    expect(api).toContain('/api/model-groups');
    expect(app).toContain('Search models, accounts, providers');
    expect(app).toContain('model-search');
  });

  it('exposes backend-priority controls', () => {
    expect(app).toContain('prio-enabled');
    expect(api).toContain('/api/route-priority');
    expect(card).toContain('preferred');
    expect(card).toContain('model-enabled');
  });
});
