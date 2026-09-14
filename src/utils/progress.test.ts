import { describe, expect, it } from 'vitest';
import { formatHarnessEnsureEvent } from './progress.js';

describe('formatHarnessEnsureEvent', () => {
  it('describes check, present, npm install, and failure', () => {
    expect(formatHarnessEnsureEvent({ type: 'check', id: 'claude', bin: 'claude' }))
      .toBe('Checking claude in the vault...');
    expect(formatHarnessEnsureEvent({
      type: 'present', id: 'claude', bin: 'claude', path: '/opt/asx-harnesses/bin/claude',
    })).toContain('/opt/asx-harnesses/bin/claude');
    expect(formatHarnessEnsureEvent({
      type: 'install', id: 'codex', bin: 'codex', method: 'npm', detail: '@openai/codex',
    })).toBe('Installing codex via npm: @openai/codex');
    expect(formatHarnessEnsureEvent({
      type: 'failed', id: 'grok', bin: 'grok', error: 'network',
    })).toContain('network');
  });
});
