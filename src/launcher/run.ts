import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { registerProfilePid } from '../platform/process.js';
import { switchAgyAccount } from '../providers/agy.js';
import { CLAUDE_SCRUB_ENV_VARS, claudeSetupToken } from '../providers/claude.js';
import {
  getAccount,
  normalizeProvider,
  setActiveAccount,
  withRegistrationGuard,
  type AccountRecord,
} from '../store/accounts.js';
import { ensureDir } from '../store/fsutil.js';
import { withDirLockSync } from '../store/lock.js';
import { getAgySlotLock, getProfileDir, systemHomes } from '../store/paths.js';
import { loadSettings, type AsxSettings } from '../store/settings.js';
import { selectBestAccount } from './select.js';
import { ensureStatusline } from './statusline.js';
import { prepareCodexLogin, sharedCodexHome, sharesCodexSessions } from './codex-sessions.js';
import { syncSharedSettings } from './share.js';

export interface LaunchPlan {
  binary: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  profileDir?: string;
  account: AccountRecord;
}

const HARNESS_BINARIES: Record<string, string> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'agy',
  grok: 'grok',
  devin: 'devin',
  pi: 'pi',
  gemini: 'gemini',
};

export type LaunchMode = AsxSettings['permit'];

/**
 * Approval-mode flags per harness. Only flags the CLI actually accepts (checked via --help).
 * auto = the harness's own automatic approval review; bypass = full access, no approvals.
 */
const MODE_ARGS: Record<string, Partial<Record<LaunchMode, string[]>>> = {
  claude: { auto: ['--permission-mode', 'auto'], bypass: ['--dangerously-skip-permissions'] },
  codex: { auto: ['--approve-for-me'], bypass: ['--yolo'] },
  agy: { auto: ['--mode', 'auto'], bypass: ['--dangerously-skip-permissions'] },
  grok: { auto: ['--permission-mode', 'auto'], bypass: ['--always-approve'] },
  devin: { auto: ['--permission-mode', 'smart'], bypass: ['--permission-mode', 'dangerous'] },
};

/** Modes selectable for a harness; always starts with 'default' (no flag injected). */
export function launchModes(harness: string): LaunchMode[] {
  const modes = MODE_ARGS[normalizeProvider(harness)] ?? {};
  return ['default', ...(['auto', 'bypass'] as const).filter((m) => modes[m])];
}

export function defaultLaunchMode(harness: string): LaunchMode {
  const mode = loadSettings().permit;
  return launchModes(harness).includes(mode) ? mode : 'default';
}

export function resolveLaunchAccount(
  harness: string,
  accountName?: string,
): AccountRecord {
  const normHarness = normalizeProvider(harness);
  if (accountName) {
    const exact = getAccount(accountName);
    if (!exact) throw new Error(`Account "${accountName}" not found. Run: asx list`);
    if (exact.kind === 'env_key') {
      return exact;
    }
    if (normalizeProvider(exact.provider) !== normHarness) {
      throw new Error(
        `Account "${accountName}" belongs to "${exact.provider}", not "${normHarness}". Cross-harness proxying is not supported in asx v2.`,
      );
    }
    return exact;
  }

  const chosen = selectBestAccount(normHarness);
  if (!chosen) {
    throw new Error(`No accounts registered for "${normHarness}". Run: asx login ${normHarness} <name>`);
  }
  return chosen;
}

export function buildLaunchPlan(
  harness: string,
  account: AccountRecord,
  extraArgs: string[] = [],
  options: { cwd?: string; shareSettings?: boolean; mode?: LaunchMode; isolatedSession?: boolean } = {},
): LaunchPlan {
  const normHarness = normalizeProvider(harness);
  const binary = HARNESS_BINARIES[normHarness];
  if (!binary) throw new Error(`Unknown harness "${harness}"`);
  const authCommand = extraArgs[0] === 'login' || extraArgs[0] === 'logout';
  const mode = options.mode ?? 'default';
  if (mode !== 'default') {
    const flags = MODE_ARGS[normHarness]?.[mode];
    if (!flags) throw new Error(`${mode} mode is not supported for "${normHarness}"`);
    extraArgs = [...flags, ...extraArgs];
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ASX_AGY_OAUTH_CLIENT_SECRET;
  delete env.ASX_ZAI_API_KEY;
  delete env.PI_AUTH_JSON;
  if (normHarness === 'codex') delete env.CODEX_SQLITE_HOME;
  const settings = loadSettings();
  const shouldShare = options.shareSettings ?? settings.shareSettings;
  const cwd = options.cwd ?? process.cwd();

  if (account.name === 'system:' + normHarness && systemHomes[normHarness]) {
    const home = systemHomes[normHarness]();
    if (normHarness === 'codex') {
      env.CODEX_HOME = home;
      delete env.OPENAI_API_KEY;
    } else if (normHarness === 'claude') {
      for (const k of CLAUDE_SCRUB_ENV_VARS) delete env[k];
      env.CLAUDE_CONFIG_DIR = home;
      delete env.ANTHROPIC_CONFIG_DIR;
    } else if (normHarness === 'grok') env.GROK_HOME = home;
    else if (normHarness === 'gemini') delete env.GEMINI_CLI_HOME;
    delete env.ASX_ACCOUNT;
    delete env.ASX_LAUNCH_MODE;
    return { binary, args: extraArgs, env, cwd, account };
  }

  if (account.kind === 'env_key') {
    const cfg = account.envConfig;
    if (!cfg?.apiKey) throw new Error(`Account "${account.name}" has no apiKey configured`);

    const profileDir = account.profileDir ?? getProfileDir(account.provider, account.name);
    ensureDir(profileDir, 0o700);

    if (normHarness === 'claude') {
      for (const k of CLAUDE_SCRUB_ENV_VARS) delete env[k];
      syncSharedSettings('claude', profileDir, shouldShare);
      env.CLAUDE_CONFIG_DIR = profileDir;
      env.ANTHROPIC_CONFIG_DIR = path.join(profileDir, 'anthropic');
      env.ANTHROPIC_AUTH_TOKEN = cfg.apiKey;
      if (cfg.baseUrl) env.ANTHROPIC_BASE_URL = cfg.baseUrl;
    } else if (normHarness === 'codex') {
      delete env.OPENAI_API_KEY;
      syncSharedSettings('codex', profileDir, shouldShare);
      env.CODEX_HOME = profileDir;
      env.OPENAI_API_KEY = cfg.apiKey;
      if (cfg.baseUrl) env.OPENAI_BASE_URL = cfg.baseUrl;
    } else {
      throw new Error(`env_key account "${account.name}" is only supported with claude or codex harnesses`);
    }

    if (cfg.env) {
      for (const [k, v] of Object.entries(cfg.env)) {
        env[k] = v;
      }
    }

    return { binary, args: extraArgs, env, cwd, profileDir, account };
  }

  if (account.kind === 'single_slot' && normHarness === 'agy') {
    return { binary, args: extraArgs, env, cwd, account };
  }

  // Native profile isolation
  const profileDir = account.profileDir ?? getProfileDir(normHarness, account.name);
  ensureDir(profileDir, 0o700);

  if (normHarness === 'claude') {
    for (const k of CLAUDE_SCRUB_ENV_VARS) delete env[k];
    syncSharedSettings('claude', profileDir, shouldShare);
    env.CLAUDE_CONFIG_DIR = profileDir;
    env.ANTHROPIC_CONFIG_DIR = path.join(profileDir, 'anthropic');
    const token = claudeSetupToken(profileDir);
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  } else if (normHarness === 'codex') {
    delete env.OPENAI_API_KEY;
    syncSharedSettings('codex', profileDir, shouldShare);
    if (authCommand) prepareCodexLogin(profileDir);
    env.CODEX_HOME = !authCommand && !options.isolatedSession && sharesCodexSessions(account, settings)
      ? sharedCodexHome(profileDir) : profileDir;
  } else if (normHarness === 'grok') {
    env.GROK_HOME = profileDir;
  } else if (normHarness === 'devin') {
    const dataDir = path.join(profileDir, 'data');
    const configDir = path.join(profileDir, 'config');
    ensureDir(dataDir, 0o700);
    ensureDir(configDir, 0o700);
    env.XDG_DATA_HOME = dataDir;
    env.XDG_CONFIG_HOME = configDir;
  } else if (normHarness === 'pi') {
    env.PI_CODING_AGENT_DIR = profileDir;
  }

  return { binary, args: extraArgs, env, cwd, profileDir, account };
}

function codexWorkingDirectory({ cwd, args }: LaunchPlan): string {
  for (const [i, arg] of args.entries()) {
    if (arg === '--') break;
    if (arg === '-C' || arg === '--cd') return path.resolve(cwd, args[i + 1] ?? '.');
    if (arg.startsWith('--cd=')) return path.resolve(cwd, arg.slice(5));
    if (arg.startsWith('-C')) return path.resolve(cwd, arg.slice(2).replace(/^=/, ''));
  }
  return path.resolve(cwd);
}

export async function runHarness(
  harness: string,
  accountName?: string,
  extraArgs: string[] = [],
  options: { cwd?: string; shareSettings?: boolean; mode?: LaunchMode; isolatedSession?: boolean } = {},
): Promise<number> {
  const normHarness = normalizeProvider(harness);
  const system = accountName === 'system:' + normHarness && !!systemHomes[normHarness];
  const account: AccountRecord = system
    ? { name: accountName!, provider: normHarness, kind: 'native_profile', addedAt: '' }
    : resolveLaunchAccount(harness, accountName);

  function launch(current: AccountRecord) {
    const plan = buildLaunchPlan(normHarness, current, extraArgs, options);
    if (!system && ['codex', 'claude', 'agy'].includes(normHarness)) {
      ensureStatusline(current);
      plan.env.ASX_ACCOUNT = current.name;
      plan.env.ASX_LAUNCH_MODE = options.mode ?? 'default';
    }
    return spawnHarness(plan, opensTui(extraArgs));
  }

  if (system && normHarness === 'agy') {
    return withDirLockSync(getAgySlotLock(), () => launch(account), 0, 15_000);
  }
  if (system) return launch(account);
  if (account.kind === 'single_slot' && normHarness === 'agy') {
    let exit!: Promise<number>;
    await switchAgyAccount(account.name, {
      onSwitched: current => { exit = launch(current); },
    });
    return exit;
  }

  // Release the guard as soon as the child PID has been published.
  return withRegistrationGuard(account.name, () => {
    const current = resolveLaunchAccount(normHarness, account.name);
    setActiveAccount(current.provider, current.name);
    return launch(current);
  });
}

/** False for print mode and possible subcommands, which may prompt for echoed input. */
function opensTui(args: string[]): boolean {
  const first = args[0];
  return (!first || first.startsWith('-') || first === 'resume' || first === 'fork')
    && !args.includes('-p') && !args.includes('--print');
}

/** Changing the terminal from a background job would stop asx with SIGTTOU. */
function inForeground(): boolean {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(process.pid)], { encoding: 'utf8' });
  return !!stdout?.includes('+');
}

/**
 * Harnesses leave raw mode up to a second before they exit, so a late terminal report
 * (focus-in, ESC[I) is echoed as "^[[I". Keep echo off until the harness is gone, then
 * drop what is left in the input queue.
 */
function muteTerminalEcho(): () => Promise<void> {
  const input = process.stdin;
  if (!input.isTTY || !process.stdout.isTTY || !inForeground()) return async () => {};
  const stty = (...args: string[]) =>
    spawnSync('stty', args, { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' });
  const saved = stty('-g').stdout?.trim();
  if (!saved) return async () => {};
  stty('-echo');
  return async () => {
    if (!inForeground()) return;
    const discard = () => {};
    input.on('data', discard);
    input.setRawMode(true);
    input.resume();
    await Bun.sleep(50);
    input.pause();
    input.off('data', discard);
    input.setRawMode(false);
    stty(saved);
  };
}

function spawnHarness(plan: LaunchPlan, tui: boolean): Promise<number> {
  const restoreEcho = tui ? muteTerminalEcho() : async () => {};
  return new Promise<number>((resolve, reject) => {
    const child = spawn(plan.binary, plan.args, {
      stdio: 'inherit',
      env: plan.env,
      cwd: plan.cwd,
    });

    const terminalCwd = plan.binary === 'codex' ? codexWorkingDirectory(plan) : undefined;
    const bypass = terminalCwd && plan.args.some((arg, i) =>
      (arg === '--yolo' || arg === '--dangerously-bypass-approvals-and-sandbox') && !plan.args.slice(0, i).includes('--'));
    const unregister = plan.profileDir && child.pid
      ? registerProfilePid(plan.profileDir, child.pid, terminalCwd, !!bypass) : () => {};

    child.on('error', (err) => {
      unregister();
      void restoreEcho().then(() => reject(new Error(`Failed to launch "${plan.binary}": ${err.message}`)));
    });
    child.on('exit', async (code, signal) => {
      unregister();
      await restoreEcho();
      if (signal) resolve(128);
      else resolve(code ?? 0);
    });
  });
}
