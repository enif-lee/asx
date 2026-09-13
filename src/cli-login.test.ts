import { describe, expect, it } from 'vitest';
import { resolveLoginRoute, vaultLoginCommand } from './cli.js';

describe('resolveLoginRoute', () => {
  it('defaults to the vault container', () => {
    expect(resolveLoginRoute('claude', {})).toEqual({ target: 'vault', username: undefined });
    expect(resolveLoginRoute('cursor', {})).toEqual({ target: 'vault', username: undefined });
    expect(resolveLoginRoute('devin', {})).toEqual({ target: 'vault', username: undefined });
  });

  it('passes an explicit vault username through', () => {
    expect(resolveLoginRoute('codex', { vault: 'work' })).toEqual({ target: 'vault', username: 'work' });
    expect(resolveLoginRoute('codex', { vault: true })).toEqual({ target: 'vault', username: undefined });
  });

  it('honors --host and rejects conflicts', () => {
    expect(resolveLoginRoute('claude', { host: true })).toEqual({ target: 'host' });
    expect(resolveLoginRoute('claude', { host: true, vault: true })).toMatchObject({ error: expect.stringContaining('--host') });
  });

  it('keeps paste/key flows on the host', () => {
    expect(resolveLoginRoute('zai', {})).toMatchObject({ target: 'host' });
    expect(resolveLoginRoute('zai', { vault: true })).toMatchObject({ target: 'host' });
    expect(resolveLoginRoute('claude', { longLived: true })).toMatchObject({ target: 'host' });
  });
});

describe('vaultLoginCommand', () => {
  it('maps providers to container login argv', () => {
    expect(vaultLoginCommand('claude')).toMatchObject({ cmd: ['claude', 'auth', 'login'] });
    expect(vaultLoginCommand('codex')).toMatchObject({ cmd: ['codex', 'login'] });
    expect(vaultLoginCommand('grok')).toMatchObject({ cmd: ['grok', 'login'] });
    expect(vaultLoginCommand('cursor').cmd).toEqual(['cursor-agent', 'login']);
    expect(vaultLoginCommand('cursor').hint).toMatch(/host browser/);
    expect(vaultLoginCommand('cursor').env?.NO_OPEN_BROWSER).toBe('1');
    expect(vaultLoginCommand('devin')).toMatchObject({ cmd: ['devin', 'auth', 'login'] });
  });

  it('drives TUI-only providers with an exit hint', () => {
    expect(vaultLoginCommand('pi')).toMatchObject({ cmd: ['pi'] });
    expect(vaultLoginCommand('pi').hint).toMatch(/\/login/);
    expect(vaultLoginCommand('agy')).toMatchObject({ cmd: ['agy'] });
    expect(vaultLoginCommand('agy').hint).toMatch(/quit/);
  });
});
