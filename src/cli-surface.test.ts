import { describe, it, expect } from 'vitest';
import { createAsxProgram } from './cli.js';
import {
  HARNESS_IDS,
  REMOVED_COMMANDS,
  isHarnessId,
  listProgramCommandNames,
  resolveHarnessId,
  shouldRewriteAccountArgv,
} from './cli-surface.js';

describe('asx CLI surface', () => {
  const names = listProgramCommandNames(createAsxProgram());

  it('does not register exec/e, proxy, sharing, or refresh', () => {
    for (const gone of REMOVED_COMMANDS) {
      expect(names).not.toContain(gone);
    }
  });

  it('does not rewrite stored account names into the removed exec command', () => {
    expect(shouldRewriteAccountArgv('personal.codex', true)).toBe(false);
    expect(shouldRewriteAccountArgv('claude', false)).toBe(false);
  });

  it('registers asx [harness] commands for host launch', () => {
    for (const h of HARNESS_IDS) {
      expect(isHarnessId(h)).toBe(true);
      expect(names).toContain(h);
    }
    expect(resolveHarnessId('gemini')).toBe('agy');
    expect(names).toContain('start');
    expect(names).toContain('stop');
    expect(names).toContain('status');
  });
});
