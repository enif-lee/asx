import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fakeConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-menubar-test-'));

vi.mock('../utils/platform.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../utils/platform.js')>();
  return { ...mod, isMac: () => true, getAsxConfigDir: () => fakeConfig };
});

import { isMenubarRunning, launchMenubar, menubarPidPath, stopMenubar } from './menubar.js';

describe('menubar lifecycle', () => {
  beforeEach(() => {
    try { fs.unlinkSync(menubarPidPath()); } catch {}
  });

  afterEach(() => {
    try { fs.unlinkSync(menubarPidPath()); } catch {}
    try { fs.rmSync(fakeConfig, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(fakeConfig, { recursive: true });
  });

  it('reports not running without a pid file', () => {
    expect(isMenubarRunning()).toBe(false);
  });

  it('cleans up stale pid files', () => {
    fs.writeFileSync(menubarPidPath(), '999999999');
    expect(isMenubarRunning()).toBe(false);
    expect(fs.existsSync(menubarPidPath())).toBe(false);
  });

  it('stopMenubar reports not-running without a live process', async () => {
    await expect(stopMenubar()).resolves.toEqual({ status: 'not-running' });
  });

  it('launchMenubar reports missing binary when not built', async () => {
    // launchMenubar resolves <distDir>/../desktop/asx-menubar
    const distDir = path.join(fakeConfig, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    const res = await launchMenubar(8080, distDir);
    expect(res.status).toBe('missing-binary');
  });

  it('launchMenubar detects an already-running process', async () => {
    const distDir = path.join(fakeConfig, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(menubarPidPath(), String(process.pid));
    const res = await launchMenubar(8080, distDir);
    expect(res).toEqual({ status: 'already-running', pid: process.pid });
  });
});
