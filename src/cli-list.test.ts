import { describe, expect, it } from 'vitest';
import { presentList, vaultCell, type ListRowInput } from './cli-list.js';

const sample: ListRowInput[] = [
  {
    provider: 'codex',
    name: 'ed.codex',
    email: 'ed@example.com',
    vaultUser: 'ed-codex',
    vaultLabel: 'vault:ed-codex',
    active: true,
    live: true,
    usage: '5h: used 10.0%',
  },
  {
    provider: 'zai',
    name: 'yano2413.zai',
    email: '',
    vaultUser: 'yano2413-zai',
    vaultLabel: 'vault:yano2413-zai',
    active: false,
    live: false,
    usage: '',
  },
];

function dump(flags: Parameters<typeof presentList>[1]) {
  const { headers, cells } = presentList(sample, flags);
  return [headers.join('|'), ...cells.map((c) => c.join('|'))].join('\n');
}

describe('asx list presentation flags', () => {
  it('omits vault text and Active/System markers without -v/-s', () => {
    const { headers, cells } = presentList(sample, {});
    expect(headers).toEqual(['Provider', 'Account', 'Email']);
    const text = dump({});
    expect(text).not.toMatch(/vault/i);
    expect(text).not.toContain('ed-codex');
    expect(text).not.toContain('yano2413-zai');
    expect(headers).not.toContain('Vault');
    expect(headers).not.toContain('Active');
    expect(headers).not.toContain('System');
    expect(text).not.toContain('*');
    expect(text).not.toContain('●');
    expect(cells[0][1]).toBe('ed.codex');
  });

  it('shows vault user/label only with -v', () => {
    const { headers, cells } = presentList(sample, { vault: true });
    expect(headers).toEqual(['Provider', 'Account', 'Email', 'Vault']);
    expect(cells[0][3]).toBe('ed-codex');
    expect(cells[1][3]).toBe('yano2413-zai');
    const text = dump({ vault: true });
    expect(text).toContain('ed-codex');
    expect(text).not.toContain('Active');
    expect(text).not.toContain('System');
    expect(vaultCell(sample[0])).toBe('ed-codex');
  });

  it('shows Active/System columns and markers only with -s', () => {
    const { headers, cells } = presentList(sample, { system: true });
    expect(headers).toEqual(['Provider', 'Account', 'Email', 'Active', 'System']);
    expect(cells[0][3]).toBe('*');
    expect(cells[0][4]).toBe('●');
    expect(cells[1][3]).toBe('');
    expect(cells[1][4]).toBe('');
    const text = dump({ system: true });
    expect(text).not.toMatch(/vault:/);
    expect(text).not.toContain('ed-codex');
  });

  it('never prints share-category text (sessions/skills/agents/hooks/settings)', () => {
    const { headers, cells } = presentList(sample, { vault: true, system: true, usage: true });
    const text = [headers.join('|'), ...cells.map((c) => c.join('|'))].join('\n');
    expect(text).not.toMatch(/\bsessions\b/i);
    expect(text).not.toMatch(/\bskills\b/i);
    expect(text).not.toMatch(/\bagents\b/i);
    expect(text).not.toMatch(/\bhooks\b/i);
    expect(text).not.toMatch(/\bsettings\b/i);
    expect(headers).not.toContain('Share');
  });

  it('keeps -u usage column independent of -v/-s', () => {
    const { headers, cells } = presentList(sample, { usage: true });
    expect(headers).toEqual(['Provider', 'Account', 'Email', 'Usage']);
    expect(cells[0][3]).toBe('5h: used 10.0%');
    const both = presentList(sample, { vault: true, system: true, usage: true });
    expect(both.headers).toEqual(['Provider', 'Account', 'Email', 'Vault', 'Active', 'System', 'Usage']);
    expect(both.cells[0][3]).toBe('ed-codex');
    expect(both.cells[0][6]).toBe('5h: used 10.0%');
  });
});
