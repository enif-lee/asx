import fs from 'node:fs';
import { promptSecret } from './secret.js';
import readline from 'node:readline';
import chalk from 'chalk';
import { runUsage } from './usage.js';
import { TranscriptIndexer } from '../daemon/transcript-indexer.js';
import { transcriptFileHash } from '../daemon/transcript-indexer.js';
import { ensureStatusline } from '../launcher/statusline.js';
import { defaultLaunchMode, launchModes, runHarness, type LaunchMode } from '../launcher/run.js';
import { listLaunchCandidates } from '../launcher/select.js';
import { convertsNatively, deleteSession, resumeSession, transferTargets } from '../sessions/transfer.js';
import { getOsServiceStatus, manageOsService } from '../platform/os-service.js';
import { getLiveProfilePids, getRunningAgyPids } from '../platform/process.js';
import { switchAgyAccount } from '../providers/agy.js';
import { addEnvKeyAccount, validateEnvProvider, verifyZaiKey } from '../providers/env-provider.js';
import {
  discoverHostAccounts,
  importDiscoveredAccount,
  type DiscoveredHostAccount,
} from '../providers/import.js';
import { getAdapterForAccount, getProviderAdapter, listProviderIds } from '../providers/index.js';
import {
  getAccount,
  getActiveAccountName,
  normalizeProvider,
  type AccountRecord,
  loadAccountsFile,
  listAccounts,
  removeAccount,
  renameAccount,
  setActiveAccount,
  updateAccount,
} from '../store/accounts.js';
import { validateLoginOptions } from '../providers/login.js';
import type { LoginOptions } from '../providers/types.js';
import { getAsxHome, getProfileDir, getSqlitePath } from '../store/paths.js';
import { deleteAccountFromSettings, renameAccountInSettings } from '../store/settings.js';
import { StatsDb } from '../store/sqlite.js';
import { padDisplay, truncateAnsi } from './usage-live.js';

export interface SelectOption<T> {
  label: string;
  /** Pre-styled text shown between label and hint (not dimmed). */
  detail?: string;
  hint?: string;
  value: T;
  checked?: boolean;
}

function renderInline(lines: string[], prevLineCount: number): number {
  const out = process.stdout;
  if (prevLineCount > 0) {
    // Move cursor up to the start of our previous inline block and clear below
    out.write(`\u001b[${prevLineCount}A\r\u001b[J`);
  }
  out.write(lines.join('\r\n') + '\r\n');
  return lines.length;
}

function clearInline(prevLineCount: number): void {
  if (prevLineCount > 0) {
    process.stdout.write(`\u001b[${prevLineCount}A\r\u001b[J`);
  }
}

/**
 * Palette of the inline menus: cyan is the accent (pointer, focused label), yellow the resume target,
 * dim is secondary text, and green/yellow/red are used only for state (quota level, risky mode).
 */
export function renderModeChoice(modes: LaunchMode[], mode: LaunchMode): string {
  const color = (m: LaunchMode) => (m === 'bypass' ? chalk.red : m === 'auto' ? chalk.yellow : chalk.cyan);
  return `${chalk.dim('mode')}  ${modes.map((m) => (m === mode ? color(m).underline(m) : chalk.dim(m))).join('  ')}`;
}

export async function selectMenu<T>(
  title: string,
  options: SelectOption<T>[],
  subtitle?: string,
  /**
   * Optional extra controls: `status` is shown (pre-styled) under the title for the highlighted
   * option, `keys` maps raw key sequences to handlers, `hint` goes into the key legend.
   * A handler that returns 'remove' takes the highlighted option off the list; one that returns
   * 'pass' leaves the key to the menu (so Enter can be intercepted). `keys['*']` gets every key
   * nothing else handles.
   */
  extra?: {
    status: (value: T) => string;
    keys: Record<string, (value: T) => void | 'remove' | 'pass'>;
    hint: string;
    confirmLabel?: string;
    onMove?: () => void;
    /** Draw the highlighted row red and struck through (a pending removal). */
    struck?: () => boolean;
  },
): Promise<T | null> {
  if (options.length === 0) return null;
  if (!process.stdin.isTTY) return options[0]!.value;

  let idx = 0;
  let rendered = 0;
  const out = process.stdout;
  const input = process.stdin;

  const draw = () => {
    // Leave a row for the cursor after the header, options and key legend.
    const pageSize = Math.max(1, (out.rows || 24) - (extra ? 4 : 3));
    const first = Math.max(0, Math.min(idx - Math.floor(pageSize / 2), options.length - pageSize));
    const position = options.length > pageSize ? `[${idx + 1}/${options.length}] ` : '';
    const lines = [
      `${chalk.cyan('?')} ${position}${chalk.bold(title)}${subtitle ? chalk.dim(` (${subtitle})`) : ''}`,
      ...(extra ? [`  ${extra.status(options[idx]!.value)}`] : []),
      ...options.slice(first, first + pageSize).map((opt, i) => {
        const cur = first + i === idx;
        const pointer = cur ? chalk.cyan('❯') : ' ';
        const detail = opt.detail ? `  ${opt.detail}` : '';
        // Focus: accent colour and underline on the label (not on its column padding);
        // a label that brings its own colour keeps it, and so do the other columns
        const plain = opt.label.replace(/\u001b\[[0-9;]*m/g, '');
        const focus = plain === opt.label ? chalk.cyan.underline : chalk.underline;
        const own = opt.label.trimEnd();
        const text = cur ? `${focus(plain === opt.label ? plain.trimEnd() : own)}${' '.repeat(plain.length - plain.trimEnd().length)}` : opt.label;
        const hint = opt.hint ? chalk.dim(`  ${opt.hint}`) : '';
        if (cur && extra?.struck?.()) {
          const row = `${opt.label}${detail}${opt.hint ? `  ${opt.hint}` : ''}`.replace(/\u001b\[[0-9;]*m/g, '');
          return `  ${chalk.red('❯')} ${chalk.red.strikethrough(row)}`;
        }
        return `  ${pointer} ${text}${detail}${hint}`;
      }),
      chalk.dim(`  ↑/↓ move · ${extra ? `${extra.hint} · ` : ''}Enter ${extra?.confirmLabel ?? 'select'} · Esc/q cancel`),
    ];
    // A wrapped row would break the cursor-up redraw, so cut rows to the terminal width
    const cols = out.columns;
    rendered = renderInline(cols ? lines.map((l) => truncateAnsi(l, cols - 1)) : lines, rendered);
  };

  return new Promise<T | null>((resolve) => {
    let done = false;
    const restore = () => {
      try {
        input.setRawMode(false);
      } catch {
        // ignore
      }
      out.write('\u001b[?25h');
    };
    const finish = (val: T | null, chosenLabel?: string) => {
      if (done) return;
      done = true;
      input.off('data', onData);
      out.off('resize', draw);
      process.off('SIGTERM', onTerm);
      process.off('exit', restore);
      clearInline(rendered);
      if (chosenLabel !== undefined) {
        out.write(`${chalk.green('✔')} ${chalk.bold(title)}: ${chalk.cyan(chosenLabel)}\r\n`);
      }
      restore();
      input.pause();
      resolve(val);
    };
    const onTerm = () => finish(null);

    const onData = (buf: Buffer) => {
      // A single terminal read can contain several arrows followed by Enter.
      for (const key of buf.toString().split(/(?<=\x1b\[[ABCD])/)) {
        if (done) break;
        onKey(key);
      }
    };
    const onKey = (k: string) => {
      if (k === '\u0003' || k === '\u001b' || k === 'q') {
        finish(null);
        return;
      }
      const isMove = k === '\u001b[A' || k === 'k' || k === '\u001b[B' || k === 'j';
      const handler = extra?.keys[k] ?? (isMove ? undefined : extra?.keys['*']);
      if (handler) {
        const result = handler(options[idx]!.value);
        if (result === 'remove') {
          options.splice(idx, 1);
          if (options.length === 0) {
            finish(null);
            return;
          }
          idx = Math.min(idx, options.length - 1);
          extra?.onMove?.();
        }
        if (result !== 'pass') {
          draw();
          return;
        }
      }
      if (k === '\r' || k === '\n') {
        finish(options[idx]!.value, extra?.confirmLabel ? undefined : options[idx]!.label);
        return;
      }
      if (k === '\u001b[A' || k === 'k') {
        idx = (idx - 1 + options.length) % options.length;
        extra?.onMove?.();
        draw();
      } else if (k === '\u001b[B' || k === 'j') {
        idx = (idx + 1) % options.length;
        extra?.onMove?.();
        draw();
      }
    };

    out.write('\u001b[?25l');
    process.on('SIGTERM', onTerm);
    process.on('exit', restore);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
    out.on('resize', draw);
    draw();
  });
}

export async function multiSelectMenu<T>(
  title: string,
  options: SelectOption<T>[],
  subtitle?: string,
): Promise<T[] | null> {
  if (options.length === 0) return [];
  if (!process.stdin.isTTY) return options.filter((o) => o.checked !== false).map((o) => o.value);

  let idx = 0;
  let rendered = 0;
  const selected = new Set<number>(
    options.map((o, i) => (o.checked !== false ? i : -1)).filter((i) => i >= 0),
  );
  const out = process.stdout;
  const input = process.stdin;

  const draw = () => {
    const lines = [
      `${chalk.cyan('?')} ${chalk.bold(title)}${subtitle ? chalk.dim(` (${subtitle})`) : ''}`,
      ...options.map((opt, i) => {
        const cur = i === idx;
        const pointer = cur ? chalk.cyan('❯') : ' ';
        const box = selected.has(i) ? chalk.green('[x]') : chalk.dim('[ ]');
        const text = cur ? chalk.bold.white(opt.label) : opt.label;
        const hint = opt.hint ? chalk.dim(`  ${opt.hint}`) : '';
        return `  ${pointer} ${box} ${text}${hint}`;
      }),
      chalk.dim('  ↑/↓ move · Space toggle · a all · Enter confirm · Esc/q cancel'),
    ];
    rendered = renderInline(lines, rendered);
  };

  return new Promise<T[] | null>((resolve) => {
    let done = false;
    const restore = () => {
      try {
        input.setRawMode(false);
      } catch {
        // ignore
      }
      out.write('\u001b[?25h');
    };
    const finish = (val: T[] | null, summary?: string) => {
      if (done) return;
      done = true;
      input.off('data', onData);
      process.off('SIGTERM', onTerm);
      process.off('exit', restore);
      clearInline(rendered);
      if (summary !== undefined) {
        out.write(`${chalk.green('✔')} ${chalk.bold(title)}: ${chalk.cyan(summary)}\r\n`);
      }
      restore();
      input.pause();
      resolve(val);
    };
    const onTerm = () => finish(null);

    const onData = (buf: Buffer) => {
      const k = buf.toString();
      if (k === '\u0003' || k === '\u001b' || k === 'q') {
        finish(null);
        return;
      }
      if (k === '\r' || k === '\n') {
        const pickedOpts = options.filter((_, i) => selected.has(i));
        finish(
          pickedOpts.map((o) => o.value),
          pickedOpts.length > 0 ? pickedOpts.map((o) => o.label.trim()).join(', ') : 'none',
        );
        return;
      }
      if (k === ' ') {
        if (selected.has(idx)) selected.delete(idx);
        else selected.add(idx);
        draw();
      } else if (k === 'a' || k === 'A') {
        if (selected.size === options.length) selected.clear();
        else options.forEach((_, i) => selected.add(i));
        draw();
      } else if (k === '\u001b[A' || k === 'k') {
        idx = (idx - 1 + options.length) % options.length;
        draw();
      } else if (k === '\u001b[B' || k === 'j') {
        idx = (idx + 1) % options.length;
        draw();
      }
    };

    out.write('\u001b[?25l');
    process.on('SIGTERM', onTerm);
    process.on('exit', restore);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
    draw();
  });
}

export async function promptText(question: string, defaultValue = ''): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const suffix = defaultValue ? chalk.dim(` (${defaultValue})`) : '';
  return new Promise<string>((resolve) => {
    let settled = false;
    const done = (val: string) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    rl.on('SIGINT', () => {
      done('');
      rl.close();
    });
    rl.on('close', () => done(''));
    rl.question(`${chalk.cyan('?')} ${question}${suffix}: `, (answer) => {
      const trimmed = answer.trim();
      done(trimmed || defaultValue);
      rl.close();
    });
  });
}

export async function confirmPrompt(question: string, defaultYes = true): Promise<boolean> {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  const ans = (await promptText(`${question} [${hint}]`, '')).toLowerCase();
  if (!ans) return defaultYes;
  return ans === 'y' || ans === 'yes';
}

async function pauseReturn(): Promise<void> {
  if (!process.stdin.isTTY) return;
  await promptText(chalk.dim('Press Enter to continue'), '');
}

/**
 * Interactive `asx import` workflow (default: move).
 */
export async function runInteractiveImport(options: {
  provider?: string;
  copy?: boolean;
  dryRun?: boolean;
  yes?: boolean;
} = {}): Promise<void> {
  if (!process.stdin.isTTY && !options.yes && !options.dryRun) {
    throw new Error('Non-interactive import requires --yes. Use --dry-run to preview or --copy to retain host logins.');
  }
  const discovered = discoverHostAccounts(options.provider);
  if (discovered.length === 0) {
    console.log(chalk.yellow('No logged-in host providers found to import.'));
    return;
  }

  let move = !options.copy;

  if (options.dryRun) {
    console.log(chalk.bold(`Found ${discovered.length} host account(s) [mode: ${move ? 'move' : 'copy'}]:`));
    for (const d of discovered) {
      const status = d.alreadyRegisteredAs ? chalk.dim(` (already registered as ${d.alreadyRegisteredAs})`) : '';
      console.log(`  - ${chalk.cyan(d.provider)}  ${d.suggestedName}  ${chalk.dim(d.email ?? d.sourceDesc)}${status}`);
    }
    return;
  }

  let chosen: DiscoveredHostAccount[];
  if (options.yes) {
    chosen = discovered.filter((d) => !d.alreadyRegisteredAs);
    if (chosen.length === 0) {
      console.log(chalk.dim('All discovered host accounts are already registered.'));
      return;
    }
  } else {
    if (!options.copy) {
      const modeChoice = await selectMenu<'move' | 'copy'>(
        'Import mode for discovered host credentials',
        [
          {
            label: 'Move into ~/.asx/profiles (Recommended)',
            hint: 'Prevents 1-time OAuth refresh token collisions with host default CLI',
            value: 'move',
          },
          {
            label: 'Copy into ~/.asx/profiles',
            hint: 'Keeps host default login untouched (avoid using both simultaneously)',
            value: 'copy',
          },
        ],
        `Found ${discovered.length} logged-in provider(s) on this machine`,
      );
      if (!modeChoice) return;
      move = modeChoice === 'move';
    }

    const picked = await multiSelectMenu<DiscoveredHostAccount>(
      `Select accounts to import (${move ? 'MOVE' : 'COPY'})`,
      discovered.map((d) => ({
        label: `${d.provider.padEnd(7)} ${d.suggestedName}`,
        hint: [
          d.email ?? d.sourceDesc,
          d.alreadyRegisteredAs ? `[already: ${d.alreadyRegisteredAs}]` : '',
        ]
          .filter(Boolean)
          .join(' '),
        value: d,
        checked: !d.alreadyRegisteredAs,
      })),
    );
    if (!picked || picked.length === 0) {
      console.log(chalk.dim('Import cancelled.'));
      return;
    }
    chosen = picked;
  }

  console.log('');
  let failures = 0;
  for (const item of chosen) {
    let targetName = item.suggestedName;
    if (!options.yes && process.stdin.isTTY) {
      targetName = await promptText(`Account name for ${item.provider} (${item.email ?? item.sourceDesc})`, item.suggestedName);
      if (!targetName) continue;
    }
    try {
      const { record, moved, warning } = importDiscoveredAccount(item, { accountName: targetName, move });
      ensureStatusline(record);
      resetUsageAfterRegistration(record);
      const modeTag =
        item.provider === 'agy'
          ? 'snapshot (single-slot)'
          : moved
            ? 'moved'
            : 'copied';
      console.log(chalk.green(`✓ Imported ${record.provider}/${record.name} [${modeTag}]`));
      if (warning) console.log(chalk.yellow(`  warning: ${warning}`));
    } catch (err: any) {
      failures++;
      console.error(chalk.red(`✗ Failed to import ${item.provider}/${targetName}: ${err?.message ?? err}`));
    }
  }
  if (failures) throw new Error('One or more account imports failed.');
}

async function interactiveLaunchFlow(): Promise<void> {
  const accounts = listAccounts().filter((a) => !a.disabled);
  if (accounts.length === 0) {
    console.log(chalk.yellow('No accounts registered yet. Try "Import from system" or "Add / Login account".'));
    await pauseReturn();
    return;
  }

  const picked = await selectMenu(
    'Launch CLI in isolated profile',
    accounts.map((a) => ({
      label: `${a.name} (${a.provider})`,
      hint: [
        a.kind === 'env_key' ? `harness: ${a.envConfig?.targetHarness ?? 'claude'}` : a.kind,
        a.label ?? a.identity?.email ?? '',
      ]
        .filter(Boolean)
        .join(' · '),
      value: a,
    })),
  );
  if (!picked) return;

  const harness =
    picked.kind === 'env_key'
      ? picked.envConfig?.targetHarness ?? 'claude'
      : picked.provider;

  console.log(chalk.cyan(`Launching ${harness} as ${picked.name}...`));
  try {
    const code = await runHarness(harness, picked.name, [], { mode: defaultLaunchMode(harness) });
    if (code !== 0) {
      console.log(chalk.yellow(`${harness} exited with code ${code}`));
      await pauseReturn();
    }
  } catch (err: any) {
    console.error(chalk.red(err?.message ?? String(err)));
    await pauseReturn();
  }
}

function resetUsageAfterRegistration(rec: AccountRecord): void {
  if (!fs.existsSync(getSqlitePath())) return;
  try {
    const db = new StatsDb();
    try {
      // Pollers compare credentialId inside the same SQLite write transaction.
      db.db.transaction(() => {
        if (getAccount(rec.name)?.credentialId !== rec.credentialId) return;
        db.db.query('DELETE FROM poll_state WHERE account_name = ?').run(rec.name);
        db.db.query('DELETE FROM quotas WHERE account_name = ?').run(rec.name);
      }).immediate();
    } finally {
      db.close();
    }
  } catch (err: any) {
    console.warn(`Account saved, but usage cache reset failed: ${err?.message ?? err}`);
  }
}

export async function interactiveLogin(
  providerArg?: string,
  nameArg?: string,
  options: LoginOptions = {},
): Promise<void> {
  let prov = providerArg;
  if (!prov) {
    const picked = await selectMenu(
      'Login — select provider',
      listProviderIds()
        .filter((id) => id !== 'zai')
        .map((id) => ({
          label: id,
          hint: id === 'agy' ? 'single-slot snapshot & switch' : 'isolated native profile',
          value: id,
        })),
    );
    if (!picked) return;
    prov = picked;
  }

  const adapter = getProviderAdapter(prov);
  if (!adapter) {
    throw new Error(`Unknown provider "${prov}". Supported: ${listProviderIds().join(', ')}`);
  }

  validateLoginOptions(adapter.id, options);
  let name = nameArg;
  if (!name) {
    name = await promptText(`Account name for ${adapter.id}`, `work.${adapter.id}`);
    if (!name) return;
  }

  if (!nameArg && (adapter.id === 'codex' || adapter.id === 'grok') &&
      !options.deviceAuth && !options.oauth && !options.withApiKey && !options.withAccessToken) {
    const method = await selectMenu('Login method', [
      { label: 'CLI default', value: 'default' },
      { label: 'Device code', hint: 'Sign in from another device', value: 'device' },
    ]);
    if (!method) return;
    options = { ...options, deviceAuth: method === 'device' };
  }
  const rec = await adapter.login(name, options);
  ensureStatusline(rec);
  resetUsageAfterRegistration(rec);
  console.log(
    chalk.green(`✓ Registered ${rec.provider}/${rec.name}${rec.identity?.email ? ` (${rec.identity.email})` : ''}`),
  );
}

export async function interactiveAdd(
  providerArg?: string,
  nameArg?: string,
  opts: {
    apiKey?: string;
    harness?: 'claude' | 'codex';
    baseUrl?: string;
    model?: string;
    label?: string;
    extraEnv?: Record<string, string>;
  } = {},
): Promise<void> {
  let prov = providerArg;
  if (!prov) {
    const picked = await selectMenu('Add API-key provider', [
      { label: 'zai', hint: 'Z.AI Coding Plan (auto baseUrl + quota)', value: 'zai' },
      { label: 'custom', hint: 'Custom OpenAI/Anthropic-compatible provider', value: '__custom__' },
    ]);
    if (!picked) return;
    prov = picked === '__custom__' ? await promptText('Provider ID (e.g. openrouter)', '') : picked;
    if (!prov) return;
  }

  let name = nameArg;
  if (!name) {
    name = await promptText(`Account name for ${prov}`, `main.${prov}`);
    if (!name) return;
  }

  prov = normalizeProvider(prov);
  const existing = validateEnvProvider(prov, name);
  let apiKey = opts.apiKey ?? (prov === 'zai' ? process.env.ASX_ZAI_API_KEY : undefined);
  if (!apiKey) {
    apiKey = await promptSecret(`API key for ${prov}/${name}`);
    if (!apiKey) return;
  }

  let harness = opts.harness ?? existing?.envConfig?.targetHarness;
  if (!harness) {
    const picked = await selectMenu<'claude' | 'codex'>('Target harness for env injection', [
      { label: 'claude', hint: 'ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN', value: 'claude' },
      { label: 'codex', hint: 'OPENAI_BASE_URL + OPENAI_API_KEY', value: 'codex' },
    ]);
    if (!picked) return;
    harness = picked;
  }

  let baseUrl = opts.baseUrl;
  if (!baseUrl && prov !== 'zai' && process.stdin.isTTY) {
    const entered = await promptText('Base URL (optional)', '');
    if (entered) baseUrl = entered;
  }

  let model = opts.model;
  if (model === undefined && process.stdin.isTTY) {
    const entered = await promptText('Default model (optional, Enter to skip)', '');
    if (entered) model = entered;
  }

  apiKey = apiKey.trim();
  if (!apiKey) throw new Error('API key is required');
  if (prov === 'zai') await verifyZaiKey(apiKey);
  const rec = addEnvKeyAccount({
    provider: prov,
    name,
    apiKey,
    targetHarness: harness,
    baseUrl,
    model,
    label: opts.label,
    extraEnv: opts.extraEnv,
  });
  ensureStatusline(rec);
  resetUsageAfterRegistration(rec);
  console.log(
    chalk.green(`✓ Registered env_key account ${rec.provider}/${rec.name} (harness: ${rec.envConfig?.targetHarness})`),
  );
}

export async function interactiveRemove(nameArg?: string): Promise<void> {
  let targetName = nameArg;
  if (!targetName) {
    const accounts = listAccounts();
    if (accounts.length === 0) {
      console.log(chalk.yellow('No accounts registered.'));
      return;
    }
    const picked = await selectMenu(
      'Remove account — select account to delete',
      accounts.map((a) => ({
        label: `${a.name} (${a.provider})`,
        hint: a.label ?? a.identity?.email ?? '',
        value: a.name,
      })),
    );
    if (!picked) return;
    targetName = picked;
  }

  const acct = listAccounts().find((a) => a.name === targetName);
  if (!acct) throw new Error(`Account "${targetName}" not found`);

  const pids =
    acct.kind === 'single_slot' && acct.provider === 'agy'
      ? getActiveAccountName('agy') === acct.name ? getRunningAgyPids() : []
      : getLiveProfilePids(acct.profileDir ?? getProfileDir(acct.provider, acct.name));
  if (pids.length > 0) {
    throw new Error(`Account "${targetName}" has running process(es): ${pids.join(', ')}. Exit them first.`);
  }

  if (!nameArg) {
    const ok = await confirmPrompt(`Delete "${targetName}" and its isolated profile?`, false);
    if (!ok) {
      console.log(chalk.dim('Cancelled.'));
      return;
    }
  }

  removeAccount(targetName);
  getAdapterForAccount(acct).cleanup?.(acct);
  deleteAccountFromSettings(targetName);
  const db = new StatsDb();
  try {
    db.deleteAccountData(targetName);
  } finally {
    db.close();
  }
  console.log(chalk.green(`✓ Removed account "${targetName}"`));
}

export async function interactiveRename(oldNameArg?: string, newNameArg?: string): Promise<void> {
  let oldName = oldNameArg;
  if (!oldName) {
    const accounts = listAccounts();
    if (accounts.length === 0) {
      console.log(chalk.yellow('No accounts registered.'));
      return;
    }
    const picked = await selectMenu(
      'Rename account — select account',
      accounts.map((a) => ({
        label: `${a.name} (${a.provider})`,
        hint: a.label ?? a.identity?.email ?? '',
        value: a.name,
      })),
    );
    if (!picked) return;
    oldName = picked;
  }

  let newName = newNameArg;
  if (!newName) {
    newName = await promptText(`New name for "${oldName}"`, oldName);
    if (!newName || newName === oldName) {
      console.log(chalk.dim('Unchanged.'));
      return;
    }
  }

  renameAccount(oldName, newName);
  renameAccountInSettings(oldName, newName);
  const db = new StatsDb();
  try {
    db.renameAccountData(oldName, newName);
  } finally {
    db.close();
  }
  console.log(chalk.green(`✓ Renamed "${oldName}" -> "${newName}"`));
}

export async function interactiveUse(providerArg?: string, nameArg?: string): Promise<void> {
  let prov = providerArg;
  let name = nameArg;

  if (prov && !name) {
    const { accounts, active: activeNames } = loadAccountsFile(prov);
    if (accounts.length === 0) {
      console.log(chalk.yellow(`No accounts registered for "${prov}".`));
      return;
    }
    const picked = await selectMenu(
      `Select active ${prov} account`,
      accounts.map((a) => ({
        label: `${getActiveAccountName(a.provider, activeNames) === a.name ? '* ' : '  '}${a.name}`,
        hint: a.label ?? a.identity?.email ?? '',
        value: a.name,
      })),
    );
    if (!picked) return;
    name = picked;
  } else if (!prov && !name) {
    const { accounts, active: activeNames } = loadAccountsFile();
    if (accounts.length === 0) {
      console.log(chalk.yellow('No accounts registered.'));
      return;
    }
    const picked = await selectMenu(
      'Set active account / Switch',
      accounts.map((a) => ({
        label: `${getActiveAccountName(a.provider, activeNames) === a.name ? '* ' : '  '}${a.name} (${a.provider})`,
        hint: a.label ?? a.identity?.email ?? '',
        value: a,
      })),
    );
    if (!picked) return;
    prov = picked.provider;
    name = picked.name;
  }

  if (!prov || !name) return;
  if (prov === 'agy') await switchAgyAccount(name);
  else setActiveAccount(prov, name);
  console.log(chalk.green(`✓ Active ${prov} account set to "${name}"`));
}

export async function interactiveSessionSearchFlow(initialQuery?: string, limit = 25): Promise<void> {
  const db = new StatsDb();
  try {
    new TranscriptIndexer(db).scanAll();
    const query =
      initialQuery !== undefined
        ? initialQuery
        : await promptText('Search sessions (FTS5 keyword, leave empty for recent)', '');
    const hits = db.searchSessions({ query: query || undefined, limit });
    if (hits.length === 0) {
      console.log(chalk.yellow('No matching sessions found.'));
      return;
    }

    // Resume target for the highlighted session: ←/→ walks every account it can continue with,
    // provider by provider, starting from its own. Moving to another row goes back to its own account.
    let targetIdx = 0;
    let mode: LaunchMode = 'default';
    // Delete: the first press marks the row (red, struck through), the second deletes it,
    // any other key keeps it. Auto-repeat of a held key is ignored.
    let deleteArmed = false;
    let lastDeleteKey = 0;
    let notice = '';
    const cancelDelete = () => {
      const was = deleteArmed;
      deleteArmed = false;
      return was;
    };
    type Hit = (typeof hits)[number];
    const candidates = listLaunchCandidates(undefined, db);
    const targetsCache = new Map<string, { harness: string; account: string }[]>();
    const targetsOf = (h: Hit) => {
      const key = `${h.provider}/${h.accountName}`;
      if (!targetsCache.has(key)) {
        targetsCache.set(
          key,
          transferTargets(h, candidates).flatMap((g) => g.accounts.map((account) => ({ harness: g.harness, account }))),
        );
      }
      return targetsCache.get(key)!;
    };
    const targetOf = (h: Hit) => targetsOf(h)[targetIdx] ?? targetsOf(h)[0]!;
    const step = (h: Hit, by: number) => {
      if (cancelDelete()) return;
      const n = targetsOf(h).length;
      targetIdx = (targetIdx + by + n) % n;
      // Keep the chosen mode only if the new target's harness has it
      if (!launchModes(targetOf(h).harness).includes(mode)) mode = 'default';
    };
    const onDeleteKey = (h: Hit) => {
      if (h.accountName.startsWith('system:')) {
        notice = 'Delete system sessions in the original CLI';
        return;
      }
      const now = Date.now();
      const repeat = now - lastDeleteKey < 150;
      lastDeleteKey = now;
      if (repeat) return;
      notice = '';
      if (!deleteArmed) {
        deleteArmed = true;
        return;
      }
      deleteArmed = false;
      try {
        deleteSession(h);
        for (const gone of db.pruneSessions((p) => fs.existsSync(p))) db.forgetCursor(transcriptFileHash(gone));
        return 'remove' as const;
      } catch (err: any) {
        notice = `Not deleted: ${err?.message ?? err}`;
      }
    };
    // Aligned columns: title | project | harness/account | id
    const titleOf = (h: (typeof hits)[number]) =>
      truncateAnsi(
        ((query && h.snippet) || h.title || h.firstPrompt || h.sessionId)
          .replace(/\s+/g, ' ')
          // A title is transcript text: escape sequences in it must not reach the terminal
          .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
          .trim(),
        56,
      ).replace(/\u001b\[0m$/, '');
    const projectOf = (h: (typeof hits)[number]) => (h.projectName || '-').slice(0, 20);
    const titleW = Math.max(...hits.map((h) => Bun.stringWidth(titleOf(h))));
    const projectW = Math.max(...hits.map((h) => Bun.stringWidth(projectOf(h))));
    const picked = await selectMenu(
      query ? `Sessions matching "${query}"` : 'Recent sessions',
      hits.map((h) => ({
        label: padDisplay(titleOf(h), titleW),
        detail: chalk.dim(padDisplay(projectOf(h), projectW)),
        hint: `${h.provider}/${h.accountName}  ${h.sessionId.slice(0, 8)}`,
        value: h,
      })),
      'Enter resumes the session with the account shown below',
      {
        status: (h) => {
          if (deleteArmed) return chalk.red('Del again deletes this session · any other key keeps it');
          if (notice) return chalk.red(notice);
          const t = targetOf(h);
          const own = t.account === h.accountName;
          const note = own
            ? 'own account'
            : t.harness === targetsOf(h)[0]!.harness
              ? 'other account'
              : convertsNatively(t.harness)
                ? 'converted'
                : 'history as first prompt';
          return (
            `${chalk.dim('resume with')}  ${chalk.yellow(`${t.harness}/${t.account}`)}  ${chalk.dim(`(${note})`)}    ` +
            renderModeChoice(launchModes(t.harness), mode)
          );
        },
        keys: {
          '\u001b[C': (h) => step(h, 1),
          '\u001b[D': (h) => step(h, -1),
          m: (h) => {
            if (cancelDelete()) return;
            const modes = launchModes(targetOf(h).harness);
            mode = modes[(modes.indexOf(mode) + 1) % modes.length]!;
          },
          // Backspace (the Mac delete key), Ctrl-H and forward Delete
          '\u007f': onDeleteKey,
          '\b': onDeleteKey,
          '\u001b[3~': onDeleteKey,
          '\r': () => (cancelDelete() ? undefined : 'pass'),
          '\n': () => (cancelDelete() ? undefined : 'pass'),
          '*': () => {
            notice = '';
            deleteArmed = false;
          },
        },
        hint: '←/→ account · m mode · Del delete',
        struck: () => deleteArmed,
        onMove: () => {
          deleteArmed = false;
          notice = '';
          targetIdx = 0;
          mode = 'default';
        },
      },
    );
    if (!picked) return;
    db.close();
    const target = targetOf(picked);
    console.log(chalk.cyan(`Resuming ${picked.provider}/${picked.accountName} session ${picked.sessionId} with ${target.harness}/${target.account}...`));
    try {
      await resumeSession(picked, target.account, mode);
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      await pauseReturn();
    }
  } finally {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
}

async function interactiveAddAccountFlow(): Promise<void> {
  const mode = await selectMenu<'login' | 'api_key'>('Add account', [
    { label: 'Native CLI Login (claude, codex, agy, grok, devin, pi)', value: 'login' },
    { label: 'API-Key Provider (zai or custom env injection)', value: 'api_key' },
  ]);
  if (!mode) return;
  try {
    if (mode === 'login') await interactiveLogin();
    else await interactiveAdd();
  } catch (err: any) {
    console.error(chalk.red(err?.message ?? String(err)));
  }
  await pauseReturn();
}

async function interactiveManageAccountsFlow(): Promise<void> {
  while (true) {
    const { accounts, active: activeNames } = loadAccountsFile();
    if (accounts.length === 0) {
      console.log(chalk.yellow('No accounts registered.'));
      await pauseReturn();
      return;
    }

    const picked = await selectMenu(
      'Manage accounts',
      accounts.map((a) => {
        const active = getActiveAccountName(a.provider, activeNames) === a.name;
        return {
          label: `${active ? '* ' : '  '}${a.name} (${a.provider})`,
          hint: [a.disabled ? 'disabled' : 'enabled', a.label ?? a.identity?.email ?? ''].filter(Boolean).join(' · '),
          value: a,
        };
      }),
    );
    if (!picked) return;

    const action = await selectMenu<'use' | 'rename' | 'toggle' | 'remove'>(
      `Account: ${picked.name} (${picked.provider})`,
      [
        { label: 'Set as active / Switch', value: 'use' },
        { label: 'Rename account', value: 'rename' },
        { label: picked.disabled ? 'Enable account' : 'Disable account', value: 'toggle' },
        { label: chalk.red('Remove account & profile'), value: 'remove' },
      ],
    );
    if (!action) continue;

    try {
      if (action === 'use') {
        if (picked.provider === 'agy') await switchAgyAccount(picked.name);
        else setActiveAccount(picked.provider, picked.name);
        console.log(chalk.green(`✓ Active ${picked.provider} account set to "${picked.name}"`));
      } else if (action === 'rename') {
        const nextName = await promptText('New account name', picked.name);
        if (nextName && nextName !== picked.name) {
          await interactiveRename(picked.name, nextName);
        }
      } else if (action === 'toggle') {
        updateAccount(picked.name, (r) => ({ ...r, disabled: !r.disabled }));
        console.log(chalk.green(`✓ Account "${picked.name}" ${picked.disabled ? 'enabled' : 'disabled'}`));
      } else if (action === 'remove') {
        if (await confirmPrompt(`Delete "${picked.name}" and its isolated profile?`, false)) {
          await interactiveRemove(picked.name);
        }
      }
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
    }
    await pauseReturn();
  }
}

async function interactiveUsageLiveFlow(): Promise<void> {
  await runUsage('usage', [], { live: true });
}

async function interactiveServiceFlow(): Promise<void> {
  const st = await getOsServiceStatus();
  const action = await selectMenu<'install' | 'start' | 'restart' | 'stop' | 'uninstall'>(
    'Background OS Service',
    [
      { label: 'Install / start background service', hint: st.manager.includes('unavailable') ? 'Start directly when systemd is unavailable' : st.configPath, value: 'install' },
      { label: 'Start service', value: 'start' },
      { label: 'Restart service', value: 'restart' },
      { label: 'Stop service', value: 'stop' },
      { label: 'Uninstall service', value: 'uninstall' },
    ],
    `Manager: ${st.manager} · Installed: ${st.installed === null ? 'unknown' : st.installed ? 'yes' : 'no'} · Running: ${st.running ? 'yes' : 'no'}`,
  );
  if (!action) return;
  try {
    console.log(chalk.green(await manageOsService(action)));
  } catch (err: any) {
    console.error(chalk.red(err?.message ?? String(err)));
  }
  await pauseReturn();
}

export async function runInteractiveShell(): Promise<void> {
  while (true) {
    const accounts = listAccounts();
    const svc = await getOsServiceStatus();
    const subtitle = `${getAsxHome()} · ${accounts.length} account(s) · daemon ${svc.running ? 'running' : 'stopped'}`;

    const choice = await selectMenu<string>(
      'ASX v2 — Interactive Shell',
      [
        { label: 'Launch CLI', hint: 'Run claude / codex / agy / zai in an isolated profile', value: 'launch' },
        { label: 'Search & Resume Session', hint: 'FTS5 search across all accounts & resume', value: 'sessions' },
        { label: 'Usage Live TUI', hint: 'Quota bars, charts & next refresh', value: 'usage' },
        { label: 'Import from System', hint: 'Discover & move existing host logins into ~/.asx', value: 'import' },
        { label: 'Add / Login Account', hint: 'Interactive login or add API-key provider (zai)', value: 'add' },
        { label: 'Manage Accounts', hint: 'Switch active, rename, enable/disable, remove', value: 'manage' },
        { label: 'Background Service', hint: 'Install / start / stop OS service', value: 'service' },
        { label: 'Quit', value: 'quit' },
      ],
      subtitle,
    );

    if (!choice || choice === 'quit') return;
    if (choice === 'launch') await interactiveLaunchFlow();
    else if (choice === 'sessions') await interactiveSessionSearchFlow();
    else if (choice === 'usage') await interactiveUsageLiveFlow();
    else if (choice === 'import') {
      await runInteractiveImport({});
      await pauseReturn();
    } else if (choice === 'add') await interactiveAddAccountFlow();
    else if (choice === 'manage') await interactiveManageAccountsFlow();
    else if (choice === 'service') await interactiveServiceFlow();
  }
}
