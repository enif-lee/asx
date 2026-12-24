import chalk from 'chalk';
import { syncStatuslines } from '../launcher/statusline.js';
import { listAccounts, updateAccount } from '../store/accounts.js';
import { loadSettings, permitModes, sessionModes, updateSettings } from '../store/settings.js';
import { StatsDb } from '../store/sqlite.js';
import { selectMenu, type SelectOption } from './shell.js';

export function setSystemSessions(on: boolean) {
  updateSettings({ systemSessions: on });
  if (!on) {
    const db = new StatsDb();
    try { db.clearSystemSessions(); } finally { db.close(); }
  }
}

export async function interactiveConfig(): Promise<void> {
  const initial = loadSettings();
  const toggle = ['off', 'on'] as const;
  const flag = (value: boolean) => value ? 'on' : 'off';
  const accounts = listAccounts('codex').filter(a => a.kind === 'native_profile');
  const fields = [
    { key: 'permit', choices: permitModes, value: initial.permit, hint: 'Default permission mode for CLI launches' },
    { key: 'statusline', choices: toggle, value: flag(initial.statusline), hint: 'ASX statusline for Codex, Claude and AGY' },
    { key: 'system-sessions', choices: toggle, value: flag(initial.systemSessions), hint: 'Index default homes for local search. Turning off clears their search entries.' },
    { key: 'sessions', choices: sessionModes, value: initial.sessions, hint: 'Default Codex session store. Shared uses ~/.codex.' },
    ...accounts.map(a => ({ key: '  ' + a.name, choices: ['inherit', ...sessionModes], value: a.sessions ?? 'inherit',
      hint: 'Codex session store for ' + a.name, account: a.name })),
  ];
  const values = fields.map(f => f.value);
  const summary = () => fields.map((f, i) => f.key.padEnd(12) + (f.key.length >= 12 ? '  ' : '') + values[i]).join('\n');
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(summary());
    return;
  }

  const rows: SelectOption<number>[] = fields.map((f, i) => ({ label: f.key, value: i }));
  function refresh() {
    fields.forEach((field, i) => {
      rows[i]!.detail = field.choices.map(value => {
        if (value !== values[i]) return chalk.dim(value);
        return (value === 'bypass' ? chalk.red : chalk.cyan).bold('[' + value + ']');
      }).join('  ') + (values[i] !== field.value ? ' *' : '');
    });
  }
  function change(i: number, step: number) {
    const choices: readonly string[] = fields[i]!.choices;
    values[i] = choices[(choices.indexOf(values[i]!) + step + choices.length) % choices.length]!;
    refresh();
  }
  refresh();
  const confirmed = await selectMenu('ASX settings', rows, undefined, {
    status: i => i === 0 && values[i] === 'bypass' ? chalk.red('Bypass skips approval prompts') : fields[i]!.hint,
    keys: { '\x1b[D': i => change(i, -1), '\x1b[C': i => change(i, 1) },
    hint: '←/→ change',
    confirmLabel: 'save',
  });
  if (confirmed == null) return;
  fields.forEach((field, i) => {
    const value = values[i];
    if (field.value === value) return;
    if ('account' in field) {
      updateAccount(field.account, a => ({ ...a, sessions: value === 'shared' || value === 'isolated' ? value : undefined }));
    } else if (field.key === 'permit') updateSettings({ permit: value as typeof initial.permit });
    else if (field.key === 'sessions') updateSettings({ sessions: value as typeof initial.sessions });
    else if (field.key === 'system-sessions') setSystemSessions(value === 'on');
    else syncStatuslines(value === 'on');
  });
  console.log(summary());
}
