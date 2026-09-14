import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contentTypeFor, dashboardAssetPath, readDashboardIndex } from './dashboard-static.js';

describe('dashboard static shell', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  function fixture(html: string, extra?: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-dash-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'index.html'), html);
    if (extra) {
      fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
      for (const [name, body] of Object.entries(extra)) {
        fs.writeFileSync(path.join(dir, 'assets', name), body);
      }
    }
    return dir;
  }

  it('reads a React mount root from the shipped index', () => {
    const dir = fixture('<!doctype html><html><body><div id="root"></div><script type="module" src="/dashboard/assets/index.js"></script></body></html>');
    const html = readDashboardIndex(dir);
    expect(html).toContain('id="root"');
    expect(html).toContain('/dashboard/');
    expect(html).not.toContain('usage-bar-track');
    expect(html).not.toContain('generateDashboardHtml');
  });

  it('resolves hashed assets under /dashboard/assets', () => {
    const dir = fixture('<div id="root"></div>', { 'app.js': 'window.__ASX_DASH__=1' });
    const file = dashboardAssetPath('/dashboard/assets/app.js', dir);
    expect(file).toBeTruthy();
    expect(fs.readFileSync(file!, 'utf8')).toContain('__ASX_DASH__');
    expect(contentTypeFor(file!)).toContain('javascript');
    expect(dashboardAssetPath('/dashboard/assets/../index.html', dir)).toBeTruthy();
    expect(dashboardAssetPath('/dashboard/assets/../../secret', dir)).toBeNull();
  });
});
