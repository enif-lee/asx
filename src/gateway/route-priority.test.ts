import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectFamily,
  defaultRoutePriority,
  loadRoutePriority,
  normalizeRoutePriority,
  preferProvider,
  reorderFamilyBackends,
  saveRoutePriority,
  toggleModelBackend,
} from './route-priority.js';

describe('detectFamily', () => {
  it('maps common model ids to routing families', () => {
    expect(detectFamily('gpt-5.6-sol')).toBe('gpt');
    expect(detectFamily('o3-mini')).toBe('gpt');
    expect(detectFamily('claude-sonnet-4-6')).toBe('claude');
    expect(detectFamily('claude-opus-4.8')).toBe('claude');
    expect(detectFamily('grok-4.5')).toBe('grok');
    expect(detectFamily('swe-2-high')).toBe('swe');
    expect(detectFamily('muse-1.3')).toBe('cursor');
    expect(detectFamily('composer-2.5')).toBe('cursor');
    expect(detectFamily('glm-5.3')).toBe('glm');
    expect(detectFamily('kimi-k2.7-code')).toBe('kimi');
    expect(detectFamily('kimi-k2-6')).toBe('kimi');
    expect(detectFamily('kimi-k2.6')).toBe('kimi');
    expect(detectFamily('kimi k3')).toBe('kimi');
    expect(detectFamily('gemini-2.5-pro')).toBe('gemini');
  });
});

describe('route priority policy', () => {
  it('defaults GPT to codex, Claude to claude, Grok to grok then cursor', () => {
    const p = defaultRoutePriority();
    expect(p.enabled).toBe(true);
    expect(p.families.gpt.backends.map((b) => b.id)).toEqual(['codex', 'cursor', 'devin', 'agy']);
    expect(p.families.claude.backends[0]).toEqual({ id: 'claude', enabled: true });
    expect(p.families.grok.backends.map((b) => b.id).slice(0, 2)).toEqual(['grok', 'cursor']);
    expect(p.families.swe.backends[0].id).toBe('devin');
    expect(p.families.cursor.backends[0].id).toBe('cursor');
    expect(p.families.glm.backends[0].id).toBe('zai');
    expect(p.families.kimi.backends[0].id).toBe('kimi');
  });

  it('fills kimi defaults when a saved policy predates that family', () => {
    const p = normalizeRoutePriority({
      enabled: true,
      families: { glm: { enabled: true, backends: [{ id: 'cursor' }, { id: 'zai' }] } },
    });
    expect(p.families.kimi.backends[0].id).toBe('kimi');
    expect(p.families.glm.backends.map((b) => b.id)).toEqual(['cursor', 'zai', 'devin']);
  });

  it('keeps disabled backends when merging saved policy', () => {
    const p = normalizeRoutePriority({
      enabled: false,
      families: { gpt: { enabled: true, backends: [{ id: 'cursor', enabled: false }, 'codex'] } },
    });
    expect(p.enabled).toBe(false);
    expect(p.families.gpt.backends[0]).toEqual({ id: 'cursor', enabled: false });
    expect(p.families.gpt.backends.map((b) => b.id)).toContain('devin');
  });

  it('preferProvider pins a backend first on that model', () => {
    const p = preferProvider(defaultRoutePriority(), 'gpt-5.6-sol', 'cursor');
    expect(p.models['gpt-5.6-sol'].backends[0]).toEqual({ id: 'cursor', enabled: true });
    expect(p.families.gpt.backends[0].id).toBe('codex');
  });

  it('toggleModelBackend flips that provider on the model and turns routing on', () => {
    const off = { ...defaultRoutePriority(), enabled: false };
    const p = toggleModelBackend(off, 'gpt-5.6-sol', 'cursor');
    expect(p.enabled).toBe(true);
    expect(p.models['gpt-5.6-sol'].backends.find((b) => b.id === 'cursor')?.enabled).toBe(false);
    const back = toggleModelBackend(p, 'gpt-5.6-sol', 'cursor');
    expect(back.models['gpt-5.6-sol'].backends.find((b) => b.id === 'cursor')?.enabled).toBe(true);
  });

  it('reorderFamilyBackends moves a backend by index', () => {
    const p = reorderFamilyBackends(defaultRoutePriority(), 'gpt', 0, 2);
    expect(p.families.gpt.backends.map((b) => b.id)).toEqual(['cursor', 'devin', 'codex', 'agy']);
  });
});

describe('route-priority persist', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it('round-trips through a config file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-prio-'));
    dirs.push(dir);
    const file = path.join(dir, 'route-priority.json');
    const saved = saveRoutePriority({
      ...defaultRoutePriority(),
      enabled: false,
      families: {
        ...defaultRoutePriority().families,
        gpt: { enabled: true, backends: [{ id: 'cursor', enabled: true }, { id: 'codex', enabled: false }] },
      },
    }, file);
    const loaded = loadRoutePriority(file);
    expect(loaded.enabled).toBe(false);
    expect(loaded.families.gpt.backends[0].id).toBe('cursor');
    expect(loaded.families.gpt.backends.find((b) => b.id === 'codex')?.enabled).toBe(false);
    expect(saved.families.claude.backends[0].id).toBe('claude');
  });

  it('round-trips catalog visibility overrides', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-prio-'));
    dirs.push(dir);
    const file = path.join(dir, 'route-priority.json');
    saveRoutePriority({
      ...defaultRoutePriority(),
      catalog: { 'Claude-Sonnet-4.6': true, 'gpt-5.6-sol': false },
    }, file);
    const loaded = loadRoutePriority(file);
    expect(loaded.catalog).toEqual({ 'claude-sonnet-4.6': true, 'gpt-5.6-sol': false });
  });
});
