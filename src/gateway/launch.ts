import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import chalk from 'chalk';
import { ensureGatewayRunning } from './daemon.js';
import { dlog } from '../utils/log.js';
import { injectProxyEndpoint } from '../proxy/inject.js';
import { defaultHarnessProfile, virtualModelIdsForLaunch, visibleVirtualModels, buildVirtualModels } from './models.js';
import { getAccountByName } from '../storage/account-store.js';

export interface LaunchGatewayOptions {
  bypass?: boolean;
  debug?: boolean;
  cwd?: string;
}

export async function setupAgentProxyEnv(
  frontend: string,
  backendProfile: string,
  gatewayUrl = 'http://127.0.0.1:8080'
): Promise<{ env: NodeJS.ProcessEnv; tempDir: string; cleanup: () => void }> {
  const normFront = frontend.toLowerCase();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `asx-gw-${normFront}-`));
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Inherited harness homes would skip scratch isolation and can overwrite the
  // user's real config.toml. Always launch from a fresh temp home; shareHarnessHome
  // still symlinks sessions/hooks from ~/.grok etc.
  for (const key of ['GROK_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'CURSOR_CONFIG_DIR']) {
    delete env[key];
  }

  if (backendProfile) {
    env.ASX_ACTIVE_PROFILE = backendProfile;
    env.ANTHROPIC_CUSTOM_HEADERS = `X-ASX-Profile: ${backendProfile}`;
    env.X_ASX_PROFILE = backendProfile;
  }

  const acct = backendProfile ? getAccountByName(backendProfile) : undefined;
  const backendProvider = acct?.provider || (backendProfile.includes('codex') ? 'codex' : undefined);
  const virtuals = visibleVirtualModels(buildVirtualModels());
  const ordered = backendProfile
    ? [...virtuals.filter((m) => m.accountName === backendProfile), ...virtuals.filter((m) => m.accountName !== backendProfile)]
    : virtuals;
  // Keep effort/context-window metadata so injected harness configs (codex
  // models.json, grok config.toml, pi models.json) get per-model values
  // instead of flat fallbacks.
  const launchModels = ordered.map((m) => ({
    id: m.id,
    model: m.realModel,
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.efforts ? { efforts: m.efforts } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
  }));
  const modelAliases = new Map(virtuals.map((m) => [m.id, m.realModel]));
  // Grok's web_search sub-requests need a backend that executes search
  // server-side; only grok accounts do, so pin the aux slot to one if present.
  const webSearchModel = virtuals.find((m) => m.provider === 'grok')?.id;

  await injectProxyEndpoint(
    frontend,
    env,
    gatewayUrl,
    tempDir,
    backendProvider,
    undefined,
    launchModels,
    modelAliases,
    { webSearch: webSearchModel },
  );

  const cleanup = () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (e: any) {
      dlog(`[launch:cleanup] error removing ${tempDir}: ${e?.message}`);
    }
  };

  return { env, tempDir, cleanup };
}

export const CURSOR_AGENT_LOCAL_HINT =
  '`agent-local` 설치에 실패했습니다. `ASX_CURSOR_AGENT_LOCAL=<path>` 또는 https://cursor.com/internal-local-install';

/** Official Cursor Agent Local installer (not `cursor.com/install` / vault `cursor-agent`). */
export function cursorAgentLocalInstallUrl(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return 'https://cursor.com/internal-local-install?win32=true&channel=prod';
  }
  const osId = platform === 'linux' ? 'linux' : 'darwin';
  return `https://cursor.com/internal-local-install?${osId}=true&channel=prod`;
}

function runInherited(command: string, args: string[], timeoutMs = 300_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: process.env, stdio: 'inherit' });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('agent-local install timed out'));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`installer exited ${code ?? 'null'}`));
    });
  });
}

export async function installCursorAgentLocal(): Promise<void> {
  const url = cursorAgentLocalInstallUrl();
  if (process.platform === 'win32') {
    await runInherited('powershell', ['-NoProfile', '-Command', `irm '${url}' | iex`]);
    return;
  }
  await runInherited('bash', ['-lc', `curl -fsSL '${url}' | bash`]);
}

function whichFile(cmd: string, pathEnv?: string): string | undefined {
  for (const dir of (pathEnv || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return undefined;
}

const PRIVATE_INFERENCE_BINS = [
  'Contents/Resources/bin/agent-local',
  'Contents/Resources/app/bin/agent-local',
  'Contents/MacOS/agent-local',
  'Contents/Resources/agent-local',
];

function wellKnownCursorAgentLocal(env: NodeJS.ProcessEnv): string | undefined {
  const home = (env.HOME || os.homedir()).trim();
  for (const name of ['agent-local', 'cursor-agent-local']) {
    const candidate = path.join(home, '.local', 'bin', name);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return undefined;
}

function prependLocalBin(env: NodeJS.ProcessEnv): void {
  const home = (env.HOME || os.homedir()).trim();
  const localBin = path.join(home, '.local', 'bin');
  const parts = (env.PATH || '').split(path.delimiter).filter(Boolean);
  if (!parts.includes(localBin)) env.PATH = [localBin, ...parts].join(path.delimiter);
}

/** Resolve Cursor Agent Local (`agent-local`). Stock `cursor-agent` (vault login) cannot use a custom base-url. */
export function resolveCursorAgentLocal(env: NodeJS.ProcessEnv = process.env): string | undefined {
  // ASX override, then cursor-local-acp's AGENT_LOCAL_COMMAND, then PATH names.
  for (const key of ['ASX_CURSOR_AGENT_LOCAL', 'AGENT_LOCAL_COMMAND']) {
    const override = (env[key] || '').trim();
    if (override && fs.existsSync(override)) return override;
  }
  for (const name of ['agent-local', 'cursor-agent-local']) {
    const found = whichFile(name, env.PATH);
    if (found) return found;
  }
  const local = wellKnownCursorAgentLocal(env);
  if (local) return local;
  const apps = [
    '/Applications/Cursor Private Inference.app',
    path.join(os.homedir(), 'Applications/Cursor Private Inference.app'),
  ];
  for (const app of apps) {
    for (const rel of PRIVATE_INFERENCE_BINS) {
      const candidate = path.join(app, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function isCursorFrontend(frontend: string): boolean {
  const n = frontend.toLowerCase();
  return n === 'cursor' || n === 'cursor-agent';
}

function hasFlag(args: string[], names: string[]): boolean {
  return args.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));
}

export function getAgentBinary(frontend: string, env: NodeJS.ProcessEnv = process.env): string {
  const norm = frontend.toLowerCase();
  if (norm.includes('claude')) return 'claude';
  if (norm === 'codex') return 'codex';
  if (norm === 'agy' || norm === 'gemini') return 'agy';
  if (norm === 'grok') return 'grok';
  if (norm === 'pi') return 'pi';
  if (isCursorFrontend(norm)) return resolveCursorAgentLocal(env) || 'agent-local';
  if (norm === 'devin') return 'devin';
  return frontend;
}

export interface HostAgentLaunchPlan {
  /** Host agent binary. Never `docker` — coding UX is not exec'd into the vault. */
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  cleanup: () => void;
}

/** `false` skips the official installer (tests). A function may return the installed path. */
export type InstallCursorAgentLocal = false | (() => Promise<string | void>);

/** Build the host-side spawn plan (env + binary). Does not touch Docker. */
export async function planHostAgentLaunch(
  backend: string,
  frontend: string,
  args: string[],
  opts: LaunchGatewayOptions & {
    gatewayUrl: string;
    installCursorAgentLocal?: InstallCursorAgentLocal;
  }
): Promise<HostAgentLaunchPlan> {
  const { env, cleanup } = await setupAgentProxyEnv(frontend, backend, opts.gatewayUrl);
  if (isCursorFrontend(frontend) && !resolveCursorAgentLocal(env)) {
    try {
      if (opts.installCursorAgentLocal !== false) {
        console.error(chalk.cyan('Installing agent-local via cursor.com/internal-local-install…'));
        const installed = await (opts.installCursorAgentLocal ?? installCursorAgentLocal)();
        if (installed) env.ASX_CURSOR_AGENT_LOCAL = installed;
        prependLocalBin(env);
      }
    } catch (e: any) {
      cleanup();
      throw new Error(`${CURSOR_AGENT_LOCAL_HINT} (${e?.message || e})`);
    }
    if (!resolveCursorAgentLocal(env)) {
      cleanup();
      throw new Error(CURSOR_AGENT_LOCAL_HINT);
    }
  }
  const command = (env.ASX_AGY_WRAPPER as string | undefined) || getAgentBinary(frontend, env);
  const spawnArgs = [...args];
  if (isCursorFrontend(frontend) && !hasFlag(spawnArgs, ['--model', '-m'])) {
    const model = virtualModelIdsForLaunch(backend)[0];
    if (model) spawnArgs.unshift('--model', model);
  }
  // agy 1.2.x ignores settings.json customModels, so it can't pick a gateway
  // model. Take the requested virtual model (or the backend's first) out of the
  // args and bake it into the base URL; the gateway routes by that prefix.
  if (getAgentBinary(frontend, env) === 'agy') {
    const i = spawnArgs.findIndex((a) => a === '--model' || a === '-m' || a.startsWith('--model='));
    let model: string | undefined;
    if (i >= 0) {
      const a = spawnArgs[i];
      model = a.startsWith('--model=') ? a.slice('--model='.length) : spawnArgs[i + 1];
      spawnArgs.splice(i, a.startsWith('--model=') ? 1 : 2);
    }
    model ||= virtualModelIdsForLaunch(backend)[0];
    if (model && env.GOOGLE_GEMINI_BASE_URL) {
      env.GOOGLE_GEMINI_BASE_URL = `${String(env.GOOGLE_GEMINI_BASE_URL).replace(/\/+$/, '')}/asx-model/${encodeURIComponent(model)}`;
    }
  }
  if (opts.bypass) {
    if (command === 'claude') spawnArgs.unshift('--dangerously-skip-permissions');
    else if (command === 'codex') {
      // The flag must come after a subcommand — `codex --flag exec` makes
      // clap parse `exec` as the interactive-mode positional prompt.
      const sub = ['exec', 'e', 'review'].includes(spawnArgs[0]) ? 1 : 0;
      spawnArgs.splice(sub, 0, '--dangerously-bypass-approvals-and-sandbox');
    }
    else if (command === 'agy') spawnArgs.unshift('--dangerously-skip-permissions');
    else if (command === 'devin') spawnArgs.unshift('--permission-mode', 'dangerous');
  }
  return {
    command,
    args: spawnArgs,
    env,
    cwd: opts.cwd || process.cwd(),
    cleanup,
  };
}

/** Launch a host harness with all LLM endpoints pointed at the gateway. */
export async function launchHarness(
  frontend: string,
  args: string[],
  opts: LaunchGatewayOptions = {},
): Promise<number> {
  const backend = defaultHarnessProfile();
  return launchWithGateway(backend, frontend, args, opts);
}

export async function launchWithGateway(
  backend: string,
  frontend: string,
  args: string[],
  opts: LaunchGatewayOptions = {}
): Promise<number> {
  const gatewayUrl = await ensureGatewayRunning();
  dlog(`[gateway-launch] backend=${backend}, frontend=${frontend}, gateway=${gatewayUrl}`);

  const plan = await planHostAgentLaunch(backend, frontend, args, { ...opts, gatewayUrl });
  const { command: binary, args: spawnArgs, env, cwd, cleanup } = plan;

  return new Promise((resolve) => {
    const child = spawn(binary, spawnArgs, {
      env,
      stdio: 'inherit',
      cwd,
      shell: process.platform === 'win32',
    });

    const handleSig = (sig: NodeJS.Signals) => {
      cleanup();
      try { child.kill(sig); } catch {}
      process.exit(sig === 'SIGINT' ? 130 : 143);
    };

    process.once('SIGINT', handleSig);
    process.once('SIGTERM', handleSig);

    child.on('close', (code) => {
      process.off('SIGINT', handleSig);
      process.off('SIGTERM', handleSig);
      cleanup();
      resolve(code ?? 0);
    });

    child.on('error', (err) => {
      cleanup();
      console.error(chalk.red(`Failed to launch agent binary "${binary}": ${err.message}`));
      resolve(1);
    });
  });
}
