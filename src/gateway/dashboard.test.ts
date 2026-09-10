import { describe, it, expect } from 'vitest';
import { generateDashboardHtml } from './dashboard-html.js';

describe('generateDashboardHtml', () => {
  const html = generateDashboardHtml(8080);

  it('includes a 1–3px thin per-account usage bar track/fill', () => {
    expect(html).toContain('usage-bar-track');
    expect(html).toContain('usage-bar-fill');
    expect(html).toMatch(/\.usage-bar-track\s*\{[^}]*height:\s*2px/);
    expect(html).toMatch(/\.usage-bar-fill\s*\{[^}]*height:\s*2px/);
  });

  it('keeps chrome, stats, and usage fills achromatic (no saturated brand hues)', () => {
    expect(html).not.toMatch(/indigo/i);
    expect(html).not.toMatch(/emerald/i);
    expect(html).not.toMatch(/purple/i);
    expect(html).not.toMatch(/\bbrand\b/i);
    expect(html).toContain('#8a8a8a');
    expect(html).toContain('#111111');
  });

  it('exposes reset and depletion/pace slots in the template', () => {
    expect(html).toContain('usage-reset');
    expect(html).toContain('usage-pace');
    expect(html).toContain('account-row-template');
    expect(html).toContain('ASX Gateway');
    expect(html).toContain('Accounts &amp; Vault');
    expect(html).toContain('gw-status');
    expect(html).toContain('/healthz');
  });
});
