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
import { listAccounts, getActive, getAccountByName } from './storage/account-store.js';
import { HARNESS_ALIASES, HARNESS_IDS, resolveHarnessId, isHarnessId } from './cli-surface.js';
import {
  isDockerAvailable,
  getVaultStatus,
  ensureVaultRunning,
  stopVault,
  execInVault,
  ensureVaultUser,
  listVaultUsers,
  deleteVaultUser,
  readVaultCredential,
} from './docker/index.js';
import { launchHarness } from './gateway/launch.js';
import { isGatewayRunning } from './gateway/server.js';
import { presentList } from './cli-list.js';
import { isMinorWindow, PACE_PROVIDERS, recolorUsageLine, renderCompactUsage } from './cli-usage-compact.js';
import { parseQuotaFromUsageText, USAGE_CACHE_TTL_MS } from './gateway/quota-cache.js';
import { defaultUsageStore } from './usage-store.js';
import { dlog } from './utils/log.js';
import { ensureGatewayRunning } from './gateway/daemon.js';
import { gatewayLogin } from './client/remote-login.js';
import { fetchRemoteAccounts, fetchRemoteUsage, fetchRemoteUsageWithClock, gatewayApi, usageTextFromRow } from './client/remote-api.js';
import { clearClientConfig, gatewayTarget, isRemoteGateway, readClientConfig, writeClientConfig } from './client/target.js';

/** Commands that manage this machine's Docker vault. */
function requireLocalGateway(command: string): void {
  if (!isRemoteGateway()) return;
  console.error(chalk.red(`asx ${command} manages the local Docker vault; this client uses the remote gateway ${gatewayTarget().url}. Run it on the gateway host (or asx remote clear).`));
  process.exit(1);
}

/** Gateway for account commands; locally also reloads a vault still running old gateway code. */
async function ensureRegistryGateway(): Promise<void> {
  if (!isRemoteGateway()) await ensureVaultRunning();
  await ensureGatewayRunning();
}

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

// Refresh the stored credential if the adapter reports it expired. Best-effort; used
// automatically before `asx usage`. Returns true if the credential is usable after.
async function ensureFresh(provider: string, name: string, verbose = false): Promise<boolean> {
  // Only the gateway refreshes tokens (refresh tokens rotate; two refreshers
  // race). Ask it when it runs; refresh here only while it is down.
  if (isRemoteGateway() || await isGatewayRunning()) {
    try {
      const r = await gatewayApi(`/api/refresh/${encodeURIComponent(name)}?ifExpired=1`, { method: 'POST' });
      return !!r.ok;
    } catch (e: any) {
      if (verbose) console.error(chalk.red(`[asx] refresh ${name}: ${e?.message || e}`));
      return false;
    }
  }
  let adapter: any;
  try { adapter = getAdapter(provider); } catch { return true; }
  if (!adapter.isExpired || !adapter.refresh) return true;
  try {
    if (!(await adapter.isExpired(name))) return true;
    if (verbose) console.error(chalk.yellow(`[asx] ${provider}/${name} token expired — refreshing...`));
    const r = await adapter.refresh(name);
    // Surface failures even when not verbose: otherwise a rate-limited or
    // revoked refresh looks identical to "token expired" in usage output.
    if (verbose || !r.ok) console.error((r.ok ? chalk.gray : chalk.red)(`[asx] refresh ${name}: ${r.message}`));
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
  .description('Multi-account switcher: asx [harness] talks to the Docker gateway. Credentials live in the Docker vault container.')
  // Keep `-v` free for `asx list -v` (vault columns). Version is `--version` only.
  .version('0.3.0', '--version');

interface ListOpts {
  usage?: boolean; debug?: boolean; vault?: boolean; system?: boolean; force?: boolean;
  /** One line per account instead of the table (usage only). */
  compact?: boolean;
  /** Width for compact wrapping (default: terminal width). */
  cols?: number;
  /** Collect output lines here instead of printing (no spinner). */
  sink?: string[];
  /** Called with each account name before its usage is fetched. */
  onFetch?: (name: string) => void;
  /** Receives the server's next-refresh time (absolute epoch ms) when the gateway serves the usage. */
  clock?: { nextRefreshAt?: number };
}

/** Refetch live usage for one account: normalize lines, persist the quota
 * snapshot (history/chart source) and the 5-minute text cache. '' on failure. */
/**
 * Usage text through the gateway when it runs: it shares the per-account
 * rate-limit backoff with the dashboard poll. undefined = no gateway (read
 * the provider directly); null = backing off (show the last cached text).
 * `nextRefreshAt` (absolute epoch ms, the same value /api/usage reports) is
 * present when the server served from its TTL cache — clients use it so every
 * surface shows the same countdown.
 */
async function gatewayUsageText(accountName: string, force = false): Promise<{ text: string | null; backoffUntil?: number; nextRefreshAt?: number; cachedAt?: number } | undefined> {
  if (!isRemoteGateway() && !(await isGatewayRunning())) return undefined;
  try {
    return await gatewayApi(`/api/usage/text?account=${encodeURIComponent(accountName)}${force ? '&force=1' : ''}`);
  } catch (e: any) {
    // An older gateway without /api/usage/text: fall back to reading the provider here.
    if (/HTTP 404 .*Endpoint not found/.test(e?.message || '')) return undefined;
    throw e;
  }
}

async function fetchAccountUsage(provider: string, accountName: string, force = false, clock?: { nextRefreshAt?: number }): Promise<string> {
  try {
    const viaGateway = await gatewayUsageText(accountName, force);
    if (clock && viaGateway?.nextRefreshAt != null) clock.nextRefreshAt = viaGateway.nextRefreshAt;
    if (viaGateway && viaGateway.text == null) {
      const cached = await defaultUsageStore.getUsageText(accountName);
      const mins = viaGateway.backoffUntil ? Math.max(1, Math.ceil((viaGateway.backoffUntil - Date.now()) / 60000)) : 0;
      const note = `⚠ rate limited or unavailable — ${cached ? 'showing the last values' : 'no values yet'}${mins ? `, retry in ${mins}m` : ''}`;
      return cached ? `${cached.text}\n${note}` : note;
    }
    let raw: string;
    if (viaGateway) raw = viaGateway.text || '';
    else {
      await ensureFresh(provider, accountName, false); // auto-refresh expired token before reading usage
      raw = await (getAdapter(provider).getUsage?.(accountName) ?? Promise.resolve(''));
    }
    // Normalize per-line indent (adapters emit `  5h:` for legacy list view).
    const usage = String(raw || '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
    const nowMs = Date.now();
    // Persist a snapshot per quota window so `asx usage history/chart`
    // have data even when the gateway dashboard isn't polling.
    const qs = usage.split('\n')
      .map((l) => parseQuotaFromUsageText(l, nowMs))
      .filter((q): q is NonNullable<typeof q> => q != null);
    // Don't write back a server-cached response (`cachedAt` present): the text
    // was not fetched now, so re-saving it would re-stamp the cache and the
    // history row as fresh, hiding the real fetch time.
    if ((qs.length || usage) && viaGateway?.cachedAt == null) {
      await defaultUsageStore.saveUsage(accountName, provider, usage, qs, nowMs)
        .catch((e) => dlog(`[usage] save ${accountName}: ${e?.message || e}`));
    }
    return usage;
  } catch {
    return '';
  }
}

/** Same 5-minute cache rule as `asx usage`, applied before `history`/`chart`
 * read recorded snapshots. With the gateway running (local or remote) one
 * non-forced `/api/usage` poll delegates the decision — the server's TTL gate
 * refreshes only what is stale; without it, each stale account is refetched
 * here (which also records a fresh history row). */
async function refreshStaleUsage(provider?: string, account?: string): Promise<void> {
  if (isRemoteGateway() || await isGatewayRunning()) {
    await fetchRemoteUsage(false).catch(() => {});
    return;
  }
  const targets: Array<{ p: string; name: string }> = [];
  for (const p of provider ? [provider] : listKnownProviders()) {
    for (const a of listAccounts(p)) {
      if (account && a.name !== account) continue;
      const cached = await defaultUsageStore.getUsageText(a.name);
      if (!cached || Date.now() - cached.ts >= USAGE_CACHE_TTL_MS) targets.push({ p, name: a.name });
    }
  }
  for (const t of targets) {
    if (process.stdout.isTTY) process.stdout.write(`\r\x1b[K${chalk.gray(`Refreshing usage — ${t.name}`)}`);
    await fetchAccountUsage(t.p, t.name);
  }
  if (targets.length && process.stdout.isTTY) process.stdout.write('\r\x1b[K');
}

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

/** `asx usage chart` frame as lines (header first); null when there is no history in range. */
async function renderUsageChart(o: {
  account?: string; provider?: string; window?: string;
  fromMs: number; toMs: number; width?: number; height: number; cols: number;
  /** Leave out the windows compact mode hides (isMinorWindow). */
  hideMinor?: boolean;
}): Promise<string[] | null> {
  const { formatTs, buildChartSeries, buildLineGraphSpec, annotateChartFrame, renderChartWithPanel } = await import('./cli-usage.js');
  const { fromMs: from, toMs: to, height, cols: termW } = o;
  let rows = await defaultUsageStore.getUsageHistory({
    account: o.account, provider: o.provider, label: o.window,
    sinceMs: from, untilMs: to,
  });
  if (o.hideMinor) rows = rows.filter((r) => !isMinorWindow(r.provider, r.label));
  const series = buildChartSeries(rows, o.window);
  // Wide terminals split into chart + right-side account panel; narrow
  // ones keep end-of-line labels. Shrink labels then cap the plot so
  // nothing wraps.
  const wide = termW >= 80;
  const labelSpace = (ls: Array<{ text: string }>) =>
    Math.max(0, ...ls.map((l) => l.text.length)) + (wide ? 2 : 0); // '■ ' prefix in panel mode
  const chrome = wide ? 6 : 5; // y gutter (4) + gap before labels/panel
  let width = o.width || termW - 4;
  let spec = buildLineGraphSpec(series, { fromMs: from, toMs: to, width, height });
  let labels = spec?.endLabels ?? [];
  if (spec) {
    let maxPlot = termW - chrome - labelSpace(labels);
    if (maxPlot < 20) {
      labels = labels.map((l) => ({ ...l, text: `${l.name}${Number.isNaN(l.pct) ? '' : ` ${Math.round(l.pct)}%`}` }));
      maxPlot = termW - chrome - labelSpace(labels);
    }
    if (maxPlot < 10) {
      labels = labels.map((l) => ({ ...l, text: l.name }));
      maxPlot = termW - chrome - labelSpace(labels);
    }
    if (width > maxPlot) {
      width = Math.max(10, maxPlot);
      spec = buildLineGraphSpec(series, { fromMs: from, toMs: to, width, height });
    }
  }
  if (!spec) return null;
  const [{ createElement }, { renderToString }, { LineGraph }] = await Promise.all([
    import('react'), import('ink'), import('@pppp606/ink-chart'),
  ]);
  // Render to a string so the frame can be annotated with per-line
  // end labels (account at the row of each series' last point).
  const frame = renderToString(createElement(LineGraph as any, spec.props), { columns: width + 30 });
  const output = wide
    ? renderChartWithPanel(frame, 4 + width, spec.props.height, labels)
    : annotateChartFrame(frame, spec.props.height, labels);
  return [chalk.gray(`usage %  ${formatTs(from)} → ${formatTs(to)}`), ...output.replace(/\n+$/, '').split('\n')];
}

/** Shared by `asx list` and `asx usage`: renders the account table; `opts.usage` adds live quota bars. */
async function runAccountList(provider: string | undefined, opts: ListOpts): Promise<void> {
    const print = (s: string) => { if (opts.sink) opts.sink.push(...s.split('\n')); else console.log(s); };
    let provs: string[] = [];
    let singleName: string | undefined;

    if (provider) {
      try {
        getAdapter(provider);
        provs = [provider];
      } catch {
        // Maybe user passed a global account name
        if (isRemoteGateway()) {
          provs = listKnownProviders();
          singleName = provider;
        } else try {
          const acct = getAccountByName(provider);
          if (acct) {
            provs = [acct.provider];
            singleName = provider;
          } else {
            print(chalk.red(`Unknown provider or name: ${provider}`));
            return;
          }
        } catch {
          print(chalk.red(`Unknown provider: ${provider}`));
          return;
        }
      }
    } else {
      provs = listKnownProviders();
    }

    // Collect rows across providers; empty providers are skipped entirely.
    type Row = { p: string; name: string; vaultUser?: string; vaultLabel?: string; active: boolean; usage: string };
    const rows: Row[] = [];
    const debugVault: Array<{ p: string; name: string; status: string }> = [];

    // Live-usage loading line: braille spinner + the account currently
    // fetching, redrawn in place. Skipped entirely off a TTY or when every
    // account is served from the 5-minute cache.
    let spinTimer: ReturnType<typeof setInterval> | undefined;
    let spinFrame = 0;
    let spinLabel = '';
    const drawSpinner = () =>
      process.stdout.write(`\r\x1b[K${chalk.cyan(SPINNER[spinFrame++ % SPINNER.length])} ${chalk.gray(`Loading usage — ${spinLabel}`)}`);
    const startSpinner = () => {
      if (!process.stdout.isTTY || opts.sink || spinTimer) return;
      drawSpinner();
      spinTimer = setInterval(drawSpinner, 80);
    };
    const stopSpinner = () => {
      if (!spinTimer) return;
      clearInterval(spinTimer);
      spinTimer = undefined;
      process.stdout.write('\r\x1b[K');
    };
    let cachedNewest = 0; // newest cache ts served, for the footer hint

    try {
    if (isRemoteGateway()) {
      // Remote: the gateway's registry and its usage rows (it refreshes tokens itself).
      const [accts, usageRows] = await Promise.all([
        fetchRemoteAccounts(),
        opts.usage
          ? (opts.force
            ? fetchRemoteUsage(true)
            : fetchRemoteUsageWithClock(opts.clock ??= {}))
          : Promise.resolve<import('./gateway/usage.js').UsageRow[]>([]),
      ]);
      const usageBy = new Map(usageRows.map((r) => [r.accountName, r]));
      for (const a of accts) {
        if (singleName ? a.accountName !== singleName : !provs.includes(a.provider)) continue;
        const row = usageBy.get(a.accountName);
        rows.push({
          p: a.provider,
          name: a.accountName,
          vaultUser: a.vaultUser,
          vaultLabel: a.label,
          active: false,
          usage: opts.usage && row ? usageTextFromRow(row) : '',
        });
      }
    } else
    for (const p of provs) {
      const accts = singleName
        ? listAccounts(p).filter(a => a.name === singleName)
        : listAccounts(p);
      if (accts.length === 0) continue; // skip providers with no accounts
      const active = getActive(p);

      for (const a of accts) {
        if (opts.debug) {
          // Vault credential presence only — never content.
          try {
            const raw = a.vaultUser ? await readVaultCredential(a.vaultUser, p).catch(() => null) : null;
            debugVault.push({ p, name: a.name, status: raw ? `vault:${a.vaultUser} (${raw.length} bytes)` : '(no vault credential)' });
          } catch (e: any) {
            debugVault.push({ p, name: a.name, status: `error - ${e.message || e}` });
          }
        }

        let usage = '';
        if (opts.usage) {
          const cached = opts.force ? undefined : await defaultUsageStore.getUsageText(a.name);
          if (cached && Date.now() - cached.ts < USAGE_CACHE_TTL_MS) {
            usage = cached.text;
            if (cached.ts > cachedNewest) cachedNewest = cached.ts;
          } else {
            spinLabel = a.name;
            opts.onFetch?.(a.name);
            startSpinner();
            usage = await fetchAccountUsage(p, a.name, !!opts.force, opts.clock);
          }
        }

        rows.push({
          p,
          name: a.name,
          vaultUser: a.vaultUser,
          vaultLabel: a.label,
          active: a.name === active,
          usage,
        });
      }
    }
    } finally {
      stopSpinner();
    }

    if (rows.length === 0) {
      if (singleName) print(chalk.gray(`No account '${singleName}'.`));
      else if (provider) print(chalk.gray(`No accounts for '${provider}'.`));
      else print(chalk.gray('No accounts found.'));
      return;
    }

    // Default ordering is account-alias alphabetical across providers.
    rows.sort((a, b) => a.name.localeCompare(b.name));
    for (const r of rows) {
      if (r.usage) r.usage = r.usage.split('\n').map((l) => recolorUsageLine(l, r.p)).join('\n');
    }

    if (opts.usage && opts.compact) {
      print(renderCompactUsage(rows.map((r) => ({ name: r.name, provider: r.p, usage: r.usage })), { cols: opts.cols ?? (process.stdout.columns || 120) }).join('\n'));
    } else {
      // Align every quota bar at the same x across the whole table: labels differ
      // in width (`5h:` vs `total:` vs `monthly:`), so pad each bar line's prefix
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
        vaultUser: r.vaultUser,
        vaultLabel: r.vaultLabel,
        active: r.active,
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
        if (opts.system && r.active) {
          const nameIdx = col('Account');
          const activeIdx = col('Active');
          if (nameIdx >= 0) cells[nameIdx] = chalk.green(r.name);
          if (activeIdx >= 0) cells[activeIdx] = chalk.green('*');
        }
        const usageIdx = col('Usage');
        if (usageIdx >= 0 && !r.usage) cells[usageIdx] = chalk.gray('—');
        table.push(cells);
      }
      print(table.toString());
    }

    // Bar language legend, shown when a window-aware provider reports usage
    // (only those shade elapsed window time brighter than the future).
    if (opts.usage && rows.some((r) => r.usage && PACE_PROVIDERS.has(r.p))) {
      print(chalk.gray('  ▒ = elapsed window time (bright usage past the estimate means over pace)'));
    }

    if (opts.usage && cachedNewest) {
      const mins = Math.max(0, Math.round((Date.now() - cachedNewest) / 60000));
      print(chalk.gray(`  cached values (<5m old, updated ${mins < 1 ? 'just now' : `${mins}m ago`})${opts.sink ? '' : ' — --force to refetch'}`));
    }

    if (opts.debug) {
      for (const d of debugVault) {
        print(chalk.gray(`credential ${d.p}/${d.name}: ${d.status}`));
      }
    }
}

program
  .command('list [provider]')
  .alias('ls')
  .description('List accounts per provider (or all). -d vault status, -v vault, -s active. Usage bars moved to `asx usage`.')
  .option('-d, --debug', 'Show vault credential status (debug mode)')
  .option('-v, --vault', 'Show vault Linux user for each account')
  .option('-s, --system', 'Show Active column')
  .action(async (provider?: string, opts: ListOpts = {}) => runAccountList(provider, opts));

// `asx login` always logs in through the Docker credential vault, so there is no
// host-side login flow. Returns the final account name on success, or null on failure.

async function runVaultLoginFlow(
  provider: string,
  name?: string,
  opts: { vaultUser?: string; longLived?: boolean } = {}
): Promise<string | null> {
  // The gateway owns registration (local or remote): it creates the vault user,
  // runs the login CLI in a PTY streamed to this terminal, and writes accounts.json.
  try {
    await ensureRegistryGateway();
    const account = await gatewayLogin({ provider, name, vaultUser: opts.vaultUser, longLived: opts.longLived });
    if (account) console.log(chalk.green(`Registered vault profile: ${provider}/${account}`));
    return account;
  } catch (e: any) {
    console.error(chalk.red(e?.message || e));
    return null;
  }
}

program
  .command('login [provider] [name]')
  .description('Login and store a new account inside the Docker credential vault (isolated Linux user per profile).\nProvider is optional when a profile name identifies it: asx login jn.claude')
  .option('--long-lived', 'For Claude only: paste a long-lived token and store it in the vault instead of native OAuth tokens')
  .option('--vault-user <username>', 'Custom Linux username inside the vault (default: derived from the profile name)')
  .action(async (a?: string, b?: string, opts: { longLived?: boolean; vaultUser?: string } = {}) => {
    let { provider, name } = resolveProviderName(a, b);
    // Remote: `asx login <existing account>` resolves against the gateway's registry.
    if (isRemoteGateway() && a && !b && !isKnownProviderSync(a)) {
      const acct = (await fetchRemoteAccounts().catch(() => [])).find((x) => x.accountName === a);
      if (acct) { provider = acct.provider; name = a; }
    }
    if (!provider) { console.error(chalk.red('Specify a provider or a profile name. e.g. asx login claude | asx login jn.claude')); process.exit(1); }
    let adapter: any;
    try {
      adapter = getAdapter(provider);
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
      return;
    }
    const storedProvider = adapter.name || provider;

    const account = await runVaultLoginFlow(storedProvider, name, { vaultUser: opts.vaultUser, longLived: opts.longLived });
    if (!account) process.exitCode = 1;
  });

program
  .command('rename <from> <to>')
  .description('Rename an existing account from one name to another')
  .action(async (fromName: string, toName: string) => {
    try {
      await ensureRegistryGateway();
      await gatewayApi('/api/accounts/rename', { method: 'POST', body: JSON.stringify({ from: fromName, to: toName }) });
      console.log(chalk.green(`Renamed ${fromName} → ${toName}`));
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
    }
  });

program
  .command('remove [args...]')
  .alias('rm')
  .description('Remove a stored account. Provider can be omitted when name is globally unique.')
  .action(async (args: string[]) => {
    try {
      if (args.length < 1 || args.length > 2) {
        console.error(chalk.red('Usage: asx remove [provider] <name>'));
        return;
      }
      const nm = args[args.length - 1];
      await ensureRegistryGateway();
      const res = await gatewayApi(`/api/accounts/${encodeURIComponent(nm)}`, { method: 'DELETE' }).catch((e: any) => {
        if (/HTTP 404/.test(e?.message || '')) return { ok: false };
        throw e;
      });
      console.log(res.ok ? chalk.green(`Removed ${nm}`) : 'Not found');
    } catch (e: any) {
      console.error(chalk.red(e.message || e));
    }
  });

async function startStack(port: number) {
  const { startGatewayDaemon } = await import('./gateway/daemon.js');
  console.log(chalk.cyan(`Starting ASX gateway on port ${port}...`));
  let ok = false;
  try {
    ok = await startGatewayDaemon(port);
  } catch (e: any) {
    console.error(chalk.red(e?.message || e));
    process.exitCode = 1;
    return;
  }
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
}

async function stopStack(port: number) {
  const { stopMenubar } = await import('./gateway/menubar.js');
  const mb = await stopMenubar();
  if (mb.status === 'stopped') console.log(chalk.yellow('✓ Menubar app stopped.'));
  const { stopGatewayDaemon } = await import('./gateway/daemon.js');
  console.log(chalk.cyan('Stopping ASX gateway...'));
  const stopped = await stopGatewayDaemon(port);
  if (stopped) console.log(chalk.yellow('✓ Gateway stopped.'));
  else console.log(chalk.gray('Gateway was not running.'));
}

program
  .command('start')
  .description('Start the full ASX stack: Docker vault + gateway + menubar app (macOS)')
  .action(() => { requireLocalGateway('start'); return startStack(Number(process.env.ASX_GATEWAY_PORT) || 8080); });

program
  .command('stop')
  .description('Stop the full ASX stack: menubar app + Docker vault + gateway')
  .action(() => { requireLocalGateway('stop'); return stopStack(Number(process.env.ASX_GATEWAY_PORT) || 8080); });

program
  .command('restart')
  .description('Restart the full ASX stack (stop + start)')
  .action(async () => {
    requireLocalGateway('restart');
    const port = Number(process.env.ASX_GATEWAY_PORT) || 8080;
    await stopStack(port);
    await startStack(port);
  });

program
  .command('status')
  .description('Show whether the Docker vault gateway is running')
  .action(async () => {
    if (isRemoteGateway()) {
      const t = gatewayTarget();
      const ok = await fetch(`${t.url}/healthz`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok).catch(() => false);
      console.log(ok ? chalk.green(`Remote ASX gateway RUNNING at ${t.url}`) : chalk.red(`Remote ASX gateway ${t.url} is not answering`));
      return;
    }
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

const usageCmd = program
  .command('usage [provider]')
  .alias('u')
  .description('Live quota usage bars per account (was `asx ls -u`; cached <5m). Subcommands: history, chart')
  .option('-f, --force', 'Bypass the 5-minute usage cache and refetch')
  .option('-c, --compact', 'One line per account with narrow bars')
  .action(async (provider?: string, opts: ListOpts = {}) => runAccountList(provider, { ...opts, usage: true }));

usageCmd
  .command('live [provider]')
  .alias('l')
  .description('Full-screen compact usage + chart, refetched every 5 minutes (r refresh, q quit)')
  .option('-i, --interval <minutes>', 'Refresh interval in minutes', '5')
  .option('--full', 'Show the full usage table instead of compact lines')
  .option('--no-chart', 'Hide the usage chart')
  .option('--from <when>', 'Chart range start: 2d, 24h, 2w, ISO date, or epoch (default: 2d ago)')
  .action(async (provider: string | undefined, opts: { interval?: string; full?: boolean; chart?: boolean; from?: string }) => {
    const minutes = Number(opts.interval);
    const intervalMs = Math.max(0.5, Number.isFinite(minutes) && minutes > 0 ? minutes : 5) * 60_000;
    const compact = !opts.full;
    const render = async (force: boolean, onFetch: (name: string) => void, cols?: number) => {
      const sink: string[] = [];
      const clock: { nextRefreshAt?: number } = {};
      await runAccountList(provider, { usage: true, force, sink, onFetch, compact, cols, clock });
      return { lines: sink, nextRefreshAt: clock.nextRefreshAt };
    };
    if (!process.stdout.isTTY || !process.stdin.isTTY) {
      const r = await render(false, () => {});
      console.log(r.lines.join('\n'));
      return;
    }
    const { parseTimeArg } = await import('./cli-usage.js');
    const acct = provider
      ? (isRemoteGateway() ? (await fetchRemoteAccounts().catch(() => [])).find((a) => a.accountName === provider) : getAccountByName(provider))
      : undefined;
    const renderChart = opts.chart === false ? undefined : (cols: number, height: number) => {
      const now = Date.now();
      return renderUsageChart({
        provider: acct ? undefined : provider,
        account: acct ? provider : undefined,
        fromMs: parseTimeArg(opts.from, now) ?? now - 2 * 86_400_000,
        toMs: now,
        height,
        cols,
        hideMinor: compact,
      });
    };
    const { runUsageLive } = await import('./cli-usage-live.js');
    await runUsageLive({ render, renderChart, intervalMs, scope: provider });
    process.exit(0);
  });

interface UsageQueryOpts {
  account?: string;
  provider?: string;
  window?: string;
  from?: string;
  to?: string;
  limit?: string;
  width?: string;
  height?: string;
}

usageCmd
  .command('history')
  .alias('h')
  .description('Print recorded quota snapshots (newest first)')
  .option('--account <name>', 'Only this account')
  .option('--provider <p>', 'Only this provider')
  .option('--window <label>', 'Only this window label (e.g. 7d, 5h, total)')
  .option('--from <when>', 'Range start: 14d, 24h, 2w, ISO date, or epoch (default: 14d ago)')
  .option('--to <when>', 'Range end (default: now)')
  .option('--limit <n>', 'Max rows', '200')
  .action(async (opts: UsageQueryOpts) => {
    const { parseTimeArg, formatTs } = await import('./cli-usage.js');
    await refreshStaleUsage(opts.provider, opts.account);
    const now = Date.now();
    const from = parseTimeArg(opts.from, now) ?? now - 14 * 86_400_000;
    const to = parseTimeArg(opts.to, now) ?? now;
    const rows = (await defaultUsageStore.getUsageHistory({
      account: opts.account, provider: opts.provider, label: opts.window,
      sinceMs: from, untilMs: to, limit: Number(opts.limit) || undefined,
    })).reverse(); // table reads newest-first
    if (!rows.length) {
      console.log(chalk.gray('No usage history in this range. Snapshots are recorded on every usage refresh (dashboard /api/usage or `asx usage`).'));
      return;
    }
    const table = new Table({
      head: ['Time', 'Account', 'Provider', 'Window', 'Used', 'Resets'].map((h) => chalk.cyan(h)),
      style: { head: [], border: ['gray'], compact: true, 'padding-left': 1, 'padding-right': 1 },
    });
    for (const r of rows) {
      const used = r.limit > 0 && r.limit !== 100
        ? `${r.pct.toFixed(1)}% (${r.used}/${r.limit})`
        : `${r.pct.toFixed(1)}%`;
      table.push([formatTs(r.ts), r.account, r.provider, r.label, used, r.resetsAt ? formatTs(Date.parse(r.resetsAt)) : '']);
    }
    console.log(table.toString());
  });

usageCmd
  .command('chart')
  .alias('c')
  .description('Line chart of usage % over time — x: time, y: used %, one line per account')
  .option('--account <name>', 'Only this account')
  .option('--provider <p>', 'Only this provider')
  .option('--window <label>', 'Only this window label (default: weekly-ish window per account)')
  .option('--from <when>', 'Range start: 2d, 24h, 2w, ISO date, or epoch (default: 2d ago)')
  .option('--to <when>', 'Range end (default: now)')
  .option('--width <n>', 'Plot columns (default: terminal width)')
  .option('--height <n>', 'Plot rows (min height; snaps up so 10% marks space evenly)', '21')
  .action(async (opts: UsageQueryOpts) => {
    const { parseTimeArg } = await import('./cli-usage.js');
    await refreshStaleUsage(opts.provider, opts.account);
    const now = Date.now();
    const lines = await renderUsageChart({
      account: opts.account, provider: opts.provider, window: opts.window,
      fromMs: parseTimeArg(opts.from, now) ?? now - 2 * 86_400_000,
      toMs: parseTimeArg(opts.to, now) ?? now,
      width: Number(opts.width) || undefined,
      height: Number(opts.height) || 21,
      cols: process.stdout.columns || 80,
    });
    console.log(lines
      ? lines.join('\n')
      : chalk.gray('No usage history in this range. Snapshots are recorded on every usage refresh (dashboard /api/usage or `asx usage`).'));
  });

const remoteCmd = program
  .command('remote')
  .description('Point this client at a remote ASX gateway (set / status / clear)');

remoteCmd
  .command('set <url>')
  .description('Use the gateway at <url> (e.g. https://asx.tailnet.ts.net) with an API key')
  .option('-k, --key <key>', 'Gateway API key (admin or manager role; harnesses get their own session token)')
  .action(async (url: string, o: { key?: string }) => {
    const clean = url.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(clean)) {
      console.error(chalk.red('URL must start with http:// or https://'));
      process.exit(1);
    }
    writeClientConfig({ url: clean, ...(o.key ? { key: o.key } : {}) });
    const ok = await fetch(`${clean}/healthz`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok).catch(() => false);
    console.log(chalk.green(`Remote gateway set: ${clean}`) + (ok ? '' : chalk.yellow(' (not answering /healthz yet)')));
  });

remoteCmd
  .command('status')
  .description('Show the gateway this client uses')
  .action(async () => {
    const t = gatewayTarget();
    const cfg = readClientConfig();
    const ok = await fetch(`${t.url}/healthz`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok).catch(() => false);
    console.log(`${t.remote ? 'remote' : 'local'} ${t.url} · ${ok ? chalk.green('healthy') : chalk.red('unreachable')} · key ${t.key || cfg.key ? 'set' : 'none'}`);
  });

remoteCmd
  .command('clear')
  .description('Go back to the local Docker gateway')
  .action(() => {
    clearClientConfig();
    console.log(chalk.green('Using the local gateway again.'));
  });

const vaultCmd = program
  .command('vault')
  .description('Manage Linux users inside the Docker credential vault');

vaultCmd
  .command('shell [username]')
  .description('Open an interactive bash shell in the vault container under a specific user')
  .action(async (username?: string) => {
    requireLocalGateway('vault shell');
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
    requireLocalGateway('vault user list');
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
    requireLocalGateway('vault user add');
    await ensureVaultRunning();
    const user = await ensureVaultUser(username);
    console.log(chalk.green(`Created vault user: ${user.username} (UID ${user.uid})`));
  });

vaultUserCmd
  .command('rm <username>')
  .description('Delete a Linux user and their home directory from the vault')
  .action(async (username: string) => {
    requireLocalGateway('vault user rm');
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
    .option('--desktop', 'Launch Codex desktop on macOS through the gateway (experimental)')
    .action(async (opts: { bypass?: boolean; desktop?: boolean }) => {
      const idx = process.argv.findIndex((a) => a === name || resolveHarnessId(a) === harness);
      const raw = process.argv.slice(idx >= 0 ? idx + 1 : process.argv.length);
      const separator = raw.indexOf('--');
      const rest = raw.filter((a, i) => a !== '-b' && a !== '--bypass'
        && (a !== '--desktop' || (separator >= 0 && i > separator)));
      try {
        const code = await launchHarness(harness, rest, { bypass: opts.bypass, desktop: opts.desktop });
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
