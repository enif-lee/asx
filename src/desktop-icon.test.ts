import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const titlePath = path.join(repoRoot, 'docs/assets/asx-title.svg');
const swiftPath = path.join(repoRoot, 'desktop/main.swift');

describe('menubar status icon', () => {
  it('keeps the docs title logo intact', () => {
    const title = fs.readFileSync(titlePath, 'utf8');

    expect(title).toMatch(/<svg\b/);
    expect(title).toMatch(/viewBox="0 0 2172 724"/);
    expect(title).toContain('multi-account switcher for AI coding agents');
  });

  it('renders account bars in Swift and does not use the ⚡ ASX title', () => {
    const swift = fs.readFileSync(swiftPath, 'utf8');
    expect(swift).not.toContain('⚡ ASX');
    expect(swift).toMatch(/button\.image\s*=/);
    // Bar mode: variable-length item, per-account rendering, asterisk fallback.
    expect(swift).toContain('NSStatusItem.variableLength');
    expect(swift).not.toContain('NSStatusItem.squareLength');
    expect(swift).toContain('asteriskImage');
    expect(swift).toContain('static func statusImage');
    expect(swift).toContain('providerColor');
    expect(swift).toContain('/api/usage?cached=1');
    expect(swift).toContain('isTemplate');
    expect(swift).toContain('loadDashboard');
    expect(swift).toContain('__asxRefresh');
    expect(swift).toContain('__asxSetIdleSeconds');
    expect(swift).toContain('__asxOnSystemWake');
    expect(swift).toContain('CGEventSource');
    expect(swift).toContain('userInitiatedAllowingIdleSystemSleep');
    expect(swift).toContain('didWakeNotification');
    expect(swift).toContain('isDashboardLoaded');
    // The old arrow mark is gone: no embedded SVG, no disk icon lookup.
    expect(swift).not.toContain('embeddedIconSVG');
    expect(swift).not.toContain('asx-menubar-icon.svg');
    expect(fs.existsSync(path.join(repoRoot, 'desktop/asx-menubar-icon.svg'))).toBe(false);
  });
});
