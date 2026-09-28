// Remote `asx login`: WS /api/login runs the provider's login CLI on the
// server, as the account's vault user, inside a real PTY (util-linux `script`,
// already in the vault image), and streams it both ways.
//
// Wire: binary frames = raw terminal bytes (server → client output, client →
// server keystrokes); text frames = JSON events from the server:
//   {type:'status', message}            harness install / progress lines
//   {type:'exit', code, account?, error?} the login ended (account = registered name)
import { spawn } from 'node:child_process';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import { acceptWebSocket, registerUpgradeHandler, rejectUpgrade } from './responses-ws.js';
import { containerExecSpec, type ExecVaultOptions } from '../docker/container.js';
import type { DockerExecResult } from '../docker/types.js';
import { defaultVaultLoginIO, performVaultLogin, resolveVaultLoginPlan } from '../docker/vault-login.js';
import { ensureVaultUser } from '../docker/users.js';
import { formatHarnessEnsureEvent } from '../utils/progress.js';
import { finishVaultRegistration, resolveLoginTarget } from './account-admin.js';
import { dlog } from '../utils/log.js';
import { isCrossOrigin, scopeAllows } from './inbound-auth.js';
import { getGatewayConfig } from './gateway-config.js';

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** `script` argv that runs `command` on a fresh PTY sized cols × rows. */
export function ptyArgv(command: string[], cols = 80, rows = 24): string[] {
  const c = Math.max(20, Math.min(500, Math.floor(cols) || 80));
  const r = Math.max(5, Math.min(200, Math.floor(rows) || 24));
  const inner = `stty cols ${c} rows ${r} 2>/dev/null; exec ${command.map(shq).join(' ')}`;
  return ['script', '-qfec', inner, '/dev/null'];
}

export interface PtyBridge {
  send(data: Buffer): void;
  event(e: Record<string, unknown>): void;
  onInput(cb: (data: Buffer) => void): void;
  onClose(cb: () => void): void;
  /** The client already went away. */
  closed(): boolean;
}

/** Run one command in a PTY wired to the bridge; resolves with its exit code. */
export function runInPty(
  command: string[],
  opts: ExecVaultOptions,
  bridge: PtyBridge,
  size: { cols: number; rows: number },
  spawnImpl: typeof spawn = spawn,
): Promise<DockerExecResult> {
  const { argv, env } = containerExecSpec(ptyArgv(command, size.cols, size.rows), {
    ...opts,
    env: { TERM: 'xterm-256color', ...(opts.env || {}) },
  });
  return new Promise((resolve) => {
    // Own process group: a disconnect must take down runuser, script and the
    // CLI behind it (a signal to runuser alone leaves them running).
    const child = spawnImpl(argv[0], argv.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const killGroup = (sig: NodeJS.Signals) => {
      try { if (child.pid) process.kill(-child.pid, sig); } catch {}
    };
    const stop = () => {
      killGroup('SIGHUP');
      setTimeout(() => { if (!done) killGroup('SIGKILL'); }, 2000).unref();
    };
    let done = false;
    const finish = (code: number, stderr = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: '', stderr });
    };
    child.stdout?.on('data', (b: Buffer) => bridge.send(b));
    child.stderr?.on('data', (b: Buffer) => bridge.send(b));
    bridge.onInput((b) => { try { child.stdin?.write(b); } catch {} });
    bridge.onClose(() => { if (!done) stop(); });
    const timer = setTimeout(stop, opts.timeout ?? 600_000);
    child.on('error', (e) => finish(127, e.message));
    child.on('close', (code, signal) => finish(code ?? 128, code == null ? `terminated by ${signal}` : ''));
  });
}

function wsBridge(ws: WebSocket): PtyBridge {
  const inputs: Array<(b: Buffer) => void> = [];
  const closes: Array<() => void> = [];
  let gone = false;
  ws.on('message', (data, isBinary) => {
    if (!isBinary) return; // control frames (resize) are not supported by `script`
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    for (const cb of inputs) cb(buf);
  });
  ws.on('close', () => { gone = true; for (const cb of closes) cb(); });
  return {
    send: (b) => { if (ws.readyState === ws.OPEN) ws.send(b, { binary: true }); },
    event: (e) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(e)); },
    onInput: (cb) => { inputs.push(cb); },
    onClose: (cb) => { if (gone) cb(); else closes.push(cb); },
    closed: () => gone,
  };
}

/** Login over an open bridge: ensure the harness, run its login in a PTY, register on success. */
export async function runRemoteLogin(
  params: { provider: string; name?: string; vaultUser?: string; cols: number; rows: number },
  bridge: PtyBridge,
): Promise<{ code: number; account?: string; error?: string }> {
  let target;
  try {
    target = resolveLoginTarget(params.provider, params.name, params.vaultUser);
  } catch (e: any) {
    return { code: 1, error: e?.message || String(e) };
  }
  const plan = resolveVaultLoginPlan(target.provider);
  if (plan.kind !== 'oauth') {
    return {
      code: 1,
      error: plan.kind === 'api-token'
        ? `${plan.provider} uses an API key: PUT /api/accounts/<name>/credential`
        : plan.message,
    };
  }
  bridge.event({ type: 'status', message: `Setting up vault user ${target.vaultUser}` });
  await ensureVaultUser(target.vaultUser);
  const base = defaultVaultLoginIO((e) => bridge.event({ type: 'status', message: formatHarnessEnsureEvent(e) }));
  const res = await performVaultLogin(target.provider, {
    name: target.name,
    vaultUser: target.vaultUser,
    io: {
      ...base,
      exec: (command, o) => {
        if (!o?.interactive) return base.exec(command, o);
        // Left during the harness install: nobody would see or answer the login.
        if (bridge.closed()) return Promise.resolve({ code: 130, stdout: '', stderr: 'client disconnected' });
        return runInPty(command, o, bridge, { cols: params.cols, rows: params.rows });
      },
    },
  });
  if (!res.ok) return { code: res.code || 1, error: res.error };
  const reg = await finishVaultRegistration(target);
  return reg.ok ? { code: 0, account: target.name } : { code: 1, error: reg.error };
}

let registered = false;

export function registerLoginSocket(): void {
  if (registered) return;
  registered = true;
  registerUpgradeHandler(async (req: http.IncomingMessage, socket: Duplex, head: Buffer, deps) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/api/login') return false;
    const auth = deps.authorize(req);
    if (!auth.ok || !scopeAllows(auth.scope, 'manager') || isCrossOrigin(req, getGatewayConfig().apiKeys.length > 0)) {
      rejectUpgrade(socket, 403, 'Forbidden', JSON.stringify({ error: 'an admin or manager API key is required' }));
      return true;
    }
    const provider = url.searchParams.get('provider') || '';
    if (!provider) {
      rejectUpgrade(socket, 400, 'Bad Request', JSON.stringify({ error: 'provider required' }));
      return true;
    }
    const ws = await acceptWebSocket(req, socket, head);
    const bridge = wsBridge(ws);
    const result = await runRemoteLogin({
      provider,
      name: url.searchParams.get('name') || undefined,
      vaultUser: url.searchParams.get('vaultUser') || undefined,
      cols: Number(url.searchParams.get('cols')) || 80,
      rows: Number(url.searchParams.get('rows')) || 24,
    }, bridge).catch((e: any) => ({ code: 1, error: e?.message || String(e) }));
    dlog(`[asx-gateway] remote login ${provider}: exit ${result.code}${'error' in result && result.error ? ` (${result.error})` : ''}`);
    bridge.event({ type: 'exit', ...result });
    ws.close();
    return true;
  });
}
