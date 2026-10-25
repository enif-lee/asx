import { describe, it, expect, vi } from 'vitest';
import { createAsxProgram } from './cli.js';
import { launchHarness } from './gateway/launch.js';
import {
  HARNESS_IDS,
  REMOVED_COMMANDS,
  isHarnessId,
  listProgramCommandNames,
  resolveHarnessId,
} from './cli-surface.js';

vi.mock('./gateway/launch.js', () => ({ launchHarness: vi.fn(async () => 0) }));

describe('asx CLI surface', () => {
  const names = listProgramCommandNames(createAsxProgram());

  it('does not register exec/e, proxy, sharing, refresh, or load', () => {
    for (const gone of REMOVED_COMMANDS) {
      expect(names).not.toContain(gone);
    }
  });

  it('binds list -v/-s on the list command and keeps --version off -v', () => {
    const program = createAsxProgram();
    const list = program.commands.find((c) => c.name() === 'list');
    expect(list).toBeDefined();
    const shorts = list!.options.map((o) => o.short);
    const longs = list!.options.map((o) => o.long);
    expect(shorts).toContain('-v');
    expect(shorts).toContain('-s');
    expect(longs).toContain('--vault');
    expect(longs).toContain('--system');
    expect(longs).toContain('--debug');
    // Usage bars moved to `asx usage`; `asx list` no longer takes --usage.
    expect(longs).not.toContain('--usage');
    const usage = program.commands.find((c) => c.name() === 'usage');
    expect(usage).toBeDefined();
    expect(usage!.commands.map((c) => c.name())).toEqual(expect.arrayContaining(['history', 'chart']));
    const version = program.options.find((o) => o.long === '--version');
    expect(version).toBeDefined();
    expect(version!.short).toBeFalsy();
  });

  it('routes login through the vault (no --vault flag, --vault-user instead)', () => {
    const program = createAsxProgram();
    const login = program.commands.find((c) => c.name() === 'login');
    expect(login).toBeDefined();
    const optNames = login!.options.map((o) => o.long);
    expect(optNames).toContain('--long-lived');
    expect(optNames).toContain('--vault-user');
    expect(optNames).not.toContain('--vault');
  });

  it('does not expose share-selection flags on list, login, or harness commands', () => {
    const program = createAsxProgram();
    const forbidden = new Set(['--isolated', '--shared', '--share', '--isolate', '--keep-context']);
    for (const cmd of program.commands) {
      for (const opt of cmd.options) {
        expect(forbidden.has(opt.long || '')).toBe(false);
        expect(forbidden.has(opt.short || '')).toBe(false);
      }
    }
    for (const opt of program.options) {
      expect(forbidden.has(opt.long || '')).toBe(false);
    }
  });

  it('registers asx [harness] commands for host launch', () => {
    for (const h of HARNESS_IDS) {
      expect(isHarnessId(h)).toBe(true);
      expect(names).toContain(h);
    }
    expect(resolveHarnessId('gemini')).toBe('agy');
    expect(resolveHarnessId('cursor-agent')).toBe('cursor');
    expect(names).toContain('cursor');
    expect(names).toContain('devin');
    expect(names).toContain('cursor-agent');
    expect(names).toContain('start');
    expect(names).toContain('stop');
    expect(names).toContain('restart');
    expect(names).toContain('status');
  });

  it.each([
    { args: ['--desktop', '.'], forwarded: ['.'], desktop: true },
    { args: ['--', '--desktop'], forwarded: ['--', '--desktop'], desktop: undefined },
  ])('handles the desktop flag and preserves literals after --: $args', async ({ args, forwarded, desktop }) => {
    const argv = process.argv;
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      process.argv = ['node', 'asx', 'codex', ...args];
      await createAsxProgram().parseAsync(process.argv);
      expect(launchHarness).toHaveBeenLastCalledWith('codex', forwarded, { bypass: undefined, desktop });
    } finally {
      process.argv = argv;
      exit.mockRestore();
      vi.mocked(launchHarness).mockClear();
    }
  });
});
