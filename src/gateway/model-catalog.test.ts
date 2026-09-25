import { describe, expect, it } from 'vitest';
import {
  defaultModelEnabled,
  isModelEnabled,
  latestPerFamily,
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

describe('model catalog latest-per-family default', () => {
  const CATALOG = [
    'claude-5-fable', 'claude-fable-5', 'claude-fable-5.1', 'claude-haiku-4.5-20251001',
    'claude-opus-4.8', 'claude-opus-5', 'claude-opus-5.5', 'claude-sonnet-4.6-thinking-1m', 'claude-sonnet-5',
    'composer-2.5', 'default', 'inkling', 'muse-spark-1.3', 'opus-4.7-review',
    'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash',
    'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.8-flash-tiered', 'gemini-pro-agent',
    'glm-5.2-1m', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx',
    'gpt-5.5-review', 'gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-oss-120b',
    'grok-4.6', 'grok-4.7', 'grok-4.7-build-fast',
    'kimi-k2.7-code', 'kimi-k3',
    'swe-1.7-lightning', 'swe-2', 'swe-check',
    'unknown-future-model',
  ];
  const latest = latestPerFamily(CATALOG);
  const on = CATALOG.filter((id) => isModelEnabled(undefined, id, NOW, latest));

  it('keeps only the newest release per family (and per Claude/DeepSeek line)', () => {
    expect(on).toEqual([
      'claude-fable-5.1', 'claude-opus-5.5', 'claude-sonnet-5',
      'muse-spark-1.3',
      'deepseek-v4-pro', 'deepseek-v4.1-flash',
      'gemini-3.8-flash', 'gemini-3.8-flash-tiered',
      'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx',
      'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-oss-120b',
      'grok-4.7', 'grok-4.7-build-fast',
      'kimi-k3',
      'swe-2',
      'unknown-future-model',
    ]);
  });

  it('rolls forward when a newer version appears', () => {
    const next = latestPerFamily([...CATALOG, 'gemini-3.9-flash']);
    expect(isModelEnabled(undefined, 'gemini-3.8-flash', NOW, next)).toBe(false);
    expect(isModelEnabled(undefined, 'gemini-3.9-flash', NOW, next)).toBe(true);
  });

  it('still lets an explicit catalog override win', () => {
    const policy = setModelEnabled(setModelEnabled(defaultRoutePriority(), 'gpt-5.6-sol', true), 'swe-2', false);
    expect(isModelEnabled(policy, 'gpt-5.6-sol', NOW, latest)).toBe(true);
    expect(isModelEnabled(policy, 'swe-2', NOW, latest)).toBe(false);
  });
});
