import { getAdapter } from '../providers/index.js';
import {
  ensureHarness,
  resolveHarnessRecipe,
  type HarnessEnsureReporter,
  type HarnessEnsureResult,
  type HarnessIO,
} from '../engine/harness-install.js';
import { execInVault, VAULT_DEFAULT_PATH, VAULT_HARNESS_PREFIX, type ExecVaultOptions } from './container.js';
import type { DockerExecResult } from './types.js';
import { dlog } from '../utils/log.js';

/** PATH that includes lazy-installed harness bins so vault users can exec OAuth CLIs. */
export const VAULT_LOGIN_PATH = VAULT_DEFAULT_PATH;

export type VaultLoginPlan =
  | {
      kind: 'oauth';
      argv: string[];
      bin: string;
      env?: Record<string, string>;
      /**
       * Home-relative file that signals login completion. Set for harnesses
       * whose login drops into a session instead of exiting (agy): a watcher
       * terminates the process once this file is (re)written.
       */
      exitAfterCred?: string;
    }
  | { kind: 'api-token'; provider: string }
  | { kind: 'unsupported'; message: string };

export interface VaultLoginResult {
  ok: boolean;
  /** Process exit code from the in-vault command, or 1 for mapped missing-binary. Never 127. */
  code: number;
  argv?: string[];
  error?: string;
  skippedExec?: boolean;
}

export interface VaultLoginIO {
  exec(command: string[], opts?: ExecVaultOptions): Promise<DockerExecResult>;
  which(bin: string, user?: string): Promise<string | null>;
  ensure(backend: string, user?: string): Promise<HarnessEnsureResult>;
  loginApiToken?(provider: string, accountName: string): Promise<void>;
}

export function missingBinaryError(bin: string): string {
  return `Vault login binary '${bin}' is not installed (command not found). asx login installs it on first use; check network and retry.`;
}

function canonicalVaultProvider(provider: string): string {
  const p = provider.toLowerCase();
  if (p === 'glm') return 'zai';
  if (p === 'xai') return 'grok';
  if (p === 'claude-code') return 'claude';
  if (p === 'gemini') return 'agy';
  return p;
}

/**
 * Argv executed inside the vault for `asx login`.
 * OAuth harnesses use the same login command as the host adapter (with grok
 * forced to `grok login`, and a bare `codex` becoming `codex login --device-auth`).
 * API-key glm/zai never exec a `zai`/`glm` binary.
 */
export function resolveVaultLoginPlan(provider: string): VaultLoginPlan {
  const p = canonicalVaultProvider(provider);
  const recipe = resolveHarnessRecipe(p);
  if (recipe?.kind === 'api-token' || p === 'zai') {
    return { kind: 'api-token', provider: 'zai' };
  }

  let cmd: string[] | null | undefined;
  try {
    cmd = getAdapter(p).getLoginCommand?.() ?? null;
  } catch {
    cmd = null;
  }

  if (p === 'grok') cmd = ['grok', 'login'];
  else if (p === 'claude') cmd = cmd?.length ? cmd : ['claude', 'auth', 'login'];
  else if (p === 'codex') {
    if (!cmd?.length) cmd = ['codex', 'login', '--device-auth'];
    else if (cmd.length === 1) cmd = [cmd[0], 'login', '--device-auth'];
  // agy has no auth/login subcommand: bare `agy` opens the TUI, which shows a
  // login selector (Google OAuth / Google Cloud project) when unauthenticated.
  // The OAuth flow prints a URL and accepts a pasted code — no browser needed.
  } else if (p === 'agy') cmd = cmd?.length ? cmd : ['agy'];
  else if (p === 'cursor') cmd = cmd?.length ? cmd : ['cursor-agent', 'login'];

  if (!cmd || cmd.length === 0) {
    return {
      kind: 'unsupported',
      message: `Login flow is not supported for provider '${p}' inside the vault.`,
    };
  }
  // cursor-agent has no keychain in the container: force file credentials
  // ($XDG_CONFIG_HOME/cursor/auth.json on Linux) and print the browser URL
  // instead of opening one.
  const env =
    p === 'cursor'
      ? { AGENT_CLI_CREDENTIAL_STORE: 'file', NO_OPEN_BROWSER: '1' }
      : undefined;
  return {
    kind: 'oauth',
    argv: cmd,
    bin: cmd[0],
    ...(env ? { env } : {}),
    // The agy TUI keeps running as a session after OAuth completes — close it
    // once the token file lands instead of leaving the user inside the TUI.
    ...(p === 'agy' ? { exitAfterCred: '.gemini/antigravity-cli/antigravity-oauth-token' } : {}),
  };
}

/** `bash -l` sources /etc/profile and drops /opt/asx-harnesses/bin from PATH. */
export function vaultWhichArgv(bin: string): string[] {
  return [
    'bash',
    '-c',
    `command -v ${bin} || { test -x "${VAULT_HARNESS_PREFIX}/bin/${bin}" && echo "${VAULT_HARNESS_PREFIX}/bin/${bin}"; } || { test -x "$HOME/.local/bin/${bin}" && echo "$HOME/.local/bin/${bin}"; }`,
  ];
}

export async function defaultWhichInVault(bin: string, user?: string): Promise<string | null> {
  if (!/^[a-zA-Z0-9._-]+$/.test(bin)) return null;
  const res = await execInVault(vaultWhichArgv(bin), { user, env: { PATH: VAULT_LOGIN_PATH } });
  const p = (res.stdout || '').trim().split('\n').pop()?.trim();
  if (res.code === 0 && p) return p;
  return null;
}

/** Grok's official installer cannot be run as the unprivileged vault user with
 * GROK_BIN_DIR=/usr/local/bin (it cannot create the symlink). Run the installer
 * as root, then copy the resolved binary over that symlink. This avoids the
 * root-home traversal failure shown to vault users as "Permission denied".
 */
const INSTALL_TIMEOUT_MS = 300_000;
/** Interactive OAuth needs the user to finish a browser flow; the 60s exec default is far too tight. */
const LOGIN_TIMEOUT_MS = 600_000;

async function installGrokCliForVaultUser(_user: string): Promise<void> {
  await execInVault(['mkdir', '-p', `${VAULT_HARNESS_PREFIX}/bin`]);
  const install = await execInVault(
    ['bash', '-lc', 'set -o pipefail && curl -fsSL https://x.ai/cli/install.sh | bash'],
    {
      env: {
        PATH: VAULT_LOGIN_PATH,
        HOME: '/root',
        GROK_BIN_DIR: `${VAULT_HARNESS_PREFIX}/bin`,
      },
      tty: true,
      timeout: INSTALL_TIMEOUT_MS,
    },
  );
  if (install.code !== 0) {
    throw new Error(install.stderr || install.stdout || 'grok installer failed in vault');
  }
  const normalize = await execInVault([
    'bash',
    '-lc',
    `set -e; mkdir -p ${VAULT_HARNESS_PREFIX}/bin; bin=${VAULT_HARNESS_PREFIX}/bin/grok; target=$(readlink -f "$bin"); tmp="\${bin}.asx-copy"; rm -f "$tmp"; cp "$target" "$tmp"; chmod 755 "$tmp"; mv -f "$tmp" "$bin"; chmod 755 "$bin"`,
  ]);
  if (normalize.code !== 0) {
    throw new Error(normalize.stderr || normalize.stdout || 'failed to make grok executable by vault users');
  }
}

export function defaultVaultLoginIO(report?: HarnessEnsureReporter): VaultLoginIO {
  const harnessIoFor = (user?: string): HarnessIO => ({
    which: (bin) => defaultWhichInVault(bin, user),
    npmInstall: async (pkg) => {
      const mkdir = await execInVault(['mkdir', '-p', `${VAULT_HARNESS_PREFIX}/bin`], { env: { PATH: VAULT_LOGIN_PATH } });
      if (mkdir.code !== 0) {
        throw new Error(mkdir.stderr || mkdir.stdout || `mkdir ${VAULT_HARNESS_PREFIX} failed`);
      }
      const r = await execInVault(
        ['npm', 'install', '-g', '--prefix', VAULT_HARNESS_PREFIX, pkg],
        { env: { PATH: VAULT_LOGIN_PATH, npm_config_progress: 'true', npm_config_fund: 'false' }, tty: true, timeout: INSTALL_TIMEOUT_MS },
      );
      if (r.code !== 0) {
        throw new Error(r.stderr || r.stdout || `npm install -g ${pkg} failed`);
      }
    },
    // Script installers (cursor-agent) are per-user: run as the vault user with
    // an explicit HOME so binaries land in ~/.local/bin (see defaultWhichInVault).
    // Grok differs: its installer writes a compressed ~135MB artifact and login
    // users usually lack /usr/local write permission. Install as root with
    // GROK_BIN_DIR=/usr/local/bin, then normalize the root-home symlink it
    // creates so vault users can execute it.
    installGrokCli: user ? () => installGrokCliForVaultUser(user) : undefined,
    runScript: async (script) => {
      const home = user ? `/home/${user}` : undefined;
      // pipefail: `curl -fsSL URL | bash` must propagate curl's failure —
      // otherwise a dead download pipes empty stdin into bash, exits 0, and the
      // install is falsely reported as successful.
      const r = await execInVault(['bash', '-c', `set -o pipefail; ${script}`], {
        ...(user ? { user } : {}),
        env: { PATH: VAULT_LOGIN_PATH, ...(home ? { HOME: home } : {}) },
        tty: true,
        timeout: INSTALL_TIMEOUT_MS,
      });
      if (r.code !== 0) {
        throw new Error(r.stderr || r.stdout || `harness install script failed (exit ${r.code})`);
      }
    },
  });
  return {
    exec: (command, opts) => execInVault(command, {
      ...opts,
      env: { PATH: VAULT_LOGIN_PATH, ...(opts?.env || {}) },
    }),
    which: defaultWhichInVault,
    ensure: (backend, user) => ensureHarness(backend, harnessIoFor(user), report),
  };
}

/**
 * Resolve and (for OAuth) execute the vault login command. Missing binaries
 * become a clear error with code 1 — never a raw 127.
 */
export async function performVaultLogin(
  provider: string,
  opts: { name?: string; vaultUser?: string; io?: VaultLoginIO; onEnsure?: HarnessEnsureReporter } = {},
): Promise<VaultLoginResult> {
  const plan = resolveVaultLoginPlan(provider);
  const io = opts.io || defaultVaultLoginIO(opts.onEnsure);

  if (plan.kind === 'unsupported') {
    return { ok: false, code: 1, error: plan.message, skippedExec: true };
  }

  if (plan.kind === 'api-token') {
    if (io.loginApiToken && opts.name) {
      try {
        await io.loginApiToken(plan.provider, opts.name);
      } catch (e: any) {
        return { ok: false, code: 1, error: e?.message || String(e), skippedExec: true };
      }
    }
    return { ok: true, code: 0, skippedExec: true };
  }

  let ensureError: string | undefined;
  try {
    await io.ensure(canonicalVaultProvider(provider), opts.vaultUser);
  } catch (e: any) {
    ensureError = e?.message || String(e);
    dlog(`[asx vault] ensure ${plan.bin}: ${ensureError}`);
  }
  const pathToBin = await io.which(plan.bin, opts.vaultUser);
  if (!pathToBin) {
    // Surface the install failure — otherwise a dead installer (e.g. a curl
    // error) is reported only as "binary missing" with no explanation.
    const detail = ensureError ? ` Install failed: ${ensureError}` : '';
    return { ok: false, code: 1, argv: plan.argv, error: `${missingBinaryError(plan.bin)}${detail}` };
  }

  // Exec the resolved absolute path, not the bare bin name: per-user installs
  // (e.g. cursor-agent in ~/.local/bin) are found by `which` but are NOT on
  // the exec PATH, so a bare name dies with OCI "not found in $PATH".
  let execArgv = [pathToBin, ...plan.argv.slice(1)];
  // Harnesses whose login stays open as a session (agy) run under a watcher:
  // the command is backgrounded and killed once its credential file is
  // (re)written — comparing mtime so re-logins over an existing file also
  // work — then the wrapper exits 0. If the process exits on its own first,
  // its code propagates unchanged.
  if (plan.exitAfterCred) {
    execArgv = [
      'bash',
      '-c',
      'cred="$HOME/$1"; shift; "$@" & pid=$!; ' +
        'start=$(stat -c %Y "$cred" 2>/dev/null || echo 0); ' +
        'while kill -0 "$pid" 2>/dev/null; do ' +
        'now=$(stat -c %Y "$cred" 2>/dev/null || echo 0); ' +
        'if [ "$now" -gt "$start" ]; then ' +
        'sleep 3; kill "$pid" 2>/dev/null; ' +
        'for ((i = 0; i < 15; i++)); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done; ' +
        'kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; exit 0; ' +
        'fi; sleep 1; done; wait "$pid"',
      'asx-login',
      plan.exitAfterCred,
      ...execArgv,
    ];
  }
  // The image leaks a container-wide XDG_CONFIG_HOME=/root/.config (baked in
  // at build time). Linux file-store harnesses (cursor-agent writes
  // $XDG_CONFIG_HOME/<app>/auth.json) would then try to write into /root as
  // the vault user and fail with EACCES. Point XDG at the vault user's home.
  const home = opts.vaultUser ? `/home/${opts.vaultUser}` : undefined;
  const res = await io.exec(execArgv, {
    user: opts.vaultUser,
    interactive: true,
    timeout: LOGIN_TIMEOUT_MS,
    env: {
      PATH: VAULT_LOGIN_PATH,
      ...(home ? { HOME: home, XDG_CONFIG_HOME: `${home}/.config` } : {}),
      ...(plan.env || {}),
    },
  });
  if (res.code === 127) {
    return { ok: false, code: 1, argv: plan.argv, error: missingBinaryError(plan.bin) };
  }
  return {
    ok: res.code === 0,
    code: res.code ?? 1,
    argv: plan.argv,
    error: res.code === 0 ? undefined : (res.stderr || `Login process exited with code ${res.code}`),
  };
}
