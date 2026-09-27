import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dashSrc = path.join(root, 'dashboard/src');

function read(rel: string): string {
  return fs.readFileSync(path.join(dashSrc, rel), 'utf8');
}

describe('React dashboard surface', () => {
  it('mounts a React root and is not the legacy HTML string UI', () => {
    const index = fs.readFileSync(path.join(root, 'dashboard/index.html'), 'utf8');
    expect(index).toContain('id="root"');
    expect(index).toContain('ASX Gateway');
    expect(index).toContain('/src/main.tsx');
    expect(fs.existsSync(path.join(root, 'src/gateway/dashboard-html.ts'))).toBe(false);
    expect(read('main.tsx')).toContain('createRoot');
    expect(read('App.tsx')).toContain('from \'react\'');
  });

  it('keeps Accounts, usage bars, and gateway status', () => {
    const app = read('App.tsx');
    const api = read('lib/api.ts');
    const bar = read('components/UsageBar.tsx');
    expect(app).toContain('Accounts');
    expect(api).toContain('/healthz');
    expect(api).toContain('/api/usage');
    expect(api).toContain('/api/stats');
    expect(app).toContain('gw-status');
    expect(app).toContain('Online');
    expect(app).toContain('Offline');
    expect(app).toContain('totalTokens');
    expect(app).toContain('formatCompactCount');
    expect(app).not.toContain('value="—"');
    expect(read('lib/utils.ts')).toContain('formatCompactCount');
    expect(bar).toContain('usage-bar-track');
    expect(bar).toContain('usage-bar-fill');
    expect(bar).toContain('usage-bar-elapsed');
    expect(bar).toContain('usage-bar-over');
    expect(bar).toContain('windowBarLayout');
    expect(bar).toContain('usedLabel');
    expect(bar).not.toContain('% left');
    expect(bar).not.toContain('verdict-');
  });

  it('keeps Models search, chips, and route-priority APIs', () => {
    const app = read('App.tsx');
    const api = read('lib/api.ts');
    const card = read('components/ModelCard.tsx');
    expect(app).toContain('>Models<');
    expect(app).not.toContain('Virtual Models');
    expect(app).toContain('Search models, accounts, providers');
    expect(api).toContain('/api/model-groups');
    expect(api).toContain('/api/route-priority');
    expect(app).toContain('prio-enabled');
    expect(app).toContain('Families');
    expect(card).toContain('model-card');
    expect(card).toContain('model-chips');
    expect(card).toContain('chip');
    expect(card).toContain('onToggle');
    expect(card).toContain('model-enabled');
    expect(card).toContain('onEnabledChange');
    expect(read('lib/priority.ts')).toContain('toggleModelBackend');
    expect(read('components/FamiliesPanel.tsx')).toContain('onPointerDown');
    expect(read('components/FamiliesPanel.tsx')).not.toContain('draggable');
    expect(read('components/FamiliesPanel.tsx')).not.toContain('↑');
  });

  it('lets the menubar app switch this Mac\'s gateway from Settings', () => {
    expect(read('App.tsx')).toContain('<GatewayConnection />');
    expect(read('lib/client-bridge.ts')).toContain('messageHandlers?.asxClient');
    const panel = read('components/GatewayConnection.tsx');
    expect(panel).toContain('Save and connect');
    expect(panel).toContain('asx remote set');
  });

  it('uses Tailwind and compact rows instead of padded KPI cards', () => {
    const css = read('index.css');
    const app = read('App.tsx');
    expect(css).toContain('@import "tailwindcss"');
    expect(css).toContain('.compact-row');
    expect(fs.existsSync(path.join(dashSrc, 'components/ui/card.tsx'))).toBe(true);
    expect(fs.existsSync(path.join(dashSrc, 'components/ui/tabs.tsx'))).toBe(true);
    expect(fs.existsSync(path.join(dashSrc, 'components/ui/badge.tsx'))).toBe(true);
    expect(app).not.toContain('@/components/ui/card');
    expect(app).not.toContain('@/components/ui/input');
    expect(app).toContain('@/components/ui/tabs');
    expect(read('components/AccountCard.tsx')).toContain('compact-row');
    expect(read('components/ModelCard.tsx')).toContain('compact-row');
  });

  it('formats compact KPI counts', async () => {
    const { formatCompactCount } = await import('../../dashboard/src/lib/utils.ts');
    expect(formatCompactCount(0)).toBe('0');
    expect(formatCompactCount(47)).toBe('47');
    expect(formatCompactCount(1200)).toBe('1.2K');
  });

  it('hydrates the last dashboard snapshot instead of an empty boot list', () => {
    const app = read('App.tsx');
    const snap = read('lib/snapshot.ts');
    const api = read('lib/api.ts');
    expect(snap).toContain('localStorage');
    expect(snap).toContain('asx.dashboard.v1');
    expect(app).toContain('loadSnapshot');
    expect(app).toContain('saveSnapshot');
    expect(app).toContain('__asxRefresh');
    expect(app).toContain('useUsagePoll');
    expect(read('lib/useUsagePoll.ts')).toContain('__asxSetIdleSeconds');
    expect(read('lib/useUsagePoll.ts')).toContain('__asxOnSystemWake');
    expect(read('lib/usage-poll.ts')).toContain('IDLE_USAGE_POLL_MS');
    expect(api).toContain('/api/usage?refresh=1');
    expect(api).toContain('/api/model-groups?refresh=1');
  });
});
