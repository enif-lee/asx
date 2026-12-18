#!/usr/bin/env bun
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import Table from 'cli-table3';
import { Command, InvalidArgumentError } from 'commander';
import { HARNESS_ABBREVIATIONS, providerArg } from './ui/providers.js';
import { TranscriptIndexer } from './daemon/transcript-indexer.js';
import { launchDesktop } from './launcher/desktop.js';
import { launchModes, runHarness, type LaunchMode } from './launcher/run.js';
import { listLaunchCandidates, primaryQuota } from './launcher/select.js';
import {
  getOsServiceStatus,
  installOsService,
  startOsService,
  stopOsService,
  uninstallOsService,
} from './platform/os-service.js';
import { getLiveProfilePids, getRunningAgyPids } from './platform/process.js';
import { getAdapterForAccount, listProviderIds } from './providers/index.js';
import {
  getAccount,
  getActiveAccountName,
  loadAccountsFile,
} from './store/accounts.js';
import { resumeSession } from './sessions/transfer.js';
import { getAsxHome, getProfileDir } from './store/paths.js';
import { loadSettings } from './store/settings.js';
import { StatsDb } from './store/sqlite.js';
import { complete, registerCompletion } from './ui/completion.js';
import {
  interactiveAdd,
  interactiveLogin,
  interactiveRemove,
  interactiveRename,
  interactiveSessionSearchFlow,
  interactiveUse,
  runInteractiveImport,
  runInteractiveShell,
  selectMenu,
  renderModeChoice,
} from './ui/shell.js';
import { registerUsage } from './ui/usage.js';

function resolveMenubarBinary(): string | null {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const candidates = [
    path.resolve(here, '../desktop/asx-menubar'),
    path.resolve(here, '../../desktop/asx-menubar'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function menubarRunning(): boolean {
  try {
    execFileSync('pgrep', ['-x', 'asx-menubar'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function startMenubar(): boolean {
  if (process.platform !== 'darwin') return false;
  const bin = resolveMenubarBinary();
  if (!bin) return false;
  if (menubarRunning()) return true;
  const child = spawn(bin, [], { detached: true, stdio: 'ignore' });
  child.unref();
  return true;
}

function stopMenubar(): void {
  if (process.platform !== 'darwin') return;
  try {
    execFileSync('pkill', ['-x', 'asx-menubar'], { stdio: 'ignore' });
  } catch {
    // ignore
  }
}

const program = new Command();

program
  .name('asx')
  .description('Multi-account manager & isolated launcher (Bun 1.4, ~/.asx)')
  .version('2.0.0')
  .enablePositionalOptions();

program.commandsGroup('Launch:');
program.command('desktop <account>')
  .description('Launch an isolated Codex or Claude desktop profile (macOS, experimental)')
  .action(launchDesktop);

// --- Isolated Harness Launchers ---

for (const [harness, abbr] of Object.entries(HARNESS_ABBREVIATIONS)) {
  program
    .command(`${harness} [account] [args...]`)
    .alias(abbr)
    .description(`Launch ${harness} in an isolated profile`)
    .option('-b, --bypass', 'Bypass mode: inject the full-access (skip approvals) flag for this harness')
    .option('--auto', "Auto mode: inject the harness's automatic approval-review flag")
    .allowUnknownOption(true)
    .passThroughOptions()
    .action(async (account: string | undefined, args: string[], opts: { bypass?: boolean; auto?: boolean }) => {
      let targetAccount = account;
      let passArgs = args ?? [];
      let mode: LaunchMode = opts.bypass ? 'bypass' : opts.auto ? 'auto' : 'default';
      // `asx <harness> <account|subcommand> -b`: options after the first positional are passed through, so pick it up here
      if (passArgs[0] === '-b' || passArgs[0] === '--bypass') {
        mode = 'bypass';
        passArgs = passArgs.slice(1);
      } else if (passArgs[0] === '--auto') {
        mode = 'auto';
        passArgs = passArgs.slice(1);
      }
      // If the first positional is a flag or not a registered account, treat it as a harness arg
      if (targetAccount && (targetAccount.startsWith('-') || !getAccount(targetAccount))) {
        passArgs = [targetAccount, ...passArgs];
        targetAccount = undefined;
      }
      if (!launchModes(harness).includes(mode)) {
        console.error(chalk.red(`${mode} mode is not supported for "${harness}"`));
        process.exit(1);
      }
      if (!targetAccount && process.stdin.isTTY && process.stdout.isTTY) {
        const candidates = listLaunchCandidates(harness);
        if (candidates.length > 1) {
          // Aligned columns: account | window | quota left | time to reset | identity
          const rows = candidates.map(({ account: a, windows }) => ({ a, q: primaryQuota(windows) }));
          const width = (cells: string[]) => Math.max(0, ...cells.map((c) => c.length));
          const nameW = width(rows.map((r) => r.a.name));
          const labelW = width(rows.map((r) => r.q?.label ?? ''));
          const resetW = width(rows.map((r) => r.q?.reset ?? ''));
          const modes = launchModes(harness);
          const picked = await selectMenu(
            `Launch ${harness} with account`,
            rows.map(({ a, q }) => {
              const left = q ? `${q.leftPct}% left` : '';
              const leftColor = !q ? chalk.dim : q.leftPct >= 30 ? chalk.green : q.leftPct >= 10 ? chalk.yellow : chalk.red;
              return {
                label: a.name.padEnd(nameW),
                detail: [
                  chalk.dim((q?.label ?? '').padEnd(labelW)),
                  leftColor(left.padStart(9)),
                  (q?.reset ?? '').padEnd(resetW),
                ].join('  '),
                hint: [a.kind === 'env_key' ? a.provider : '', a.label ?? a.identity?.email ?? '']
                  .filter(Boolean)
                  .join(' · '),
                value: a.name,
              };
            }),
            'best first',
            modes.length > 1
              ? {
                  status: () => renderModeChoice(modes, mode),
                  keys: {
                    '\t': () => {
                      mode = modes[(modes.indexOf(mode) + 1) % modes.length]!;
                    },
                  },
                  hint: 'Tab mode',
                }
              : undefined,
          );
          if (!picked) process.exit(130);
          targetAccount = picked;
          if (mode !== 'default') console.log(chalk.dim(`  mode: ${mode}`));
        }
      }
      try {
        const code = await runHarness(harness, targetAccount, passArgs, { mode });
        process.exit(code);
      } catch (err: any) {
        console.error(chalk.red(err?.message ?? String(err)));
        process.exit(1);
      }
    });
}

program.commandsGroup('Usage and sessions:');
// --- Usage & Stats ---

registerUsage(program);

program
  .command('stats')
  .alias('stat')
  .description('Show token usage statistics from ~/.asx/stats.sqlite')
  .option('-d, --days <n>', 'Lookback days', '7')
  .option('-a, --account <name>', 'Filter by account')
  .option('-p, --provider <provider>', 'Filter by provider')
  .option('--json', 'Output JSON')
  .action((opts) => {
    const db = new StatsDb();
    try {
      const indexer = new TranscriptIndexer(db);
      indexer.scanAll();
      const summary = db.getStatsSummary(Number.parseInt(opts.days, 10) || 7, {
        account: opts.account,
        provider: providerArg(opts.provider),
      });
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
        return;
      }
      console.log(
        chalk.bold(`Last ${summary.days}d:`) +
          ` ${summary.totals.requests} requests | in=${summary.totals.inputTokens.toLocaleString()} out=${summary.totals.outputTokens.toLocaleString()} cached=${summary.totals.cachedTokens.toLocaleString()}`,
      );
      if (summary.byAccount.length > 0) {
        const table = new Table({ head: ['Account', 'Provider', 'Requests', 'Input', 'Output', 'Cached'] });
        for (const row of summary.byAccount) {
          table.push([
            row.accountName,
            row.provider,
            row.requests,
            row.inputTokens.toLocaleString(),
            row.outputTokens.toLocaleString(),
            row.cachedTokens.toLocaleString(),
          ]);
        }
        console.log(table.toString());
      }
    } finally {
      db.close();
    }
  });

// --- Unified Session Search (FTS5) ---

async function handleSessionSearch(queryParts: string[], opts: {
  account?: string;
  provider?: string;
  project?: string;
  limit: number;
  resume?: string;
  to?: string;
  json?: boolean;
}): Promise<void> {
  if (opts.to && opts.resume === undefined) throw new Error('--to needs --resume <ref>');
  if (opts.json && opts.resume !== undefined) throw new Error('Choose either --json or --resume <ref>');
  const query = queryParts.join(' ').trim();
  const limit = opts.limit;
  // Only take over the terminal when both input and output are interactive.
  if (
    process.stdin.isTTY && process.stdout.isTTY &&
    !opts.json &&
    opts.resume === undefined &&
    !opts.account &&
    !opts.provider &&
    !opts.project
  ) {
    // No query: show recent sessions right away instead of prompting for a search term
    await interactiveSessionSearchFlow(query, limit);
    return;
  }

  const db = new StatsDb();
  try {
    const indexer = new TranscriptIndexer(db);
    indexer.scanAll();
    const filters = { query, account: opts.account, provider: providerArg(opts.provider), project: opts.project };
    const ref = opts.resume;
    const row = ref && /^\d+$/.test(ref) ? Number(ref) : undefined;
    const hits = ref !== undefined && row === undefined
      ? db.searchSessions({ ...filters, idPrefix: ref, limit: 2 })
      : db.searchSessions({ ...filters, limit });

    if (ref !== undefined) {
      const target = row === undefined ? hits[0] : hits[row - 1];
      if (!target || !ref) throw new Error(`Session "${ref}" not found in search results`);
      if (row === undefined && hits.length > 1 && (target.sessionId !== ref || hits[1]!.sessionId === ref)) {
        throw new Error(`Multiple sessions match "${ref}". Use a longer ID or filter with --account.`);
      }
      db.close();
      const code = await resumeSession(target, opts.to);
      process.exit(code);
    }

    if (opts.json) {
      console.log(JSON.stringify(hits, null, 2));
      return;
    }

    if (hits.length === 0) {
      console.log(chalk.dim('No matching sessions found.'));
      return;
    }

    const table = new Table({
      head: ['#', 'Account', 'Provider', 'Project', 'Session', 'Title / Snippet'],
      colWidths: [5, 14, 9, 16, 12, 54],
      wordWrap: true,
    });
    hits.forEach((h, i) => {
      table.push([
        i + 1,
        h.accountName,
        h.provider,
        h.projectName || '-',
        h.sessionId.slice(0, 10),
        (h.snippet || h.title || h.firstPrompt || '').replace(/\s+/g, ' ').slice(0, 120),
      ]);
    });
    console.log(table.toString());
    console.log(chalk.dim('Tip: run with `--resume <# or sessionId>` to resume in the owning account profile.'));
  } finally {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
}

program
  .command('sessions [query...]')
  .aliases(['ss', 'search'])
  .description('Unified FTS5 search across all isolated account sessions (also: search)')
  .option('-a, --account <name>', 'Filter by account')
  .option('-p, --provider <provider>', 'Filter by provider')
  .option('--project <name>', 'Filter by project name')
  .option('-n, --limit <n>', 'Max results (1-200)', (raw) => {
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < 1 || n > 200) throw new InvalidArgumentError('Expected 1-200.');
    return n;
  }, 20)
  .option('-r, --resume <ref>', 'Resume by row number, session ID or unique ID prefix')
  .option('--to <account>', 'With --resume: continue the session with another account (another harness converts it)')
  .option('--json', 'Output JSON')
  .action(handleSessionSearch);

program.commandsGroup('Accounts:');
program
  .command('import [provider]')
  .description('Import existing host logins into isolated profiles')
  .option('--copy', 'Copy credentials instead of moving (keeps host default login)')
  .option('--dry-run', 'Show discovered host accounts without modifying anything')
  .option('-y, --yes', 'Non-interactive: import all unregistered host accounts using suggested names')
  .action(async (provider: string | undefined, opts) => {
    await runInteractiveImport({
      provider: providerArg(provider),
      copy: Boolean(opts.copy),
      dryRun: Boolean(opts.dryRun),
      yes: Boolean(opts.yes),
    });
  });

// --- Account registration ---

program
  .command('login [provider] [name]')
  .description(`Log in to a native provider (${listProviderIds().filter((p) => p !== 'zai').join(', ')})`)
  .option('-l, --label <label>', 'Display label')
  .option('--browser', 'Allow opening default browser during Claude login')
  .option('--email <email>', 'Pre-fill email hint for Claude login')
  .option('--sso', 'Use SSO flow for Claude login')
  .option('--from-live', 'Capture current live agy login without re-running agy login')
  .action(async (provider: string | undefined, name: string | undefined, opts) => {
    if ((!provider || !name) && !process.stdin.isTTY) {
      console.error(chalk.red('Usage: asx login <provider> <name>'));
      process.exit(1);
    }
    try {
      await interactiveLogin(providerArg(provider), name, {
        label: opts.label,
        openBrowser: Boolean(opts.browser),
        email: opts.email,
        sso: Boolean(opts.sso),
        fromLive: Boolean(opts.fromLive),
      });
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exit(1);
    }
  });

program
  .command('add [provider] [name]')
  .description('Register an API-key provider (e.g. zai)')
  .option('-k, --api-key <key>', 'API key')
  .option('--harness <harness>', 'Target harness (claude or codex)')
  .option('--base-url <url>', 'Custom API base URL')
  .option('--model <model>', 'Default model env var')
  .option('-l, --label <label>', 'Display label')
  .option('-e, --env <pair...>', 'Extra env vars in KEY=VALUE form')
  .action(async (provider: string | undefined, name: string | undefined, opts) => {
    if ((!provider || !name || !opts.apiKey) && !process.stdin.isTTY) {
      console.error(chalk.red('Usage: asx add <provider> <name> --api-key <key>'));
      process.exit(1);
    }
    const extraEnv: Record<string, string> = {};
    for (const pair of opts.env ?? []) {
      const idx = String(pair).indexOf('=');
      if (idx > 0) {
        extraEnv[String(pair).slice(0, idx)] = String(pair).slice(idx + 1);
      }
    }
    try {
      await interactiveAdd(provider, name, {
        apiKey: opts.apiKey,
        harness: opts.harness === 'codex' ? 'codex' : opts.harness === 'claude' ? 'claude' : undefined,
        baseUrl: opts.baseUrl,
        model: opts.model,
        label: opts.label,
        extraEnv,
      });
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exit(1);
    }
  });

program
  .command('list [provider]')
  .alias('ls')
  .description('List registered accounts')
  .option('--json', 'Output JSON')
  .action((provider: string | undefined, opts) => {
    const { accounts, active: activeNames } = loadAccountsFile(providerArg(provider));
    if (opts.json) {
      console.log(
        JSON.stringify(
          accounts.map((a) => ({
            name: a.name,
            provider: a.provider,
            kind: a.kind,
            label: a.label,
            active: getActiveAccountName(a.provider, activeNames) === a.name,
            disabled: Boolean(a.disabled),
            hasCredential: getAdapterForAccount(a).hasCredential(a),
          })),
          null,
          2,
        ),
      );
      return;
    }

    if (accounts.length === 0) {
      console.log(chalk.dim('No accounts registered. Run `asx login claude <name>` or `asx add zai <name> --api-key <key>`.'));
      return;
    }

    const table = new Table({
      head: ['Account', 'Provider', 'Kind', 'Label', 'Cred', 'Status'],
      style: { head: ['cyan'] },
    });

    for (const a of accounts) {
      const active = getActiveAccountName(a.provider, activeNames) === a.name;
      const hasCred = getAdapterForAccount(a).hasCredential(a);
      const pids =
        a.kind === 'single_slot' && a.provider === 'agy'
          ? active ? getRunningAgyPids() : []
          : getLiveProfilePids(a.profileDir ?? getProfileDir(a.provider, a.name));
      const status = a.disabled
        ? chalk.gray('disabled')
        : pids.length > 0
          ? chalk.yellow(`running (${pids.join(',')})`)
          : active
            ? chalk.green('active')
            : chalk.dim('idle');
      table.push([
        active ? chalk.bold(`* ${a.name}`) : `  ${a.name}`,
        a.provider,
        a.kind,
        a.label ?? a.identity?.email ?? '',
        hasCred ? chalk.green('ok') : chalk.red('missing'),
        status,
      ]);
    }
    console.log(table.toString());
  });

program
  .command('remove [name]')
  .alias('rm')
  .description('Remove an account and delete its isolated profile (interactive picker if name omitted)')
  .action(async (name: string | undefined) => {
    if (!name && !process.stdin.isTTY) {
      console.error(chalk.red('Usage: asx remove <name>'));
      process.exit(1);
    }
    try {
      await interactiveRemove(name);
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exit(1);
    }
  });

program
  .command('rename [oldName] [newName]')
  .alias('mv')
  .description('Rename an account')
  .action(async (oldName: string | undefined, newName: string | undefined) => {
    if ((!oldName || !newName) && !process.stdin.isTTY) {
      console.error(chalk.red('Usage: asx rename <oldName> <newName>'));
      process.exit(1);
    }
    try {
      await interactiveRename(oldName, newName);
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exit(1);
    }
  });

program
  .command('use [provider] [name]')
  .description('Set active account for a provider')
  .action(async (provider: string | undefined, name: string | undefined) => {
    if ((!provider || !name) && !process.stdin.isTTY) {
      console.error(chalk.red('Usage: asx use <provider> <name>'));
      process.exit(1);
    }
    try {
      await interactiveUse(providerArg(provider), name);
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exit(1);
    }
  });

program.commandsGroup('Background:');
// --- OS Background Service & Menubar ---

const serviceCmd = program.command('service').alias('svc').description('Manage OS background service (launchd / systemd --user)');

serviceCmd.commandsGroup('Installation:');
serviceCmd
  .command('install')
  .description('Install and start the OS background service')
  .action(() => {
    try {
      const res = installOsService();
      console.log(chalk.green(`Installed and started OS service (${res.platform}): ${res.configPath}`));
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exit(1);
    }
  });

serviceCmd
  .command('uninstall')
  .description('Stop and remove the OS background service')
  .action(() => {
    uninstallOsService();
    console.log(chalk.green('Uninstalled OS background service.'));
  });

serviceCmd.commandsGroup('Advanced (daemon only):');
serviceCmd
  .command('start')
  .description('Start the OS background service')
  .action(() => {
    startOsService();
    console.log(chalk.green('Started OS background service.'));
  });

serviceCmd
  .command('stop')
  .description('Stop the OS background service')
  .action(() => {
    stopOsService();
    console.log(chalk.green('Stopped OS background service.'));
  });

serviceCmd
  .command('status')
  .description('Show OS background service status')
  .action(async () => {
    const st = getOsServiceStatus();
    const port = loadSettings().daemonPort;
    let healthy = false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) });
      healthy = res.ok;
    } catch {
      healthy = false;
    }
    console.log(`Home:      ${getAsxHome()}`);
    console.log(`Service:   ${st.installed ? 'installed' : 'not installed'} (${st.configPath})`);
    console.log(`State:     ${st.running ? chalk.green('running') : chalk.yellow('stopped')}`);
    console.log(`HTTP API:  ${healthy ? chalk.green(`http://127.0.0.1:${port} (healthy)`) : chalk.red('unreachable')}`);
  });

program
  .command('start')
  .description('Start OS background service and macOS menubar app')
  .action(() => {
    startOsService();
    const mb = startMenubar();
    console.log(chalk.green(`ASX background service started${mb ? ' (+ menubar)' : ''}.`));
  });

program
  .command('stop')
  .description('Stop OS background service and macOS menubar app')
  .action(() => {
    stopMenubar();
    stopOsService();
    console.log(chalk.green('ASX background service stopped.'));
  });

program
  .command('restart')
  .description('Restart the background service and macOS menu bar')
  .action(async () => {
    stopMenubar();
    stopOsService();
    startOsService();
    if (process.platform === 'darwin') {
      const deadline = Date.now() + 3000;
      while (menubarRunning()) {
        if (Date.now() >= deadline) throw new Error('Service restarted but the previous menu bar did not exit');
        await Bun.sleep(100);
      }
    }
    const mb = startMenubar();
    console.log(chalk.green(`ASX background service restarted${mb ? ' (+ menubar)' : ''}.`));
  });

program
  .command('status')
  .alias('st')
  .description('Show ASX status')
  .action(async () => {
    await serviceCmd.parseAsync(['node', 'service', 'status']);
    if (process.platform === 'darwin') {
      console.log('Menu bar:  ' + (menubarRunning() ? chalk.green('running') : chalk.yellow('stopped')));
    }
  });

program.commandsGroup('Tools:');
program
  .command('ui')
  .alias('menu')
  .description('Open interactive inline menu')
  .action(async () => {
    await runInteractiveShell();
  });

registerCompletion(program);

// Completion words are data, including --help and any harness arguments.
if (process.argv[2] === '__complete') {
  try {
    for (const value of complete(program, process.argv.slice(3))) console.log(value);
  } catch {
    // A missing or malformed local account file must not interrupt typing.
  }
  process.exit(0);
}

if (process.argv.length <= 2) {
  program.outputHelp();
  process.exit(0);
}

/**
 * Commander treats `.option('--estimate [mode]')` greedily, which would swallow
 * a following positional target (`asx u c --estimate demo1`) or subcommand
 * (`asx u --estimate c`). Normalize bare `--estimate` before parsing so it only
 * consumes explicit estimate mode tokens (`linear` | `work` | `worktime`).
 */
function normalizeUsageEstimateArgv(argv: string[]): string[] {
  const cmd = argv[2];
  if (cmd !== 'usage' && cmd !== 'u') return argv;
  const out = argv.slice(0, 3);
  const modeRe = /^(linear|work|worktime|simple|text)$/i;
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (arg === '--estimate') {
      const next = argv[i + 1];
      if (next !== undefined && modeRe.test(next)) {
        out.push(`--estimate=${next}`);
        i++;
      } else {
        out.push('--estimate=linear');
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

program.parseAsync(normalizeUsageEstimateArgv(process.argv)).catch((err) => {
  console.error(chalk.red(err?.message ?? String(err)));
  process.exit(1);
});
