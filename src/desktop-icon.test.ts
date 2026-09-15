import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const iconPath = path.join(repoRoot, 'desktop/asx-menubar-icon.svg');
const titlePath = path.join(repoRoot, 'docs/assets/asx-title.svg');
const swiftPath = path.join(repoRoot, 'desktop/main.swift');

describe('menubar status icon', () => {
  it('ships a compact, font-independent switch mark with a matching embedded fallback', () => {
    const icon = fs.readFileSync(iconPath, 'utf8');
    const title = fs.readFileSync(titlePath, 'utf8');
    const swift = fs.readFileSync(swiftPath, 'utf8');
    const embedded = swift.match(/static let embeddedIconSVG = """\s*([\s\S]*?)\s*"""/)?.[1];

    expect(icon).not.toMatch(/<text\b|font-/);
    expect(embedded?.replace(/\s+/g, ' ').trim()).toBe(icon.replace(/\s+/g, ' ').trim());

    expect(icon).toMatch(/<svg\b/);
    expect(icon).toMatch(/\[asx\]|aria-label="\[asx\]"/);
    expect(icon).toContain('viewBox="0 0 18 18"');
    expect(icon).not.toBe(title);
    expect(icon).not.toMatch(/viewBox="0 0 2172 724"/);
    expect(icon).not.toMatch(/width="2172"/);
    expect(icon).not.toMatch(/height="724"/);
    expect(icon).not.toMatch(/multi-account switcher/);
    expect(title).toMatch(/viewBox="0 0 2172 724"/);
    expect(title).toContain('multi-account switcher for AI coding agents');

    const viewBox = icon.match(/viewBox="([^"]+)"/)?.[1];
    expect(viewBox).toBeTruthy();
    expect(viewBox).not.toBe('0 0 2172 724');
    const [, , w, h] = (viewBox as string).split(/\s+/).map(Number);
    expect(w).toBeLessThanOrEqual(22);
    expect(h).toBeLessThanOrEqual(22);
  });

  it('sets a status-item image in Swift and does not use the ⚡ ASX title', () => {
    const swift = fs.readFileSync(swiftPath, 'utf8');
    expect(swift).not.toContain('⚡ ASX');
    expect(swift).toMatch(/button\.image\s*=/);
    expect(swift).toContain('asx-menubar-icon.svg');
    expect(swift).toContain('isTemplate');
    expect(swift).toContain('NSStatusItem.squareLength');
    expect(swift).toContain('loadDashboard');
    expect(swift).toContain('__asxRefresh');
    expect(swift).toContain('isDashboardLoaded');
  });
});
