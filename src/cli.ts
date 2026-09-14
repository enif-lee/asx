#!/usr/bin/env node
import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import { getAdapter, listKnownProviders } from './providers/index.js';
import * as provIndex from './providers/index.js';
import { listAccounts, getActive, getAccountByName, setProfileType } from './storage/account-store.js';
import { getSecret } from './storage/secure-store.js';
import { HARNESS_ALIASES, HARNESS_IDS, resolveHarnessId, isHarnessId } from './cli-surface.js';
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
} from './docker/index.js';
import { performVaultLogin, resolveVaultLoginPlan } from './docker/vault-login.js';
import { reportHarnessEnsure } from './utils/progress.js';
import { launchHarness } from './gateway/launch.js';
import { isGatewayRunning } from './gateway/server.js';
import { presentList } from './cli-list.js';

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

// Refresh the stored credential if the adapter reports it expired. Best-effort; used
// automatically before `ls -u`. Returns true if the credential is usable after.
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

export function createAsxProgram(): Command {
const program = new Command();

program
  .name('asx')
  .description('Multi-account switcher: asx [harness] talks to the Docker gateway. Credentials live in provider-native stores.')
  // Keep `-v` free for `asx list -v` (vault columns). Version is `--version` only.
  .version('0.3.0', '--version');

program
  .command('list [provider]')
  .alias('ls')
  .description('List accounts per provider (or all). -u usage, -d credentials, -v vault, -s active/system.')
  .option('-u, --usage', 'Show usage/quota bars for each listed account')
  .option('-d, --debug', 'Show stored credentials (debug mode)')
  .option('-v, --vault', 'Show vault Linux user for each account')
  .option('-s, --system', 'Show Active and System columns')
  .action(async (provider?: string, opts: { usage?: boolean; debug?: boolean; vault?: boolean; system?: boolean } = {}) => {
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
    type Row = { p: string; name: string; email: string; vaultUser?: string; vaultLabel?: string; active: boolean; live: boolean; usage: string };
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
          name: a.name,
          email: a.email || '',
          vaultUser: a.vaultUser,
          vaultLabel: a.label,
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

    const presented = presentList(rows.map((r) => ({
      provider: r.p,
      name: r.name,
      email: r.email,
      vaultUser: r.vaultUser,
      vaultLabel: r.vaultLabel,
      active: r.active,
      live: r.live,
      usage: r.usage,
    })), { vault: opts.vault, system: opts.system, usage: opts.usage });
    const table = new Table({
      head: presented.headers.map(h => chalk.cyan(h)),
      // compact:false draws a separator between every row (compact:true hides them).
      style: { head: [], border: ['gray'], compact: false, 'padding-left': 1, 'padding-right': 1 },
      wordWrap: true,
    });
    for (let i = 0; i < presented.cells.length; i++) {
      const r = rows[i];
      const cells = [...presented.cells[i]];
      const col = (name: string) => presented.headers.indexOf(name);
      const emailIdx = col('Email');
      if (emailIdx >= 0 && !r.email) cells[emailIdx] = chalk.gray('—');
      if (opts.system && r.active) {
        const nameIdx = col('Account');
        const activeIdx = col('Active');
        if (nameIdx >= 0) cells[nameIdx] = chalk.green(r.name);
        if (activeIdx >= 0) cells[activeIdx] = chalk.green('*');
      }
      if (opts.system && r.live) {
        const sysIdx = col('System');
        if (sysIdx >= 0) cells[sysIdx] = chalk.cyan('●');
      }
      const usageIdx = col('Usage');
      if (usageIdx >= 0 && !r.usage) cells[usageIdx] = chalk.gray('—');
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

// `asx login` always logs in through the Docker credential vault, so there is no
// host-side login flow. Returns the final account name on success, or null on failure.

async function runVaultLoginFlow(
  provider: string,
  name?: string,
  opts: { vaultUser?: string; longLived?: boolean } = {}
): Promise<string | null> {
  const dockerOk = await isDockerAvailable();
  if (!dockerOk) {
    console.error(chalk.red('Docker daemon is not reachable. Start Docker first (asx start), then retry login.'));
    return null;
  }

  await ensureVaultRunning();

  const targetName = name || deriveAccountName(undefined, provider);
  const vaultUser = opts.vaultUser && opts.vaultUser.length > 0
    ? vaultUsernameForAccount(opts.vaultUser)
    : vaultUsernameForAccount(targetName);

  console.log(chalk.cyan(`[asx vault] Setting up isolated Linux user: ${vaultUser}`));
  await ensureVaultUser(vaultUser);

  // Claude long-lived tokens are pasted (or passed via env) and stored in the
  // vault — no `claude setup-token` process is launched on the host.
  const p = provider.toLowerCase();
  if (opts.longLived && (p === 'claude' || p === 'claude-code')) {
    try {
      const adapter = getAdapter(provider);
      if (typeof adapter.loadLongLivedToken !== 'function') {
        console.error(chalk.red(`No long-lived token login for provider '${provider}'.`));
        return null;
      }
      const token = process.env.ASX_CLAUDE_CODE_OAUTH_TOKEN || await (async () => {
        const { password } = await import('@inquirer/prompts');
        return password({ message: 'Paste Claude long-lived token:' });
      })();
      if (!token.trim()) {
        console.error(chalk.red('No token provided.'));
        return null;
      }
      await adapter.loadLongLivedToken(targetName, token);
      const secret = await getSecret(provider, targetName);
      if (secret) await writeVaultCredential(vaultUser, provider, secret);
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
      return null;
    }
  } else {
    const plan = resolveVaultLoginPlan(provider);
    if (plan.kind === 'unsupported') {
      // Providers without an in-vault login binary (e.g. pi, which only supports
      // interactive /login in its TUI): set up the vault user and let the user
      // finish login via `asx vault shell`, then pick up the credential below.
      console.log(chalk.yellow(plan.message));
      console.log(chalk.gray(`Complete login manually via: asx vault shell ${vaultUser}`));
    } else if (plan.kind === 'api-token') {
      console.log(chalk.cyan(`[asx vault] ${plan.provider} uses an API key (no in-container login binary).`));
      try {
        const adapter = getAdapter(plan.provider);
        if (typeof adapter.login !== 'function') {
          console.error(chalk.red(`No API-key login for provider '${plan.provider}'.`));
          return null;
        }
        await adapter.login(targetName);
        const secret = await getSecret(plan.provider, targetName);
        if (secret) await writeVaultCredential(vaultUser, plan.provider, secret);
      } catch (e: any) {
        console.error(chalk.red(e.message || e));
        return null;
      }
    } else {
      console.log(chalk.cyan(`[asx vault] Launching login for ${vaultUser} in container...`));
      console.log(chalk.gray(`Command: docker exec -it -u ${vaultUser} -e PATH=... asx-vault ${plan.argv.join(' ')}`));

      const res = await performVaultLogin(provider, {
        name: targetName,
        vaultUser,
        onEnsure: reportHarnessEnsure,
      });
      if (res.error && /not installed|command not found/i.test(res.error)) {
        console.error(chalk.red(res.error));
        return null;
      }
      if (!res.ok && res.code !== 0) {
        console.log(chalk.yellow(`[asx vault] Login process exited with code ${res.code}.`));
      }
    }
  }

  // Inspect generated credential (also finds API-key / long-lived tokens mirrored above)
  const cred = await readVaultCredential(vaultUser, provider);
  if (!cred) {
    console.log(chalk.yellow(`[asx vault] No credential file detected yet for ${provider} under ${vaultUser}. You can complete login later via: asx vault shell ${vaultUser}`));
    return null;
  }

  console.log(chalk.green(`[asx vault] Successfully captured ${provider} credential for ${vaultUser}!`));

  if (provider.toLowerCase() === 'devin') {
    try {
      const { snapshotDevinModelCache } = await import('./providers/devin.js');
      await snapshotDevinModelCache(vaultUser);
    } catch (e: any) {
      console.log(chalk.yellow(`[asx vault] Devin model cache capture skipped: ${e?.message || e}`));
    }
  }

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
  .description('Login and store a new account inside the Docker credential vault (isolated Linux user per profile).\nProvider is optional when a profile name identifies it: asx login jn.claude')
  .option('--long-lived', 'For Claude only: paste a long-lived token and store it in the vault instead of native OAuth tokens')
  .option('--vault-user <username>', 'Custom Linux username inside the vault (default: derived from the profile name)')
  .action(async (a?: string, b?: string, opts: { longLived?: boolean; vaultUser?: string } = {}) => {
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

    await runVaultLoginFlow(storedProvider, name, { vaultUser: opts.vaultUser, longLived: opts.longLived });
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
  .description('Start the full ASX stack: Docker vault + gateway + menubar app (macOS)')
  .action(async () => {
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    const { startGatewayDaemon } = await import('./gateway/daemon.js');
    console.log(chalk.cyan(`Starting ASX gateway on port ${port}...`));
    const ok = await startGatewayDaemon(port);
    if (!ok) {
      console.error(chalk.red('Failed to start gateway. Is Docker running?'));
      process.exitCode = 1;
      return;
    }
    console.log(chalk.green(`✓ Gateway running at http://127.0.0.1:${port}`));
    console.log(chalk.cyan(`Dashboard: http://127.0.0.1:${port}/dashboard`));

    const { launchMenubar } = await import('./gateway/menubar.js');
    const res = await launchMenubar(port, __dirname);
    if (res.status === 'launched') {
      console.log(chalk.green(`✓ Menubar app launched (pid ${res.pid}). Click the [asx] icon in the top menu bar.`));
    } else if (res.status === 'already-running') {
      console.log(chalk.gray(`Menubar app already running (pid ${res.pid}).`));
    } else if (res.status === 'missing-binary') {
      console.log(chalk.yellow('Menubar app not built yet (npm run build:desktop). Dashboard stays available in the browser.'));
    }
    // Non-macOS: no menubar app; the gateway + dashboard are the full stack.
  });

program
  .command('stop')
  .description('Stop the full ASX stack: menubar app + Docker vault + gateway')
  .action(async () => {
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    const { stopMenubar } = await import('./gateway/menubar.js');
    const mb = await stopMenubar();
    if (mb.status === 'stopped') console.log(chalk.yellow('✓ Menubar app stopped.'));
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
    const { isMenubarRunning } = await import('./gateway/menubar.js');
    console.log(chalk.gray(`Menubar: ${isMenubarRunning() ? 'running' : 'stopped'}`));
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

const harnessNames = [...HARNESS_IDS, ...Object.keys(HARNESS_ALIASES)] as const;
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
