#!/usr/bin/env bun
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import Table from 'cli-table3';
import { Argument, Command, InvalidArgumentError, Option } from 'commander';
import { interactiveConfig, setSystemSessions } from './ui/config.js';
import { registerAliases } from './ui/aliases.js';
import { HARNESS_ABBREVIATIONS, launchMatches, providerArg } from './ui/providers.js';
import { TranscriptIndexer } from './daemon/transcript-indexer.js';
import { syncStatuslines } from './launcher/statusline.js';
import { launchDesktop } from './launcher/desktop.js';
import { loadSettings, permitModes, sessionModes, updateSettings } from './store/settings.js';
import { defaultLaunchMode, launchModes, runHarness, type LaunchMode } from './launcher/run.js';
import { listLaunchCandidates, primaryQuota } from './launcher/select.js';
import { startTray, stopTray, trayPid } from './platform/linux-tray.js';
import { getOsServiceStatus, manageOsService } from './platform/os-service.js';
import { getLiveProfilePids, getRunningAgyPids } from './platform/process.js';
import { getAdapterForAccount, listProviderIds } from './providers/index.js';
import {
  accountHarness, getAccount, updateAccount,
  listAccounts,
  getActiveAccountName,
  loadAccountsFile,
  normalizeProvider,
} from './store/accounts.js';
import { resumeSession } from './sessions/transfer.js';
import { getAsxHome, getProfileDir } from './store/paths.js';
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
import { metrics } from './stats/render.js';
import { views, runStats } from './stats/report.js';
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
  .description('Multi-account manager & isolated launcher (Bun 1.5.0, ~/.asx)')
  .version('2.0.0')
  .enablePositionalOptions();

program.commandsGroup('Launch:');
program.command('desktop <account>')
  .description('Launch an isolated Codex or Claude desktop profile (macOS, experimental)')
  .action(launchDesktop);

const config = program.command('config')
  .description('View and edit ASX settings with the arrow keys')
  .action(interactiveConfig);
config.command('statusline')
  .description('Show or toggle the ASX statusline for Codex, Claude and AGY (default on)')
  .addArgument(new Argument('[state]', 'Automatic statusline installation').choices(['on', 'off']))
  .action((state?: string) => {
    if (state !== undefined) syncStatuslines(state === 'on');
    console.log(loadSettings().statusline ? 'on' : 'off');
  });

config.command('sessions')
  .description('Set the default Codex session store or override it for a native account')
  .argument('[mode]', 'isolated, shared, or inherit (account only)')
  .option('-a, --account <name>', 'Native Codex account')
  .action((mode: string | undefined, opts: { account?: string }) => {
    const account = opts.account && getAccount(opts.account);
    if (opts.account !== undefined && (!account || account.provider !== 'codex' || account.kind !== 'native_profile')) {
      throw new Error('Choose a native Codex account');
    }
    if (mode !== undefined && mode !== 'shared' && mode !== 'isolated' && !(account && mode === 'inherit')) {
      throw new Error('Choose isolated or shared, or inherit with --account');
    }
    if (account) {
      const result = mode === undefined ? account : updateAccount(account.name, a => ({
        ...a, sessions: mode === 'shared' || mode === 'isolated' ? mode : undefined,
      }));
      console.log(result.sessions ?? loadSettings().sessions);
    } else {
      console.log(mode === 'isolated' || mode === 'shared' ? updateSettings({ sessions: mode }).sessions : loadSettings().sessions);
    }
  });

config.command('system-sessions')
  .description('Include default homes in local session search (default on)')
  .addArgument(new Argument('[state]').choices(['on', 'off']))
  .action((state?: string) => {
    if (state !== undefined) setSystemSessions(state === 'on');
    console.log(loadSettings().systemSessions ? 'on' : 'off');
  });

config.command('permit')
  .description('Show or set the global launch mode (bypass skips approval prompts)')
  .addArgument(new Argument('[mode]', 'Global launch mode').choices(permitModes))
  .action((permit?: LaunchMode) => {
    const settings = permit === undefined ? loadSettings() : updateSettings({ permit });
    console.log(settings.permit);
  });

// --- Isolated Harness Launchers ---

for (const [harness, abbr] of Object.entries(HARNESS_ABBREVIATIONS)) {
  program
    .command(`${harness} [account] [args...]`)
    .alias(abbr)
    .description(`Launch ${harness} in an isolated profile`)
    .option('-b, --bypass', 'Bypass mode: inject the full-access (skip approvals) flag for this harness')
    .option('--no-bypass', 'Use normal permissions once (place before or immediately after the account name)')
    .option('-o', 'Skip the picker and select the account with the highest cached remaining percentage')
    .option('--auto', "Use the harness's automatic approval-review mode once")
    .allowUnknownOption(true)
    .passThroughOptions()
    .action(async (account: string | undefined, args: string[], opts: { bypass?: boolean; auto?: boolean; o?: boolean }) => {
      const matches = account ? launchMatches(harness, account) : [];
      let targetAccount = matches.length === 1 ? matches[0] : undefined;
      let passArgs = args ?? [];
      let autoSelect = opts.o;
      let mode: LaunchMode = opts.auto ? 'auto'
        : opts.bypass === undefined ? defaultLaunchMode(harness)
        : opts.bypass ? 'bypass' : 'default';
      // Commander passes everything after the first positional through. Only
      // consume ASX flags directly after a recognized account or prefix.
      while (matches.length && passArgs.length) {
        const flag = passArgs[0];
        if (flag === '-o') autoSelect = true;
        else if (flag === '-b' || flag === '--bypass') mode = 'bypass';
        else if (flag === '--no-bypass') mode = 'default';
        else if (flag === '--auto') mode = 'auto';
        else break;
        passArgs = passArgs.slice(1);
      }
      if (account && !matches.length) passArgs = [account, ...passArgs];
      if (!launchModes(harness).includes(mode)) {
        console.error(chalk.red(`${mode} mode is not supported for "${harness}"`));
        process.exit(1);
      }
      const interactive = process.stdin.isTTY && process.stdout.isTTY;
      if (matches.length > 1 && !interactive && !autoSelect) {
        throw new Error(`Ambiguous ${harness} account "${account}": ${matches.join(', ')}`);
      }
      if (autoSelect || (!targetAccount && interactive)) {
        const candidates = listLaunchCandidates(harness)
          .filter(({ account }) => !matches.length || matches.includes(account.name));
        if (!candidates.length) throw new Error(`No matching accounts available for ${harness}`);
        const now = Date.now();
        const rows = candidates.map(({ account: a, windows }) => ({ a, q: primaryQuota(windows, now) }));
        if (autoSelect) {
          // Keep picker order on ties, including when all quotas are unknown.
          const best = rows.reduce((a, b) => (b.q?.leftPct ?? -1) > (a.q?.leftPct ?? -1) ? b : a);
          targetAccount = best.a.name;
        } else if (rows.length === 1) {
          targetAccount = rows[0]!.a.name;
        } else {
          // Aligned columns: account | window | quota left | time to reset | identity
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
  .description('Show token usage and estimated API cost by provider, account and model')
  .addArgument(new Argument('[view]', 'Group usage by date or show a chart').choices(views))
  .option('-d, --days <n>', 'Lookback days (default 7, or 4 calendar weeks for weekly)')
  .option('--daily', 'Group by local calendar day, including today')
  .option('--weekly', 'Group by local week starting Monday')
  .option('--cost', 'Chart estimated API cost in USD')
  .addOption(new Option('--metric <metric>', 'Chart metric (default tokens)').choices(metrics))
  .option('-a, --account <name>', 'Filter by profile name or system:<provider>')
  .option('-p, --provider <provider>', 'Filter by provider')
  .option('--json', 'Output all breakdowns as JSON')
  .action((view, opts) => runStats({ ...opts, view, provider: providerArg(opts.provider) }));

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
      colWidths: [5, 17, 10, 16, 12, 54],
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
  .description('Search profile and system sessions (also: search)')
  .option('-a, --account <name>', 'Filter by account')
  .option('-p, --provider <provider>', 'Filter by provider')
  .option('--project <name>', 'Filter by project name')
  .option('-n, --limit <n>', 'Max results (1-200)', (raw) => {
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < 1 || n > 200) throw new InvalidArgumentError('Expected 1-200.');
    return n;
  }, 20)
  .option('-r, --resume <ref>', 'Resume by row number, session ID or unique ID prefix')
  .option('--to <account>', 'Resume with an eligible account (Codex requires a shared default-home session)')
  .option('--json', 'Output JSON')
  .action(handleSessionSearch);

program.commandsGroup('Accounts:');
registerAliases(program);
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
  .option('--claudeai', 'Use a Claude subscription')
  .option('--console', 'Use Anthropic Console')
  .option('--long-lived', 'Read a Claude setup token from CLAUDE_CODE_OAUTH_TOKEN, prompt or stdin')
  .option('--device-auth', 'Use device-code authentication for Codex or Grok')
  .option('--with-api-key', 'Read a Codex API key from stdin')
  .option('--with-access-token', 'Read a Codex access token from stdin')
  .option('--oauth', 'Force browser authentication for Grok')
  .option('--force-manual-token-flow', 'Paste a Devin token instead of opening a browser')
  .option('--from-live', 'Capture the current agy login without starting agy')
  .action(async (provider: string | undefined, name: string | undefined, opts) => {
    if ((!provider || !name) && !process.stdin.isTTY) {
      console.error(chalk.red('Usage: asx login <provider> <name>'));
      process.exit(1);
    }
    try {
      await interactiveLogin(providerArg(provider), name, opts);
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exit(1);
    }
  });

program
  .command('add [provider] [name]')
  .description('Register an API-key provider (e.g. zai)')
  .option('-k, --api-key <key>', 'API key')
  .option('--harness <harness>', 'Target harness (claude or codex)', value => {
    if (value !== 'claude' && value !== 'codex') throw new InvalidArgumentError('Expected claude or codex');
    return value;
  })
  .option('--base-url <url>', 'Custom API base URL')
  .option('--model <model>', 'Default model env var')
  .option('-l, --label <label>', 'Display label')
  .option('-e, --env <pair...>', 'Extra env vars in KEY=VALUE form')
  .action(async (provider: string | undefined, name: string | undefined, opts) => {
    const key = opts.apiKey ?? (provider && normalizeProvider(provider) === 'zai' ? process.env.ASX_ZAI_API_KEY : undefined);
    if ((!provider || !name || !key?.trim()) && !process.stdin.isTTY) {
      console.error(chalk.red('Usage: asx add <provider> <name> --api-key <key>'));
      process.exit(1);
    }
    const extraEnv: Record<string, string> = {};
    for (const pair of opts.env ?? []) {
      const idx = String(pair).indexOf('=');
      if (idx < 1) throw new Error('Expected --env KEY=VALUE');
      extraEnv[String(pair).slice(0, idx)] = String(pair).slice(idx + 1);
    }
    try {
      await interactiveAdd(provider, name, {
        apiKey: key,
        harness: opts.harness,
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
            alias: a.alias,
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

const serviceCmd = program.command('service').alias('svc').description('Manage the background daemon (launchd / systemd --user / direct process)');

for (const [action, description] of [
  ['install', 'Install and start the service, or run directly without systemd'],
  ['uninstall', 'Stop and remove the background service'],
  ['start', 'Start the daemon'],
  ['stop', 'Stop the daemon'],
  ['restart', 'Restart the daemon'],
] as const) {
  serviceCmd.command(action).description(description).action(async () => {
    console.log(chalk.green(await manageOsService(action)));
  });
}

async function showServiceStatus() {
  const st = await getOsServiceStatus();
  const registration = st.installed === null ? 'unknown' : st.installed ? 'installed' : 'not installed';
  console.log(`Home:      ${getAsxHome()}`);
  console.log(`Manager:   ${st.manager}`);
  console.log(`Service:   ${registration} (${st.configPath})`);
  console.log(`State:     ${st.running ? chalk.green('running') : chalk.yellow('stopped')}${st.pid ? ` (PID ${st.pid})` : ''}`);
  console.log(`HTTP API:  ${st.healthy ? chalk.green(`${st.url} (healthy)`) : chalk.red('unreachable or mismatched')}`);
}

serviceCmd.command('status').description('Show OS background service status').action(showServiceStatus);

for (const action of ['start', 'stop', 'restart'] as const) {
  program.command(action)
    .description(`${action[0].toUpperCase() + action.slice(1)} the background daemon and desktop indicator`)
    .action(async () => {
      if (action !== 'start') {
        if (process.platform === 'linux') await stopTray();
        else stopMenubar();
      }
      console.log(chalk.green(await manageOsService(action)));
      if (action === 'stop') return;
      if (process.platform === 'darwin' && action === 'restart') {
        const deadline = Date.now() + 3000;
        while (menubarRunning()) {
          if (Date.now() >= deadline) throw new Error('Service restarted but the previous menu bar did not exit');
          await Bun.sleep(100);
        }
      }
      if (process.platform === 'linux') await startTray();
      else if (startMenubar()) console.log(chalk.green('Menu bar started.'));
    });
}

program
  .command('status')
  .alias('st')
  .description('Show ASX status')
  .action(async () => {
    await showServiceStatus();
    if (process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY || trayPid())) {
      console.log('Tray:      ' + (trayPid() ? chalk.green('running') : chalk.yellow('stopped')));
    }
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

// Resolve shell shortcuts at invocation so renaming an account never launches a stale name.
async function main() {
  const argv = normalizeUsageEstimateArgv(process.argv);
  if (argv[2]?.startsWith('@')) {
    const shortcut = argv[2].slice(1);
    const account = listAccounts().find((a) => a.alias === shortcut && !a.disabled);
    if (!account) throw new Error(`Unknown or disabled account alias: ${shortcut}`);
    argv.splice(2, 1, accountHarness(account), account.name);
  }
  await program.parseAsync(argv);
}

main().catch((err) => {
  console.error(chalk.red(err?.message ?? String(err)));
  process.exit(1);
});
