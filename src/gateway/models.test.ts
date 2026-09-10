import { describe, it, expect } from 'vitest';
import { parseModelRoute, buildVirtualModels } from './models.js';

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
});
