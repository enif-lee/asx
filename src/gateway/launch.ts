import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import chalk from 'chalk';
import { ensureGatewayRunning } from './daemon.js';
import { dlog } from '../utils/log.js';
import { injectProxyEndpoint } from '../proxy/inject.js';
import { defaultHarnessProfile, virtualModelIdsForLaunch } from './models.js';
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

  if (backendProfile) {
    env.ASX_ACTIVE_PROFILE = backendProfile;
    env.ANTHROPIC_CUSTOM_HEADERS = `X-ASX-Profile: ${backendProfile}`;
    env.X_ASX_PROFILE = backendProfile;
  }

  const acct = backendProfile ? getAccountByName(backendProfile) : undefined;
  const backendProvider = acct?.provider || (backendProfile.includes('codex') ? 'codex' : undefined);
  const modelIds = virtualModelIdsForLaunch(backendProfile || undefined);

  await injectProxyEndpoint(
    frontend,
    env,
    gatewayUrl,
    tempDir,
    backendProvider,
    undefined,
    modelIds,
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
  '`agent-local` 바이너리가 필요합니다. `ASX_CURSOR_AGENT_LOCAL=<path>` 또는 PATH에 설치';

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

/** Build the host-side spawn plan (env + binary). Does not touch Docker. */
export async function planHostAgentLaunch(
  backend: string,
  frontend: string,
  args: string[],
  opts: LaunchGatewayOptions & { gatewayUrl: string }
): Promise<HostAgentLaunchPlan> {
  const { env, cleanup } = await setupAgentProxyEnv(frontend, backend, opts.gatewayUrl);
  if (isCursorFrontend(frontend) && !resolveCursorAgentLocal(env)) {
    cleanup();
    throw new Error(CURSOR_AGENT_LOCAL_HINT);
  }
  const command = (env.ASX_AGY_WRAPPER as string | undefined) || getAgentBinary(frontend, env);
  const spawnArgs = [...args];
  if (isCursorFrontend(frontend) && !hasFlag(spawnArgs, ['--model', '-m'])) {
    const model = virtualModelIdsForLaunch(backend)[0];
    if (model) spawnArgs.unshift('--model', model);
  }
  if (opts.bypass) {
    if (command === 'claude') spawnArgs.unshift('--dangerously-skip-permissions');
    else if (command === 'codex') spawnArgs.unshift('--dangerously-bypass-approvals-and-sandbox');
    else if (command === 'agy') spawnArgs.unshift('--dangerously-skip-permissions');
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
