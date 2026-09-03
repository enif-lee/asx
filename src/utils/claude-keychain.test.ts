import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  ClaudeKeychainError,
  getClaudeKeychainService,
  readClaudeKeychainCredential,
  writeClaudeKeychainCredential,
} from './claude-keychain.js';

const execFileSync = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  execFileSync,
}));

describe('Claude macOS Keychain service names', () => {
  it('matches Claude Code profile keychain hashing', () => {
    expect(getClaudeKeychainService()).toBe('Claude Code-credentials');
    expect(getClaudeKeychainService('/Users/diranged/.claude-profiles/work/config'))
      .toBe('Claude Code-credentials-6061db4b');
  });

  it('normalizes Unicode to NFC without changing the raw path shape', () => {
    const nfc = '/Users/한글/claude';
    const nfd = nfc.normalize('NFD');
    expect(getClaudeKeychainService(nfd)).toBe(getClaudeKeychainService(nfc));
    expect(getClaudeKeychainService('/tmp/claude/')).not.toBe(getClaudeKeychainService('/tmp/claude'));
  });
});

describe('Claude Keychain security wrapper', () => {
  afterEach(() => {
    execFileSync.mockReset();
    delete process.env.USER;
  });

  it('reads only the matching item with a bounded timeout', () => {
    process.env.USER = 'alice';
    execFileSync.mockReturnValueOnce('credential\n');
    expect(readClaudeKeychainCredential('Claude Code-credentials')).toBe('credential');
    const [cmd, args, options] = execFileSync.mock.calls[0];
    expect(cmd).toBe('/usr/bin/security');
    expect(args).toEqual(['find-generic-password', '-s', 'Claude Code-credentials', '-a', 'alice', '-w']);
    expect(options.timeout).toBe(5_000);
  });

  it('distinguishes an absent item from an unavailable Keychain', () => {
    const notFound = Object.assign(new Error('not found'), { status: 44 });
    execFileSync.mockImplementationOnce(() => { throw notFound; });
    expect(readClaudeKeychainCredential('svc')).toBeNull();

    const locked = Object.assign(new Error('locked'), { status: 51, stderr: 'locked' });
    execFileSync.mockImplementationOnce(() => { throw locked; });
    expect(() => readClaudeKeychainCredential('svc')).toThrow(ClaudeKeychainError);
  });

  it('writes credentials through security stdin without plaintext in argv', () => {
    process.env.USER = 'alice';
    execFileSync.mockReturnValueOnce('');
    writeClaudeKeychainCredential('Claude Code-credentials-abc', 'secret-value');
    const [cmd, args, options] = execFileSync.mock.calls[0];
    expect(cmd).toBe('/usr/bin/security');
    expect(args).toEqual(['-i']);
    expect(String(options.input)).toContain('add-generic-password -U');
    expect(String(options.input)).toContain('-X ' + Buffer.from('secret-value', 'utf8').toString('hex'));
    expect(JSON.stringify(options)).not.toContain('secret-value');
  });

  it('falls back to a hex argv payload when security stdin would overflow', () => {
    process.env.USER = 'alice';
    const large = 'x'.repeat(4_100);
    execFileSync.mockReturnValueOnce('');
    writeClaudeKeychainCredential('svc', large);
    const [cmd, args, options] = execFileSync.mock.calls[0];
    expect(cmd).toBe('/usr/bin/security');
    expect(args.slice(0, 3)).toEqual(['add-generic-password', '-U', '-a']);
    expect(args).toContain(Buffer.from(large, 'utf8').toString('hex'));
    expect(args).not.toContain(large);
    expect(options.input).toBeUndefined();
  });
});
