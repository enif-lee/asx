import { describe, it, expect } from 'vitest';
import { parseModelRoute, buildVirtualModelsFrom } from './models.js';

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

  it('unwraps claude-asx- before splitting account--model', () => {
    const r = parseModelRoute('claude-asx-personal.zai--glm-5.2');
    expect(r.accountName).toBe('personal.zai');
    expect(r.realModel).toBe('glm-5.2');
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
    expect(ids).toContain('personal.grok--grok-4.5');
    expect(ids).toContain('personal.zai--glm-5.2');
    expect(ids).toContain('personal.codex--gpt-5.6-sol');
    expect(ids.some((id) => /-(high|low|medium|xhigh)$/.test(id.split('--')[1] || ''))).toBe(false);

    const ordered = [
      ...models.filter((m) => m.accountName === 'personal.codex'),
      ...models.filter((m) => m.accountName !== 'personal.codex'),
    ].map((m) => m.id);
    expect(ordered[0]).toBe('personal.codex--gpt-5.6-sol');
    expect(ordered).toContain('personal.grok--grok-4.5');
    expect(ordered).toContain('personal.zai--glm-5.2');
  });
});
