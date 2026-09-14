import { describe, expect, it } from 'vitest';
import {
  defaultModelEnabled,
  isModelEnabled,
  modelReleasedAt,
  setModelEnabled,
} from './model-catalog.js';
import { defaultRoutePriority } from './route-priority.js';

const NOW = Date.parse('2026-09-15T00:00:00Z');

describe('model catalog age defaults', () => {
  it('treats a YYYYMMDD suffix as the release date', () => {
    expect(modelReleasedAt('claude-haiku-4.5-20251001')).toBe(Date.parse('2025-10-01T00:00:00Z'));
  });

  it('disables models released before the last 6 months', () => {
    expect(defaultModelEnabled('claude-sonnet-4.6', NOW)).toBe(false);
    expect(defaultModelEnabled('claude-opus-4.6', NOW)).toBe(false);
    expect(defaultModelEnabled('gpt-5.4', NOW)).toBe(false);
    expect(defaultModelEnabled('gpt-5.3-codex', NOW)).toBe(false);
    expect(defaultModelEnabled('gemini-3.1-pro', NOW)).toBe(false);
    expect(defaultModelEnabled('gemini-2.5-flash', NOW)).toBe(false);
    expect(defaultModelEnabled('glm-5', NOW)).toBe(false);
    expect(defaultModelEnabled('glm-4.5-air', NOW)).toBe(false);
    expect(defaultModelEnabled('claude-sonnet-4', NOW)).toBe(false);
  });

  it('keeps models released inside the last 6 months on', () => {
    expect(defaultModelEnabled('claude-opus-4.7', NOW)).toBe(true);
    expect(defaultModelEnabled('gpt-5.4-mini', NOW)).toBe(true);
    expect(defaultModelEnabled('gpt-5.6-sol', NOW)).toBe(true);
    expect(defaultModelEnabled('glm-5.2', NOW)).toBe(true);
    expect(defaultModelEnabled('gemini-3.5-flash', NOW)).toBe(true);
    expect(defaultModelEnabled('grok-4.5', NOW)).toBe(true);
    expect(defaultModelEnabled('unknown-future-model', NOW)).toBe(true);
  });

  it('lets an explicit catalog override win', () => {
    const policy = setModelEnabled(defaultRoutePriority(), 'claude-sonnet-4.6', true);
    expect(isModelEnabled(policy, 'claude-sonnet-4.6', NOW)).toBe(true);
    expect(isModelEnabled(setModelEnabled(policy, 'gpt-5.6-sol', false), 'gpt-5.6-sol', NOW)).toBe(false);
  });
});
