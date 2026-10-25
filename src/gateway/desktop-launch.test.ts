import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveDesktopLaunch } from '../desktop-launcher.js';
import { launchWithGateway, planHostAgentLaunch } from './launch.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn: vi.fn(),
}));
vi.mock('../desktop-launcher.js', () => ({ resolveDesktopLaunch: vi.fn() }));
vi.mock('./daemon.js', () => ({ ensureGatewayRunning: async () => 'http://127.0.0.1:8080' }));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('desktop gateway launch', () => {
  it('inherits gateway secrets through env and keeps the launch alive until the app closes', async () => {
    const secret = 'test-desktop-session-secret';
    vi.stubEnv('VITEST', '');
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === 'POST'
        ? Response.json({ token: secret, session: { id: 'desktop-test-session' } })
        : new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(resolveDesktopLaunch).mockImplementation((_frontend, args, dir) => ({
      command: '/test/Codex.app/Contents/MacOS/Codex', args: [`--user-data-dir=${dir}`, ...args],
    }));
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    vi.mocked(spawn).mockReturnValue(child as any);
    const launch = launchWithGateway('personal.codex', 'codex', ['.'], { desktop: true });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    const [command, args, opts] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe('/test/Codex.app/Contents/MacOS/Codex');
    expect(args).toContain('.');
    expect(JSON.stringify(args)).not.toContain(secret);
    expect((opts as any).env.ASX_PROXY_API_KEY).toBe(secret);
    expect((opts as any).env.ASX_SESSION_TOKEN).toBe(secret);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    const userDataDir = String(args?.[0]).replace('--user-data-dir=', '');
    const tempDir = path.dirname(userDataDir);
    expect(fs.existsSync(tempDir)).toBe(true);
    let completed = false;
    void launch.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    child.emit('close', 0);
    await expect(launch).resolves.toBe(0);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/sessions/desktop-test-session',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it('cleans the scratch directory when desktop resolution fails', async () => {
    let tempDir = '';
    vi.mocked(resolveDesktopLaunch).mockImplementation((_frontend, _args, dir) => {
      tempDir = path.dirname(dir);
      throw new Error('No desktop app');
    });
    await expect(planHostAgentLaunch('personal.codex', 'codex', [], {
      desktop: true, gatewayUrl: 'http://127.0.0.1:8080',
    })).rejects.toThrow('No desktop app');
    expect(tempDir).not.toBe('');
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it('rejects CLI permission bypass for desktop launches', async () => {
    await expect(planHostAgentLaunch('personal.codex', 'codex', [], {
      desktop: true, bypass: true, gatewayUrl: 'http://127.0.0.1:8080',
    })).rejects.toThrow('--desktop cannot be combined with --bypass');
    expect(resolveDesktopLaunch).not.toHaveBeenCalled();
  });
});
