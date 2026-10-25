import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDesktopLaunch } from './desktop-launcher.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function app(executable = 'Codex') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-desktop-test-'));
  dirs.push(dir);
  const contents = path.join(dir, 'Codex.app', 'Contents');
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>${executable}</string></dict></plist>`);
  const binary = path.join(contents, 'MacOS', 'Codex');
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return { dir, binary };
}

describe.skipIf(process.platform !== 'darwin')('desktop app process resolution', () => {
  it('runs the bundle executable directly with isolated app data and forwarded args', () => {
    const { dir, binary } = app();
    expect(resolveDesktopLaunch('codex', ['.'], '/tmp/session/app-data', { appDirs: [dir] }))
      .toEqual({ command: binary, args: ['--user-data-dir=/tmp/session/app-data', '.'] });
  });

  it('skips invalid bundle executables and continues searching', () => {
    const invalid = app('../Codex');
    const valid = app();
    expect(resolveDesktopLaunch('codex', [], '/tmp/session/app-data', { appDirs: [invalid.dir, valid.dir] }).command)
      .toBe(valid.binary);
    fs.chmodSync(valid.binary, 0o600);
    expect(() => resolveDesktopLaunch('codex', [], '/tmp/session/app-data', { appDirs: [valid.dir] }))
      .toThrow('Codex.app was not found');
  });
});

it('rejects unsupported frontends, platforms and overriding the session app data', () => {
  expect(() => resolveDesktopLaunch('claude', [], '/tmp/app-data')).toThrow('only Codex on macOS');
  expect(() => resolveDesktopLaunch('codex', [], '/tmp/app-data', { platform: 'linux' })).toThrow('only Codex on macOS');
  for (const args of [['--user-data-dir=/tmp/other'], ['--user-data-dir', '/tmp/other']]) {
    expect(() => resolveDesktopLaunch('codex', args, '/tmp/app-data', { platform: 'darwin' }))
      .toThrow('ASX manages --user-data-dir');
  }
});
