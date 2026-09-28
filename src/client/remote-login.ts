// `asx login` through the gateway. OAuth logins stream the server-side PTY
// (WS /api/login): keystrokes go up raw, terminal output comes back raw.
// API keys and Claude long-lived tokens are prompted here and stored with
// PUT /api/accounts/<name>/credential. The gateway registers the account.
import chalk from 'chalk';
import WebSocket from 'ws';
import { gatewayTarget } from './target.js';
import { gatewayApi } from './remote-api.js';
import { gatewayClientKey } from '../gateway/gateway-config.js';
import { resolveLoginTarget } from '../gateway/account-admin.js';
import { resolveVaultLoginPlan } from '../docker/vault-login.js';

export interface LoginOptions {
  provider: string;
  name?: string;
  vaultUser?: string;
  longLived?: boolean;
}

async function promptSecret(message: string, envName: string): Promise<string> {
  if (process.env[envName]) return process.env[envName]!;
  const { password } = await import('@inquirer/prompts');
  return password({ message });
}

/** Store a pasted secret on the gateway. */
async function loginWithSecret(opts: LoginOptions, kind: 'api-key' | 'claude-long-lived'): Promise<string | null> {
  const t = resolveLoginTarget(opts.provider, opts.name, opts.vaultUser);
  const secret = kind === 'claude-long-lived'
    ? await promptSecret('Paste Claude long-lived token:', 'ASX_CLAUDE_CODE_OAUTH_TOKEN')
    : await promptSecret(`Paste ${t.provider} API key:`, 'ASX_ZAI_API_KEY');
  if (!secret.trim()) {
    console.error(chalk.red('No credential provided.'));
    return null;
  }
  await gatewayApi(`/api/accounts/${encodeURIComponent(t.name)}/credential`, {
    method: 'PUT',
    body: JSON.stringify({ provider: t.provider, kind, secret, ...(opts.vaultUser ? { vaultUser: opts.vaultUser } : {}) }),
  });
  return t.name;
}

export interface PtyLoginIO {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
}

/** Run the server-side login PTY attached to this terminal. Resolves with the gateway's exit event. */
export function streamLogin(
  params: { provider: string; name?: string; vaultUser?: string },
  io: PtyLoginIO = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
): Promise<{ code: number; account?: string; error?: string }> {
  const t = gatewayTarget();
  const key = gatewayClientKey();
  const q = new URLSearchParams({
    provider: params.provider,
    cols: String(io.stdout.columns || 80),
    rows: String(io.stdout.rows || 24),
  });
  if (params.name) q.set('name', params.name);
  if (params.vaultUser) q.set('vaultUser', params.vaultUser);
  const wsUrl = `${t.url.replace(/^http/, 'ws')}/api/login?${q}`;
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
    let result: { code: number; account?: string; error?: string } = { code: 1, error: 'connection closed before the login finished' };
    const raw = !!io.stdin.isTTY;
    const onInput = (b: Buffer) => { if (ws.readyState === WebSocket.OPEN) ws.send(b, { binary: true }); };
    // SIGTERM/SIGHUP would otherwise leave the terminal in raw mode.
    const onSignal = () => { restore(); ws.close(); };
    const restore = () => {
      io.stdin.off('data', onInput);
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onSignal);
      if (raw) { try { io.stdin.setRawMode(false); } catch {} }
      io.stdin.pause();
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGHUP', onSignal);
    ws.on('open', () => {
      if (raw) io.stdin.setRawMode(true);
      io.stdin.on('data', onInput);
      io.stdin.resume();
    });
    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) { io.stdout.write(buf); return; }
      try {
        const e = JSON.parse(buf.toString());
        if (e.type === 'status') io.stderr.write(`${chalk.cyan(`[asx login] ${e.message}`)}\r\n`);
        else if (e.type === 'exit') result = { code: e.code, account: e.account, error: e.error };
      } catch {}
    });
    let settled = false;
    const settle = (r: { code: number; account?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      restore();
      resolve(r);
    };
    // A rejected upgrade (403 without an admin key, 400) never emits `close`.
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c; });
      res.on('end', () => settle({ code: 1, error: `gateway /api/login: HTTP ${res.statusCode} ${body}` }));
    });
    ws.on('error', (e) => settle({ code: 1, error: e.message }));
    ws.on('close', () => settle(result));
  });
}

/** Returns the registered account name, or null on failure. */
export async function gatewayLogin(opts: LoginOptions): Promise<string | null> {
  const plan = resolveVaultLoginPlan(opts.provider);
  if (opts.longLived && (opts.provider === 'claude' || opts.provider === 'claude-code')) {
    return loginWithSecret(opts, 'claude-long-lived');
  }
  if (plan.kind === 'api-token') return loginWithSecret({ ...opts, provider: plan.provider }, 'api-key');
  if (plan.kind === 'unsupported') {
    // pi logs in only from its TUI: the gateway sets up the vault user and
    // registers the account once a credential is there (after `asx vault shell`).
    const t = resolveLoginTarget(opts.provider, opts.name, opts.vaultUser);
    try {
      await gatewayApi(`/api/accounts/${encodeURIComponent(t.name)}/register`, {
        method: 'POST',
        body: JSON.stringify({ provider: t.provider, ...(opts.vaultUser ? { vaultUser: opts.vaultUser } : {}) }),
      });
      return t.name;
    } catch {
      console.error(chalk.yellow(plan.message));
      const where = gatewayTarget().remote ? ' on the gateway host' : '';
      console.error(chalk.gray(`Complete login manually${where} via: asx vault shell ${t.vaultUser}, then rerun asx login ${t.provider} ${t.name}`));
      return null;
    }
  }
  const res = await streamLogin({ provider: opts.provider, name: opts.name, vaultUser: opts.vaultUser });
  if (res.code !== 0 || !res.account) {
    console.error(chalk.red(res.error || `Login process exited with code ${res.code}.`));
    return null;
  }
  return res.account;
}
