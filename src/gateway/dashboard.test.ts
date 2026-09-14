import { describe, it, expect } from 'vitest';
import { generateDashboardHtml } from './dashboard-html.js';

describe('generateDashboardHtml', () => {
  const html = generateDashboardHtml(8080);

  it('includes a 1–3px thin per-account usage bar track/fill', () => {
    expect(html).toContain('usage-bar-track');
    expect(html).toContain('usage-bar-fill');
    expect(html).toMatch(/\.usage-bar-track\s*\{[^}]*height:\s*3px/);
    expect(html).toMatch(/\.usage-bar-fill\s*\{[^}]*height:\s*3px/);
  });

  it('uses a primary color plus semantic ok/warn/danger for status', () => {
    expect(html).toContain('--primary: #3b82f6');
    expect(html).toContain('--ok: #22c55e');
    expect(html).toContain('--warn: #f59e0b');
    expect(html).toContain('--danger: #ef4444');
    expect(html).toContain('level-ok');
    expect(html).toContain('.status.off');
  });

  it('renders CLI-parity usage bars: level fill, elapsed shade, over-pace segment', () => {
    expect(html).toContain('usage-bar-elapsed');
    expect(html).toContain('usage-bar-over');
    expect(html).toContain('level-warn');
    expect(html).toContain('level-danger');
    expect(html).toContain('--usage-ok');
    expect(html).toContain('used ');
    expect(html).not.toContain('usage-bar-tick');
    expect(html).not.toContain('verdict-');
    expect(html).not.toContain('% left');
  });

  it('renders one CLI-parity bar block per quota window', () => {
    expect(html).toContain('window-block-template');
    expect(html).toContain('win-list');
    expect(html).toContain('win-label');
    expect(html).toContain('win-pct');
    expect(html).toContain('win-reset');
    expect(html).toContain('fillWindowBar');
  });

  it('has no per-account actions (chips and Sync buttons removed)', () => {
    expect(html).not.toContain('triggerRefresh');
    expect(html).not.toContain('No token');
    expect(html).not.toContain('chip off');
    expect(html).not.toContain("textContent = 'Sync'");
  });

  it('paints the gateway Online pill green', () => {
    expect(html).toMatch(/\.status\s*\{[^}]*color:\s*var\(--ok\)/);
    expect(html).toMatch(/\.status\.off\s*\{[^}]*color:\s*var\(--danger\)/);
    expect(html).toContain('gw-status');
  });

  it('exposes reset and depletion/pace slots in the template', () => {
    expect(html).toContain('win-reset');
    expect(html).toContain('usage-pace');
    expect(html).toContain('account-row-template');
    expect(html).toContain('ASX Gateway');
    expect(html).toContain('Accounts');
    expect(html).not.toContain('tab-btn-usage');
    expect(html).not.toContain('id="tab-usage"');
    expect(html).toContain('gw-status');
    expect(html).toContain('/healthz');
  });

  it('groups virtual models by real model id', () => {
    expect(html).toContain('model-card');
    expect(html).toContain('model-chips');
    expect(html).toContain('/api/model-groups');
    expect(html).toContain('Search models, accounts, providers');
  });

  it('shows account list and usage together without a separate Usage tab', () => {
    expect(html).not.toContain('id="tab-usage"');
    expect(html).not.toContain('id="tab-btn-usage"');
    expect(html).not.toContain("switchTab('usage')");
    expect(html).toContain('id="tab-accounts"');
    expect(html).toContain('usage-bar-track');
    expect(html).toContain('usage-bar-fill');
    expect(html).toContain('/api/usage');
  });
});
