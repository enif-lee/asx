import { spawn } from 'node:child_process';
import path from 'node:path';
import { registerProfilePid } from '../platform/process.js';
import { switchAgyAccount } from '../providers/agy.js';
import { CLAUDE_SCRUB_ENV_VARS } from '../providers/claude.js';
import {
  getAccount,
  normalizeProvider,
  setActiveAccount,
  type AccountRecord,
} from '../store/accounts.js';
import { ensureDir } from '../store/fsutil.js';
import { getProfileDir } from '../store/paths.js';
import { loadSettings, type AsxSettings } from '../store/settings.js';
import { selectBestAccount } from './select.js';
import { ensureStatusline } from './statusline.js';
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

/** Modes selectable for a harness, in picker order. */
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
  options: { cwd?: string; shareSettings?: boolean; mode?: LaunchMode } = {},
): LaunchPlan {
  const normHarness = normalizeProvider(harness);
  const binary = HARNESS_BINARIES[normHarness];
  if (!binary) throw new Error(`Unknown harness "${harness}"`);
  const mode = options.mode ?? 'default';
  if (mode !== 'default') {
    const flags = MODE_ARGS[normHarness]?.[mode];
    if (!flags) throw new Error(`${mode} mode is not supported for "${normHarness}"`);
    extraArgs = [...flags, ...extraArgs];
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ASX_AGY_OAUTH_CLIENT_SECRET;
  const settings = loadSettings();
  const shouldShare = options.shareSettings ?? settings.shareSettings;
  const cwd = options.cwd ?? process.cwd();

  if (account.kind === 'env_key') {
    const cfg = account.envConfig;
    if (!cfg?.apiKey) throw new Error(`Account "${account.name}" has no apiKey configured`);

    const profileDir = getProfileDir(account.provider, account.name);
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
  } else if (normHarness === 'codex') {
    delete env.OPENAI_API_KEY;
    syncSharedSettings('codex', profileDir, shouldShare);
    env.CODEX_HOME = profileDir;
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

export async function runHarness(
  harness: string,
  accountName?: string,
  extraArgs: string[] = [],
  options: { cwd?: string; shareSettings?: boolean; mode?: LaunchMode } = {},
): Promise<number> {
  const account = resolveLaunchAccount(harness, accountName);
  const normHarness = normalizeProvider(harness);

  if (account.kind === 'single_slot' && normHarness === 'agy') {
    await switchAgyAccount(account.name);
  } else {
    try {
      setActiveAccount(account.provider, account.name);
    } catch {
      // non-fatal
    }
  }

  const plan = buildLaunchPlan(normHarness, account, extraArgs, options);
  if (['codex', 'claude', 'agy'].includes(normHarness)) {
    ensureStatusline(account);
    plan.env.ASX_ACCOUNT = account.name;
    plan.env.ASX_LAUNCH_MODE = options.mode ?? 'default';
  }

  return new Promise<number>((resolve, reject) => {
    const child = spawn(plan.binary, plan.args, {
      stdio: 'inherit',
      env: plan.env,
      cwd: plan.cwd,
    });

    const unregister =
      plan.profileDir && child.pid ? registerProfilePid(plan.profileDir, child.pid) : () => {};

    child.on('error', (err) => {
      unregister();
      reject(new Error(`Failed to launch "${plan.binary}": ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      unregister();
      if (signal) resolve(128);
      else resolve(code ?? 0);
    });
  });
}
