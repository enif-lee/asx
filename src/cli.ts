#!/usr/bin/env node
import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import { getAdapter, listKnownProviders } from './providers/index.js';
import * as provIndex from './providers/index.js';
import { getClaudeCodeOAuthToken, isClaudeCodeLongLivedToken } from './providers/claude-code.js';
import { deleteClaudeKeychainCredential, getClaudeKeychainService } from './utils/claude-keychain.js';
import { listAccounts, getActive, getAccountByName, setProfileType } from './storage/account-store.js';
import { getSecret } from './storage/secure-store.js';
import { getProfileHome } from './storage/profile-home.js';
import { dlog } from './utils/log.js';
import { HARNESS_IDS, resolveHarnessId, isHarnessId } from './cli-surface.js';
import {
  isDockerAvailable,
  getVaultStatus,
  ensureVaultRunning,
  stopVault,
  execInVault,
  ensureVaultUser,
  vaultUsernameForAccount,
  listVaultUsers,
  deleteVaultUser,
  readVaultCredential,
  writeVaultCredential,
  vaultHasBinary,
} from './docker/index.js';
import { launchHarness } from './gateway/launch.js';
import { isGatewayRunning } from './gateway/server.js';

function getProviderShortName(provider: string): string {
  const p = provider.toLowerCase();
  if (p === 'claude' || p === 'claude-code') return 'claude';
  if (p === 'codex') return 'codex';
  if (p === 'grok') return 'grok';
  if (p === 'cursor') return 'cursor';
  if (p === 'zai') return 'zai';
  if (p === 'pi') return 'pi';
  if (p === 'devin') return 'devin';
  // fallback
  return p.replace(/-code$/, '').split('-')[0];
}

function deriveAccountName(email: string | undefined, provider: string): string {
  const local = email ? email.split('@')[0] : 'personal';
  const short = getProviderShortName(provider);
  return `${local}.${short}`;
}

// Per-agent facts: native binary, the env var + temp subdir + auth file used to isolate it,
// full-access bypass flags, and the boot stub written when running under a *cross* profile
// (so the binary skips its own login). stub=null → no file needed (config/env handles auth).
interface AgentSpec { bin: string; homeEnv: string; file: string; bypass: string[]; stub: (() => string) | null; }
const AGENT_SPEC: Record<string, AgentSpec> = {
  codex: { bin: 'codex', homeEnv: 'CODEX_HOME', file: 'auth.json', bypass: ['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust'], stub: null },
  claude: { bin: 'claude', homeEnv: 'CLAUDE_CONFIG_DIR', file: '.credentials.json', bypass: ['--dangerously-skip-permissions'], stub: () => JSON.stringify({ claudeAiOauth: { accessToken: 'asx-proxy-dummy' } }) },
  grok: { bin: 'grok', homeEnv: 'GROK_HOME', file: 'auth.json', bypass: ['--dangerously-skip-permissions'], stub: null },
  // Pi (https://pi.dev): config under PI_CODING_AGENT_DIR (default ~/.pi/agent).
  // Cross-provider auth is via models.json apiKey + empty auth.json stub (proxy holds real backend cred).
  pi: { bin: 'pi', homeEnv: 'PI_CODING_AGENT_DIR', file: 'auth.json', bypass: [], stub: () => '{}' },
  // Devin honors XDG_DATA_HOME; credentials land in <dir>/devin/credentials.toml.
  devin: { bin: 'devin', homeEnv: 'XDG_DATA_HOME', file: 'devin/credentials.toml', bypass: [], stub: null },
  agy: { bin: 'agy', homeEnv: 'HOME', file: 'oauth_creds.json', bypass: ['--dangerously-skip-permissions'], stub: () => '{}' },
  gemini: { bin: 'agy', homeEnv: 'HOME', file: 'oauth_creds.json', bypass: ['--dangerously-skip-permissions'], stub: () => '{}' },
};
const agentSpec = (provider: string): AgentSpec | undefined => {
  const k = provider.toLowerCase();
  if (k.includes('claude')) return AGENT_SPEC.claude;
  if (k === 'gemini' || k === 'agy') return AGENT_SPEC.agy;
  return AGENT_SPEC[k];
};
const isAgentProvider = (provider: string): boolean => !!agentSpec(provider);

function spawnNative(cmd: string, args: string[], opts: SpawnOptions) {
  return spawn(cmd, args, { ...opts, shell: process.platform === 'win32' });
}

function formatEnvLine(key: string, value: string | undefined): string {
  const v = value ?? '';
  return process.platform === 'win32'
    ? `$env:${key}='${v.replace(/'/g, "''")}'`
    : `export ${key}=${JSON.stringify(v)}`;
}

function seedAgentHome(provider: string, dir: string) {
  if (!provider.includes('claude')) return;
  const p = path.join(dir, '.claude.json');
  let current: any = {};
  try { if (fs.existsSync(p)) current = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  fs.writeFileSync(p, JSON.stringify({ ...current, hasCompletedOnboarding: true }), { mode: 0o600 });
}

function ensureHome700(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

async function isCurrentSystemProfile(provider: string, name: string, adapter: any): Promise<boolean> {
  try {
    const live = await (adapter.getCurrentCredential?.() ?? Promise.resolve(null));
    if (!live) return false;
    const stored = await getSecret(provider, name);
    return stored === live;
  } catch {
    return false;
  }
}

async function runCommand(cmd: string, args: string[], opts: SpawnOptions = {}): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const child = spawnNative(cmd, args, { stdio: 'inherit', ...opts });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

// Refresh the stored credential if the adapter reports it expired. Best-effort; used
// automatically before exec and `ls -u`. Returns true if the credential is usable after.
async function ensureFresh(provider: string, name: string, verbose = false): Promise<boolean> {
  let adapter: any;
  try { adapter = getAdapter(provider); } catch { return true; }
  if (!adapter.isExpired || !adapter.refresh) return true;
  try {
    if (!(await adapter.isExpired(name))) return true;
    if (verbose) console.error(chalk.yellow(`[asx] ${provider}/${name} token expired — refreshing...`));
    const r = await adapter.refresh(name);
    if (verbose) console.error((r.ok ? chalk.gray : chalk.red)(`[asx] refresh ${name}: ${r.message}`));
    return r.ok;
  } catch { return true; }
}

// Resolve (provider, name) from up to two positional args where provider is optional.
//   (a, b)  -> provider=a, name=b            (explicit provider)
//   (name)  -> look up the profile by name   -> provider from the stored account
//   (prov)  -> provider=a, name=undefined    (e.g. `login claude` for a fresh login)
function resolveProviderName(a?: string, b?: string): { provider?: string; name?: string } {
  const norm = (p?: string) => (p ? (normalizeProviderSync(p) || p.toLowerCase()) : undefined);
  if (a && b) return { provider: norm(a), name: b };
  if (!a) return {};
  // Prefer an existing account name (so an account whose name equals a provider string
  // is still resolvable); otherwise treat the token as a provider (e.g. `login claude`).
  const acct = getAccountByName(a);
  if (acct) return { provider: acct.provider, name: a };
  if (isKnownProviderSync(a)) return { provider: norm(a) };
  return { provider: norm(a) }; // unknown token; treat as provider and let downstream error
}
// sync wrappers around the (already-sync) provider helpers, imported lazily elsewhere
function normalizeProviderSync(p: string): string | undefined { return provIndex.normalizeProvider(p); }
function isKnownProviderSync(p: string): boolean { return provIndex.isKnownProvider(p); }

export interface VaultLoginCmd {
  cmd: string[];
  hint?: string;
  env?: Record<string, string>;
}

/** docker exec argv for an interactive provider login inside the vault container. */
export function vaultLoginCommand(provider: string): VaultLoginCmd {
  const p = provider.toLowerCase();
  if (p === 'claude' || p === 'claude-code') return { cmd: ['claude', 'auth', 'login'] };
  if (p === 'codex') return { cmd: ['codex', 'login'] };
  if (p === 'grok') return { cmd: ['grok', 'login'] };
  if (p === 'cursor') {
    return {
      cmd: ['cursor-agent', 'login'],
      hint: 'Open the printed login URL in your host browser (NO_OPEN_BROWSER=1).',
      env: {
        AGENT_CLI_CREDENTIAL_STORE: 'file',
        NO_OPEN_BROWSER: '1',
        PATH: '/usr/local/bin:/usr/bin:/bin',
      },
    };
  }
  if (p === 'devin') return { cmd: ['devin', 'auth', 'login'] };
  // No non-interactive login subcommand: drive the TUI and capture the file after exit.
  if (p === 'pi') return { cmd: ['pi'], hint: 'Complete /login inside pi, then exit — the credential will be captured.' };
  if (p === 'agy' || p === 'gemini') return { cmd: ['agy'], hint: 'Complete the sign-in inside agy, then quit — the credential will be captured.' };
  return { cmd: [p, 'login'] };
}

export type LoginRoute =
  | { target: 'vault'; username?: string; note?: string }
  | { target: 'host'; note?: string }
  | { error: string };

/**
 * Login routing: vault-container stdio proxy by default; host-native only via
 * --host or for paste/key flows without a CLI to proxy (zai keys,
 * long-lived token minting).
 */
export function resolveLoginRoute(
  provider: string,
  opts: { vault?: boolean | string; host?: boolean; longLived?: boolean },
): LoginRoute {
  const p = provider.toLowerCase();
  if (opts.host && opts.vault) return { error: 'Options --host and --vault conflict; pick one.' };
  if (opts.host) return { target: 'host' };
  if (p === 'zai') return { target: 'host', note: 'API-key login always runs on the host.' };
  if (opts.longLived) return { target: 'host', note: 'Long-lived token flow runs on the host.' };
  return {
    target: 'vault',
    username: typeof opts.vault === 'string' && opts.vault.length > 0 ? opts.vault : undefined,
  };
}

export function createAsxProgram(): Command {
const program = new Command();

program
  .name('asx')
  .description('Multi-account switcher: asx [harness] talks to the Docker gateway. Credentials live in provider-native stores.')
  .version('0.3.0');

program
  .command('list [provider]')
  .alias('ls')
  .description('List accounts per provider (or all). Use -u/--usage to show live quota. Use -d/--debug to show stored credentials.')
  .option('-u, --usage', 'Show usage/quota bars for each listed account')
  .option('-d, --debug', 'Show stored credentials (debug mode)')
  .action(async (provider?: string, opts: { usage?: boolean; debug?: boolean } = {}) => {
    let provs: string[] = [];
    let singleName: string | undefined;

    if (provider) {
      try {
        getAdapter(provider);
        provs = [provider];
      } catch {
        // Maybe user passed a global account name
        try {
          const acct = getAccountByName(provider);
          if (acct) {
            provs = [acct.provider];
            singleName = provider;
          } else {
            console.log(chalk.red(`Unknown provider or name: ${provider}`));
            return;
          }
        } catch {
          console.log(chalk.red(`Unknown provider: ${provider}`));
          return;
        }
      }
    } else {
      provs = listKnownProviders();
    }

    // Collect rows across providers; empty providers are skipped entirely.
    type Row = { p: string; name: string; email: string; active: boolean; live: boolean; usage: string };
    const rows: Row[] = [];
    const debugCreds: Array<{ p: string; name: string; cred: string }> = [];

    for (const p of provs) {
      const accts = singleName
        ? listAccounts(p).filter(a => a.name === singleName)
        : listAccounts(p);
      if (accts.length === 0) continue; // skip providers with no accounts
      const active = getActive(p);
      const adapter = getAdapter(p);

      // Detect which (if any) of our stored accounts matches the *actual* credential
      // currently loaded in the system (keychain / ~/.codex/auth.json / ~/.grok/auth.json etc.)
      let liveCredential: string | null = null;
      try {
        liveCredential = await (adapter.getCurrentCredential?.() ?? Promise.resolve(null));
      } catch {}

      let getSecretFn: ((provider: string, name: string) => Promise<string | null>) | null = null;
      if (liveCredential) {
        try {
          const mod = await import('./storage/secure-store.js');
          getSecretFn = mod.getSecret;
        } catch {}
      }

      for (const a of accts) {
        const labelPart = a.label && a.label !== a.name ? ` (${a.label})` : '';
        let live = false;
        if (liveCredential && getSecretFn) {
          try {
            const stored = await getSecretFn(p, a.name);
            if (stored === liveCredential) live = true;
          } catch {}
        }

        if (opts.debug) {
          try {
            const { getSecret } = await import('./storage/secure-store.js');
            const cred = await getSecret(p, a.name);
            debugCreds.push({ p, name: a.name, cred: cred || '(none)' });
          } catch (e: any) {
            debugCreds.push({ p, name: a.name, cred: `error - ${e.message || e}` });
          }
        }

        let usage = '';
        if (opts.usage) {
          try {
            await ensureFresh(p, a.name, false); // auto-refresh expired token before reading usage
            const raw = await (adapter.getUsage?.(a.name) ?? Promise.resolve(''));
            // Normalize per-line indent (adapters emit `  5h:` for legacy list view).
            usage = String(raw || '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
          } catch {
            usage = '';
          }
        }

        rows.push({
          p,
          name: `${a.name}${labelPart}`,
          email: a.email || '',
          active: a.name === active,
          live,
          usage,
        });
      }
    }

    if (rows.length === 0) {
      if (singleName) console.log(chalk.gray(`No account '${singleName}'.`));
      else if (provider) console.log(chalk.gray(`No accounts for '${provider}'.`));
      else console.log(chalk.gray('No accounts found.'));
      return;
    }

    // Align every quota bar at the same x across the whole table: labels differ
    // in width (`5h:` vs `total:` vs `7d/build:`), so pad each bar line's prefix
    // to the widest one. Non-bar lines (plan=, on-demand=, …) untouched.
    if (opts.usage) {
      const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');
      const barColOf = (line: string): number | null => {
        if (!line.includes('[') || (!line.includes('█') && !line.includes('░') && !line.includes('▒'))) return null;
        return stripAnsi(line.slice(0, line.indexOf('['))).length;
      };
      let maxBarCol = 0;
      for (const r of rows) {
        for (const line of r.usage.split('\n')) {
          const c = barColOf(line);
          if (c != null && c > maxBarCol) maxBarCol = c;
        }
      }
      if (maxBarCol > 0) {
        for (const r of rows) {
          r.usage = r.usage.split('\n').map((line) => {
            const c = barColOf(line);
            if (c == null || c >= maxBarCol) return line;
            const idx = line.indexOf('[');
            return line.slice(0, idx) + ' '.repeat(maxBarCol - c) + line.slice(idx);
          }).join('\n');
        }
      }
    }

    const head = ['Provider', 'Account', 'Email', 'Active', 'System'];
    if (opts.usage) head.push('Usage');
    const table = new Table({
      head: head.map(h => chalk.cyan(h)),
      // compact:false draws a separator between every row (compact:true hides them).
      style: { head: [], border: ['gray'], compact: false, 'padding-left': 1, 'padding-right': 1 },
      wordWrap: true,
    });
    for (const r of rows) {
      const cells: string[] = [
        r.p,
        r.active ? chalk.green(r.name) : r.name,
        r.email || chalk.gray('—'),
        r.active ? chalk.green('*') : '',
        r.live ? chalk.cyan('●') : '',
      ];
      if (opts.usage) cells.push(r.usage || chalk.gray('—'));
      table.push(cells);
    }
    console.log(table.toString());

    // Bar language legend, shown when a window-aware provider reports usage
    // (only those shade elapsed window time brighter than the future).
    const PACE_PROVIDERS = new Set(['codex', 'claude', 'cursor', 'grok', 'devin']);
    if (opts.usage && rows.some((r) => r.usage && PACE_PROVIDERS.has(r.p))) {
      console.log(chalk.gray('  ▒ = elapsed window time (usage past ▒ means over pace)'));
    }

    if (opts.debug) {
      for (const d of debugCreds) {
        console.log(chalk.gray(`credential ${d.p}/${d.name}: ${d.cred}`));
      }
    }
  });

program
  .command('load [provider] [name]')
  .description('Load (snapshot) currently active credential(s) from provider into asx. If no provider given, auto-detects main providers.')
  .action(async (provider?: string, name?: string) => {
    const { getSecret } = await import('./storage/secure-store.js');
    // No provider: scan every known agent configured on this machine (not a fixed list).
    const targets: Array<{provider: string, explicitName?: string}> = provider
      ? [{ provider, explicitName: name }]
      : listKnownProviders().map(p => ({ provider: p }));

    let any = false;
    for (const { provider: p, explicitName } of targets) {
      let adapter: any;
      try {
        adapter = getAdapter(p);
      } catch {
        continue;
      }

      try {
        // Read the live (native) credential for this provider. In auto mode, skip
        // providers with no configured agent quietly.
        const localCred = adapter.getCurrentCredential ? await adapter.getCurrentCredential().catch(() => null) : null;
        if (!provider && !localCred) continue;

        // Resolve the email of the credential being loaded (for dedup + naming).
        let email: string | undefined;
        if (adapter.getCurrentEmail) {
          email = await adapter.getCurrentEmail().catch(() => undefined);
        }

        // Email-based dedup: if a profile with this email already exists for the
        // provider, update it in place instead of creating a differently-named
        // duplicate (e.g. ed.claude vs e-ed.claude for the same e-ed@ account).
        let finalName = explicitName;
        let existingCred: string | null = null;
        if (email) {
          const existing = listAccounts(p).find(a => a.email && a.email.toLowerCase() === email!.toLowerCase());
          if (existing && (!explicitName || explicitName === existing.name)) {
            finalName = existing.name;
            existingCred = await getSecret(p, existing.name).catch(() => null);
          } else if (existing && explicitName && explicitName !== existing.name) {
            console.log(chalk.yellow(`Note: ${email} is already stored as ${p}/${existing.name}; saving under ${explicitName} too.`));
          }
        }
        if (!finalName) finalName = deriveAccountName(email, p);
        if (!existingCred) existingCred = await getSecret(p, finalName).catch(() => null);

        // Prefer the local credential: loadCurrent() snapshots the native cred, so a
        // stored profile that differs is overwritten with the local one.
        await adapter.loadCurrent(finalName);
        setProfileType(p, finalName, 'system');
        any = true;

        const verb = existingCred === null ? 'Loaded'
          : (localCred && existingCred !== localCred) ? 'Updated (local credential preferred)'
          : 'Unchanged';
        console.log(chalk.green(`${verb} ${p}/${finalName}${email ? ` (${email})` : ''}`));
      } catch (e: any) {
        const msg = e.message || String(e);
        if (!provider && (msg.includes('No active') || msg.includes('No ') || msg.includes('not found') || msg.includes('found') || msg.includes('already used'))) {
          continue;
        }
        console.error(chalk.red(`Failed for ${p}: ${msg}`));
        if (provider) process.exit(1);
      }
    }
    if (!provider && !any) console.log(chalk.gray('No configured agents found to load.'));
  });

// Non-destructive re-login flow: save current session, clear local, run native login,
// load the new session. Reused by `asx login` and by `asx refresh` when a token is revoked.
// Returns the final account name on success, or null on failure.
async function runLoginFlow(p: string, adapter: any, name?: string, opts: { longLived?: boolean; systemHome?: boolean } = {}): Promise<string | null> {
  const isClaude = p === 'claude' || p === 'claude-code';
  if (isClaude && opts.longLived && typeof adapter.loadLongLivedToken === 'function') {
    const loginCmd = ['claude', 'setup-token'];
    console.log(chalk.cyan(`Launching native token setup: ${loginCmd.join(' ')}`));
    const exitCode = await runCommand(loginCmd[0], loginCmd.slice(1));
    if (exitCode !== 0) {
      console.log(chalk.yellow(`Native token setup exited with code ${exitCode}.`));
      return null;
    }

    const targetName = name || deriveAccountName(undefined, p);
    const token = process.env.ASX_CLAUDE_CODE_OAUTH_TOKEN || await (async () => {
      const { password } = await import('@inquirer/prompts');
      return password({ message: 'Paste Claude long-lived token:' });
    })();
    if (!token.trim()) {
      console.error(chalk.red('No token provided.'));
      return null;
    }
    await adapter.loadLongLivedToken(targetName, token);
    console.log(chalk.green(`Loaded ${p}/${targetName} long-lived token.`));
    return targetName;
  }

  if (p === 'zai' && typeof adapter.login === 'function') {
    const targetName = name || deriveAccountName(undefined, p);
    try {
      await adapter.login(targetName);
      console.log(chalk.green(`Loaded ${p}/${targetName} after login.`));
      return targetName;
    } catch (e: any) {
      console.error(chalk.red(`Failed to login ${p}/${targetName}: ${e.message || e}`));
      return null;
    }
  }

  const loginCmd = typeof adapter.getLoginCommand === 'function' ? adapter.getLoginCommand() : null;
  if (!loginCmd || loginCmd.length === 0) {
    console.log(chalk.yellow(`Login flow is not supported for provider '${p}'.`));
    console.log(chalk.gray(`For API-key providers without a login flow, use environment variables or run the native tool then 'asx load ${p} <name>'.`));
    return null;
  }

  if (isClaude && !opts.systemHome) {
    const targetName = name || deriveAccountName(undefined, p);
    const spec = agentSpec('claude')!;
    // Log in directly into the profile home so Claude uses the profile-scoped
    // credential store (macOS Keychain hash or .credentials.json fallback).
    const dir = getProfileHome('claude', targetName);
    ensureHome700(dir);
    seedAgentHome('claude', dir);
    // Claude reads the profile-hashed Keychain before a plaintext seed. Clear a
    // stale item from an earlier profile generation; unavailable Keychains fail.
    deleteClaudeKeychainCredential(getClaudeKeychainService(dir));
    try { fs.unlinkSync(path.join(dir, spec.file)); } catch {}

    const [cmd, ...args] = loginCmd;
    console.log(chalk.cyan(`Launching native login: ${loginCmd.join(' ')} (CLAUDE_CONFIG_DIR=${dir})`));
    console.log(chalk.gray('Complete the login in the opened browser/terminal...'));
    const exitCode = await runCommand(cmd, args, { env: { ...process.env, CLAUDE_CONFIG_DIR: dir } });
    if (exitCode !== 0) console.log(chalk.yellow(`Native login exited with code ${exitCode}.`));

    const prev = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = dir;
      await adapter.loadCurrent(targetName);
      console.log(chalk.green(`Loaded ${p}/${targetName} after login.`));
      return targetName;
    } catch (e: any) {
      console.error(chalk.red(`Failed to load new session: ${e.message || e}`));
      return null;
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  }

  const loginInHome = async (targetName: string, home: string | null) => {
    const [cmd, ...args] = loginCmd;
    const spec = agentSpec(p);
    const env = home && spec ? { ...process.env, [spec.homeEnv]: home } : process.env;
    console.log(chalk.cyan(`Launching native login: ${loginCmd.join(' ')}${home && spec ? ` (${spec.homeEnv}=${home})` : ''}`));
    console.log(chalk.gray('Complete the login in the opened browser/terminal...'));
    const exitCode = await runCommand(cmd, args, { env });
    if (exitCode !== 0) console.log(chalk.yellow(`Native login exited with code ${exitCode}.`));

    const prev = spec ? process.env[spec.homeEnv] : undefined;
    try {
      if (home && spec) process.env[spec.homeEnv] = home;
      await adapter.loadCurrent(targetName);
      console.log(chalk.green(`Loaded ${p}/${targetName} after login.`));
      return targetName;
    } catch (e: any) {
      console.error(chalk.red(`Failed to load new session: ${e.message || e}`));
      return null;
    } finally {
      if (spec) {
        if (prev === undefined) delete process.env[spec.homeEnv];
        else process.env[spec.homeEnv] = prev;
      }
    }
  };

  // Existing current-in-system profiles keep the provider's normal home path.
  if (opts.systemHome) {
    const targetName = name || deriveAccountName(undefined, p);
    return loginInHome(targetName, null);
  }

  // Native agent providers logged in through `asx login` get an isolated profile home.
  const spec = agentSpec(p);
  if (spec) {
    const targetName = name || deriveAccountName(undefined, p);
    const dir = getProfileHome(p, targetName);
    ensureHome700(dir);
    seedAgentHome(p, dir);
    try { fs.unlinkSync(path.join(dir, spec.file)); } catch {}
    return loginInHome(targetName, dir);
  }

  // 1. Save existing session (non-destructive)
  try {
    let prevEmail: string | undefined;
    if (adapter.getCurrentEmail) prevEmail = await adapter.getCurrentEmail().catch(() => undefined);
    const prevName = deriveAccountName(prevEmail, p);
    await adapter.loadCurrent(prevName).catch((e: any) => {
      const m = String(e?.message || e);
      if (!/No active|No .*found|not found/i.test(m)) throw e;
    });
  } catch { /* non-fatal */ }

  // 2. Clear only the local session
  if (typeof adapter.clearCurrent === 'function') {
    try { await adapter.clearCurrent(); } catch {}
  }

  // 3. Launch native login (interactive)
  const [cmd, ...args] = loginCmd;
  console.log(chalk.cyan(`Launching native login: ${loginCmd.join(' ')}`));
  console.log(chalk.gray('Complete the login in the opened browser/terminal...'));
  const exitCode = await runCommand(cmd, args);
  if (exitCode !== 0) console.log(chalk.yellow(`Native login exited with code ${exitCode}.`));

  // 4. Load the newly logged-in session
  try {
    let targetName = name;
    let newEmail: string | undefined;
    if (!targetName && adapter.getCurrentEmail) newEmail = await adapter.getCurrentEmail().catch(() => undefined);
    if (!targetName) targetName = deriveAccountName(newEmail, p);
    await adapter.loadCurrent(targetName);
    console.log(chalk.green(`Loaded ${p}/${targetName} after login.`));
    return targetName;
  } catch (e: any) {
    console.error(chalk.red(`Failed to load new session: ${e.message || e}`));
    return null;
  }
}

async function runVaultLoginFlow(
  provider: string,
  name?: string,
  vaultUserSpecified?: string | boolean
): Promise<string | null> {
  const dockerOk = await isDockerAvailable();
  if (!dockerOk) {
    console.error(chalk.red('Docker daemon is not reachable. Start Docker, or use --host for a native host login.'));
    return null;
  }

  await ensureVaultRunning();

  const { cmd: loginCmd, hint, env } = vaultLoginCommand(provider);
  // Fail fast before creating users when the auth CLI is missing in the image.
  if (!(await vaultHasBinary(loginCmd[0]))) {
    console.error(chalk.red(`[asx vault] '${loginCmd[0]}' is not installed in the vault image. Rebuild it (asx start), or use --host for a native host login.`));
    return null;
  }

  const targetName = name || deriveAccountName(undefined, provider);
  const vaultUser = typeof vaultUserSpecified === 'string' && vaultUserSpecified.length > 0
    ? vaultUsernameForAccount(vaultUserSpecified)
    : vaultUsernameForAccount(targetName);

  console.log(chalk.cyan(`[asx vault] Setting up isolated Linux user: ${vaultUser}`));
  await ensureVaultUser(vaultUser);

  console.log(chalk.cyan(`[asx vault] Launching login shell for ${vaultUser} in container...`));
  console.log(chalk.gray(`Command: docker exec -it -u ${vaultUser} asx-vault ${loginCmd.join(' ')}`));
  if (hint) {
    console.log(chalk.gray(hint));
  }

  const res = await execInVault(loginCmd, {
    user: vaultUser,
    interactive: true,
    env,
  });
  if (res.code !== 0) {
    console.log(chalk.yellow(`[asx vault] Login process exited with code ${res.code}.`));
  }

  // Inspect generated credential
  const cred = await readVaultCredential(vaultUser, provider);
  if (!cred) {
    console.log(chalk.yellow(`[asx vault] No credential file detected yet for ${provider} under ${vaultUser}. You can complete login later via: asx vault shell ${vaultUser}`));
    return null;
  }

  console.log(chalk.green(`[asx vault] Successfully captured ${provider} credential for ${vaultUser}!`));
  const { setSecret } = await import('./storage/secure-store.js');
  await setSecret(provider, targetName, cred);

  const { addAccount } = await import('./storage/account-store.js');
  addAccount({
    provider,
    name: targetName,
    label: `vault:${vaultUser}`,
    profileType: 'vault',
    vaultUser,
    addedAt: new Date().toISOString(),
  });
  setProfileType(provider, targetName, 'vault', vaultUser);

  console.log(chalk.green(`Registered vault profile: ${provider}/${targetName} (Linux user: ${vaultUser})`));
  return targetName;
}

program
  .command('login [provider] [name]')
  .description('Login and store a new account inside the Docker vault (stdio-proxied); use --host for native host login.\nProvider is optional when a profile name identifies it: asx login jn.claude')
  .option('--long-lived', 'For Claude only (host): run `claude setup-token` and store CLAUDE_CODE_OAUTH_TOKEN instead of native access/refresh tokens')
  .option('--vault [username]', 'Login inside the Docker Vault container under an isolated Linux user (default unless --host)')
  .option('--host', 'Run the native login on this host instead of the Docker vault')
  .action(async (a?: string, b?: string, opts: { longLived?: boolean; vault?: boolean | string; host?: boolean } = {}) => {
    const { provider, name } = resolveProviderName(a, b);
    if (!provider) { console.error(chalk.red('Specify a provider or a profile name. e.g. asx login claude | asx login jn.claude')); process.exit(1); }
    let adapter: any;
    try {
      adapter = getAdapter(provider);
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
      return;
    }
    const storedProvider = adapter.name || provider;

    if (storedProvider === 'cursor' && opts.longLived && typeof adapter.loadLongLivedToken === 'function') {
      const targetName = name || deriveAccountName(undefined, storedProvider);
      const token = process.env.ASX_CURSOR_ACCESS_TOKEN || await (async () => {
        const { password } = await import('@inquirer/prompts');
        return password({ message: 'Paste Cursor access token:' });
      })();
      if (!token.trim()) {
        console.error(chalk.red('No token provided.'));
        return;
      }
      await adapter.loadLongLivedToken(targetName, token);
      console.log(chalk.green(`Loaded ${storedProvider}/${targetName} access token.`));
      return;
    }

    const route = resolveLoginRoute(storedProvider, opts);
    if ('error' in route) {
      console.error(chalk.red(route.error));
      process.exit(1);
    }
    if (route.note) {
      console.log(chalk.gray(route.note));
    }
    if (route.target === 'vault') {
      await runVaultLoginFlow(storedProvider, name, route.username);
      return;
    }

    const systemHome = !!name && await isCurrentSystemProfile(storedProvider, name, adapter);
    const finalName = await runLoginFlow(storedProvider, adapter, name, { ...opts, systemHome });
    if (finalName) {
      setProfileType(storedProvider, finalName, systemHome ? 'system' : 'isolated');
    }
  });

program
  .command('switch <nameOrProvider> [name]')
  .alias('s')
  .description('Switch the active credential to the named account.\nProvider is optional when the profile name identifies it: asx switch ed.codex')
  .action(async (a: string, b?: string) => {
    const { provider, name } = resolveProviderName(a, b);
    if (!provider || !name) { console.error(chalk.red('Specify a profile name. e.g. asx switch ed.codex | asx switch codex ed.codex')); process.exit(1); }
    try {
      const adapter = getAdapter(provider);
      await adapter.switchTo(name);
      console.log(chalk.green(`Switched ${provider} -> ${name}`));
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
      process.exit(1);
    }
  });

program
  .command('rename <from> <to>')
  .description('Rename an existing account from one name to another')
  .action(async (fromName: string, toName: string) => {
    try {
      const acct = getAccountByName(fromName);
      if (!acct) {
        console.error(chalk.red(`Account "${fromName}" not found`));
        return;
      }
      const prov = acct.provider;

      // Rename in secure vault first
      const { renameSecret } = await import('./storage/secure-store.js');
      await renameSecret(prov, fromName, toName);

      // Then rename in metadata store (also updates active markers)
      const { renameAccount } = await import('./storage/account-store.js');
      renameAccount(fromName, toName);

      console.log(chalk.green(`Renamed ${fromName} → ${toName} (${prov})`));
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
    }
  });

program
  .command('remove [args...]')
  .alias('rm')
  .description('Remove a stored account. Provider can be omitted when name is globally unique.')
  .action(async (args: string[]) => {
    const { removeAccount, removeAccountByName, getAccountByName } = await import('./storage/account-store.js');
    try {
      let prov: string | undefined;
      let nm: string;
      if (args.length === 1) {
        nm = args[0];
      } else if (args.length === 2) {
        prov = args[0];
        nm = args[1];
      } else {
        console.error(chalk.red('Usage: asx remove [provider] <name>'));
        return;
      }
      if (!prov) {
        const acct = getAccountByName(nm);
        if (!acct) {
          console.log('Not found');
          return;
        }
        prov = acct.provider;
      }
      const ok = removeAccount(prov, nm);
      if (ok) {
        const { deleteSecret } = await import('./storage/secure-store.js');
        await deleteSecret(prov, nm);
        console.log(chalk.green(`Removed ${prov}/${nm}`));
      } else console.log('Not found');
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
    }
  });

program
  .command('start')
  .description('Start the Docker vault + ASX gateway stack')
  .action(async () => {
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    const { startGatewayDaemon } = await import('./gateway/daemon.js');
    console.log(chalk.cyan(`Starting ASX gateway on port ${port}...`));
    const ok = await startGatewayDaemon(port);
    if (ok) {
      console.log(chalk.green(`✓ Gateway running at http://127.0.0.1:${port}`));
      console.log(chalk.cyan(`Dashboard: http://127.0.0.1:${port}/dashboard`));
    } else {
      console.error(chalk.red('Failed to start gateway. Is Docker running?'));
      process.exitCode = 1;
    }
  });

program
  .command('stop')
  .description('Stop the Docker vault + ASX gateway stack')
  .action(async () => {
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    const { stopGatewayDaemon } = await import('./gateway/daemon.js');
    console.log(chalk.cyan('Stopping ASX gateway...'));
    const stopped = await stopGatewayDaemon(port);
    if (stopped) console.log(chalk.yellow('✓ Gateway stopped.'));
    else console.log(chalk.gray('Gateway was not running.'));
  });

program
  .command('status')
  .description('Show whether the Docker vault gateway is running')
  .action(async () => {
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    const dockerOk = await isDockerAvailable();
    const vault = await getVaultStatus();
    const gw = await isGatewayRunning(port);
    if (!dockerOk) {
      console.log(chalk.red('Docker daemon is not reachable.'));
      return;
    }
    const up = gw && vault === 'running';
    if (up) {
      console.log(chalk.green(`ASX gateway RUNNING at http://127.0.0.1:${port}`));
      console.log(chalk.cyan(`Dashboard: http://127.0.0.1:${port}/dashboard`));
    } else {
      console.log(chalk.yellow(`ASX gateway STOPPED (vault=${vault}, healthz=${gw ? 'ok' : 'down'})`));
      console.log(chalk.gray('Start with: asx start'));
    }
  });

const vaultCmd = program
  .command('vault')
  .description('Manage Linux users inside the Docker credential vault');

vaultCmd
  .command('shell [username]')
  .description('Open an interactive bash shell in the vault container under a specific user')
  .action(async (username?: string) => {
    try {
      await ensureVaultRunning();
      const user = username || 'root';
      console.log(chalk.cyan(`Entering asx-vault shell as ${user}...`));
      await execInVault(['bash'], { user, interactive: true });
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
    }
  });

const vaultUserCmd = vaultCmd
  .command('user')
  .description('Manage Linux users inside the vault container');

vaultUserCmd
  .command('list')
  .description('List all vault Linux users')
  .action(async () => {
    await ensureVaultRunning();
    const users = await listVaultUsers();
    for (const u of users) {
      console.log(`${u.username} (UID ${u.uid ?? '?'}, ${u.homeDir})`);
    }
  });

vaultUserCmd
  .command('add <username>')
  .description('Create a new isolated Linux user in the vault container')
  .action(async (username: string) => {
    await ensureVaultRunning();
    const user = await ensureVaultUser(username);
    console.log(chalk.green(`Created vault user: ${user.username} (UID ${user.uid})`));
  });

vaultUserCmd
  .command('rm <username>')
  .description('Delete a Linux user and their home directory from the vault')
  .action(async (username: string) => {
    await ensureVaultRunning();
    const ok = await deleteVaultUser(username, true);
    if (ok) console.log(chalk.green(`Removed vault user: ${username}`));
    else console.error(chalk.red(`Failed to remove vault user: ${username}`));
  });

program
  .command('dashboard')
  .description('Open the gateway dashboard in the default browser')
  .action(async () => {
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    const { startGatewayDaemon } = await import('./gateway/daemon.js');
    await startGatewayDaemon(port);
    const url = `http://127.0.0.1:${port}/dashboard`;
    console.log(chalk.cyan(`Opening dashboard at ${url}...`));
    const { exec } = await import('node:child_process');
    exec(process.platform === 'darwin' ? `open ${url}` : `xdg-open ${url}`);
  });

program
  .command('desktop')
  .description('Launch the native macOS menubar desktop manager for ASX')
  .action(async () => {
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    const { startGatewayDaemon } = await import('./gateway/daemon.js');
    console.log(chalk.cyan('Ensuring Central Gateway is running...'));
    await startGatewayDaemon(port);

    const menubarBin = path.resolve(__dirname, '../desktop/asx-menubar');
    if (fs.existsSync(menubarBin)) {
      console.log(chalk.green('✓ Launching native macOS menubar tray app...'));
      const { spawn } = await import('node:child_process');
      const child = spawn(menubarBin, [], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ASX_GATEWAY_PORT: String(port) },
      });
      child.unref();
      console.log(chalk.cyan('Click the [asx] icon in the top menu bar to open the dashboard.'));
    } else {
      console.log(chalk.yellow('Menubar app not built yet. Opening web dashboard...'));
      const { exec } = await import('node:child_process');
      exec(`open http://127.0.0.1:${port}/dashboard`);
    }
  });

const harnessNames = [...HARNESS_IDS, 'gemini'] as const;
for (const name of harnessNames) {
  const harness = resolveHarnessId(name)!;
  program
    .command(name)
    .description(`Launch host ${harness} with LLM endpoints pointed at the ASX gateway`)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false)
    .option('-b, --bypass', 'Inject full-access bypass flags for this harness')
    .action(async (opts: { bypass?: boolean }) => {
      const idx = process.argv.findIndex((a) => a === name || resolveHarnessId(a) === harness);
      const rest = process.argv.slice(idx >= 0 ? idx + 1 : process.argv.length)
        .filter((a) => a !== '-b' && a !== '--bypass');
      try {
        const code = await launchHarness(harness, rest, { bypass: opts.bypass });
        process.exit(code);
      } catch (e: any) {
        console.error(chalk.red(e?.message || e));
        process.exit(1);
      }
    });
}

return program;
}

function isCliEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.normalize(fs.realpathSync(entry)) === path.normalize(fileURLToPath(import.meta.url));
  } catch {
    return /cli\.(js|ts)$/.test(entry);
  }
}

if (isCliEntry()) {
  createAsxProgram().parse(process.argv);
}
