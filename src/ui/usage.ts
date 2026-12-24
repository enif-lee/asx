import { Database } from 'bun:sqlite';
import { runStats } from '../stats/report.js';
import { systemHomes } from '../store/paths.js';
import type { Command } from 'commander';
import { nextRefreshAt, scopeLists, UsagePoller, type UsageScope } from '../daemon/poller.js';
import { checkDaemon, daemonUrl, readDaemonPid } from '../platform/daemon-health.js';
import { usageTimeout } from '../providers/types.js';
import { listProviderIds } from '../providers/index.js';
import { listAccounts, normalizeProvider } from '../store/accounts.js';
import { readUsageHistory, StatsDb } from '../store/sqlite.js';
import { amountLabel } from '../usage-pace.js';
import { providerArg } from './providers.js';
import { emptyHistory, formatTs, matchesSeriesLabel, parseTimeArg, renderChart, seriesFor, snapChartHeight, type EstimateMode } from './usage-chart.js';
import { detectImageProtocol, renderPixelChart } from './usage-chart-pixel.js';
import { collectUsageTableRows, columnizeTable, LIVE_KITTY_IMAGE_ID, renderUsageTableLines, runUsageLive, summaryLines, type LiveFrame, type LiveView } from './usage-live.js';

type View = 'usage' | 'chart' | 'history' | 'live';
interface Options {
  provider?: string[]; account?: string[];
  cost?: boolean; weekly?: boolean; days?: string;
  live?: boolean; refresh?: boolean; force?: boolean; chart?: boolean; image?: boolean; values?: boolean;
  estimate?: boolean | string;
  full?: boolean; compact?: boolean; json?: boolean; interval?: string; minutes?: string;
  from?: string; to?: string; window?: string; limit?: string;
  width?: string; height?: string; legacyDb?: string;
}

export function parseEstimateMode(raw: boolean | string | undefined): EstimateMode | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) return 'linear';
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === 'linear') return 'linear';
  if (norm === 'work' || norm === 'worktime') return 'work';
  if (norm === 'simple') return 'simple';
  if (norm === 'text') return 'text';
  throw new Error(`Invalid --estimate mode "${raw}" (use --estimate [linear|work|simple|text])`);
}

function splitSelectors(value: string): string[] {
  const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Empty filter value. Pass a valid provider or account name.');
  return parts;
}

function collectList(value: string, prev: string[] = []): string[] {
  return [...prev, ...splitSelectors(value)];
}

/**
 * Match a single account selector against candidate names:
 * - glob wildcards (`*`, `?`): anchored case-insensitive match
 * - otherwise: exact -> case-insensitive exact -> prefix -> substring partial match
 */
export function matchAccountPattern(names: readonly string[], pattern: string): string[] {
  const pat = pattern.trim();
  if (!pat) return [];
  if (pat.includes('*') || pat.includes('?')) {
    const escaped = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const re = new RegExp(`^${escaped}$`, 'i');
    return names.filter((n) => re.test(n));
  }
  const exact = names.filter((n) => n === pat);
  if (exact.length) return exact;
  const lower = pat.toLowerCase();
  const exactCi = names.filter((n) => n.toLowerCase() === lower);
  if (exactCi.length) return exactCi;
  const prefix = names.filter((n) => n.toLowerCase().startsWith(lower));
  if (prefix.length) return prefix;
  return names.filter((n) => n.toLowerCase().includes(lower));
}

export function registerUsage(program: Command) {
  const usage = program.command('usage [targets...]').alias('u')
    .description('Quota table by account or provider (asx u c -l for live charts)')
    .addHelpText('after', '\nExamples: asx u cx · asx u demo1.claude demo1.codex · asx u c -a demo1. · asx u c cl,cx -l');
  const commands = [
    usage,
    usage.command('chart [targets...]').alias('c').description('Chart recorded quota usage (48h)'),
    usage.command('history [targets...]').alias('h').description('List recorded quota samples (14d)'),
    usage.command('live [targets...]').alias('l').description('Watch quota usage and charts'),
  ];
  for (const cmd of commands) {
    const view = cmd.name() as View;
    cmd.option('-a, --account <name>', 'Filter by account (repeatable, comma-separated, prefix/partial/glob)', collectList)
      .option('-p, --provider <id>', 'Filter by provider or shortcut (repeatable, comma-separated)', collectList)
      .option('-w, --window <label>', 'Select a quota window, e.g. 5h or 7d')
      .option('-r, --refresh', 'Refresh before displaying')
      .option('-f, --force', 'Alias for --refresh')
      .option('--json', 'Output JSON once');
    if (view !== 'history') {
      if (view !== 'live') cmd.option('-l, --live', 'Watch usage interactively');
      cmd.option('-c, --compact', 'One row per account (live default)')
        .option('--full', 'Show the table with estimates and pace differences')
        .option('--interval <sec>', 'Live cache check interval, in seconds')
        .option('-i, --minutes <min>', 'Legacy live interval in minutes')
        .option('--no-chart', 'Hide the chart in live mode')
        .option('--image', 'Render chart as inline terminal image (auto on Ghostty/Kitty/iTerm2/WezTerm)')
        .option('--no-image', 'Force Braille text chart instead of inline image')
        .option('--values', 'Show gridline-aligned percentage values on pixel chart (default)')
        .option('--no-values', 'Hide gridline-aligned percentage values on pixel chart')
        .option('--estimate [mode]', 'Show estimate pace (linear, work, simple, or text)');
    }
    cmd.option('--from <time>', 'Start time (7d, 48h, ISO or epoch)')
      .option('--to <time>', 'End time (default now)');
    if (view === 'chart') cmd.option('--cost', 'Chart estimated API cost instead of quota usage')
      .option('--weekly', 'Group --cost by local calendar week')
      .option('-d, --days <n>', 'Calendar days for --cost (default 7, or 4 weeks with --weekly)');
    if (view === 'chart' || view === 'history') cmd.option('--legacy-db <path>', 'Read a v1 stats.sqlite file offline');
    if (view === 'history') cmd.option('-n, --limit <count>', 'Maximum samples', '200');
    else cmd.option('--width <cols>', 'Chart width').option('--height <rows>', 'Chart height');
    cmd.action((targets: string[] = [], local: Options) => {
      const parent = view === 'usage' ? ({} as Options) : usage.opts<Options>();
      const inherited: Options = view === 'history'
        ? {
            window: parent.window,
            refresh: parent.refresh,
            force: parent.force,
            json: parent.json,
            from: parent.from,
            to: parent.to,
          }
        : parent;
      if (local.cost) {
        const options = { ...parent, ...local };
        const unsupported = Object.keys(options).filter(k =>
          !(k === 'chart' && options.chart === true) && !['cost', 'weekly', 'days', 'provider', 'account', 'json'].includes(k));
        if (unsupported.length) throw new Error('Quota chart options cannot be combined with --cost: ' + unsupported.join(', '));
        const { scope } = resolveScope(targets, {
          cost: true, provider: [...(parent.provider ?? []), ...(local.provider ?? [])],
          account: [...(parent.account ?? []), ...(local.account ?? [])],
        });
        return runStats({ ...scope, view: 'chart', cost: true, weekly: local.weekly, days: local.days, json: options.json });
      }
      if (local.weekly || local.days !== undefined) throw new Error('--weekly and --days require --cost');
      return runUsage(view, targets, {
        ...inherited,
        ...local,
        account: [...(parent.account ?? []), ...(local.account ?? [])],
        provider: [...(parent.provider ?? []), ...(local.provider ?? [])],
        chart: view === 'history' ? false : parent.chart !== false && local.chart !== false,
        image: view === 'history' ? undefined : (local.image !== undefined ? local.image : parent.image),
        values: view === 'history' ? undefined : (local.values !== undefined ? local.values : parent.values),
        estimate: view === 'history' ? undefined : (local.estimate !== undefined ? local.estimate : parent.estimate),
      });
    });
  }
}

interface ResolvedUsageScope {
  scope: UsageScope;
  legacyExplicitProviders: string[];
  legacyTargetProviders: string[];
  legacyAccountPatterns: string[];
}

function resolveScope(targets: string[], opts: Options): ResolvedUsageScope {
  const accounts: { name: string; provider: string }[] = listAccounts();
  if (opts.cost) {
    for (const provider of Object.keys(systemHomes)) accounts.push({ name: 'system:' + provider, provider });
  }
  const knownProviders = new Set([...listProviderIds(), ...accounts.map((a) => normalizeProvider(a.provider))]);
  const rawProviders = opts.provider ?? [];
  const rawAccounts = opts.account ?? [];
  const rawTargets = targets.flatMap((t) => splitSelectors(t));

  const explicitProviders: string[] = [];
  for (const p of rawProviders) {
    const id = normalizeProvider(providerArg(p)!);
    if (!opts.legacyDb && !knownProviders.has(id)) {
      throw new Error(`Unknown provider: ${p}. Use asx ls to see registered names.`);
    }
    if (!explicitProviders.includes(id)) explicitProviders.push(id);
  }

  const targetProviders: string[] = [];
  const targetAccountPatterns: string[] = [];
  for (const tok of rawTargets) {
    const id = normalizeProvider(providerArg(tok)!);
    if (!tok.includes('*') && !tok.includes('?') && knownProviders.has(id)) {
      if (!targetProviders.includes(id)) targetProviders.push(id);
    } else {
      targetAccountPatterns.push(tok);
    }
  }

  const accountPatterns = [...rawAccounts, ...targetAccountPatterns];

  if (opts.legacyDb) {
    const allProviders = [...new Set([...explicitProviders, ...targetProviders])];
    return {
      scope: allProviders.length && !accountPatterns.length ? { providers: allProviders } : {},
      legacyExplicitProviders: explicitProviders,
      legacyTargetProviders: targetProviders,
      legacyAccountPatterns: accountPatterns,
    };
  }

  if (!accountPatterns.length) {
    const allProviders = [...new Set([...explicitProviders, ...targetProviders])];
    return {
      scope: allProviders.length ? { providers: allProviders } : {},
      legacyExplicitProviders: [],
      legacyTargetProviders: [],
      legacyAccountPatterns: [],
    };
  }

  const pool = explicitProviders.length
    ? accounts.filter((a) => explicitProviders.includes(normalizeProvider(a.provider)))
    : accounts;
  const poolNames = pool.map((a) => a.name);
  const allNames = accounts.map((a) => a.name);
  const matched = new Set<string>();

  for (const tp of targetProviders) {
    for (const a of accounts) {
      if (normalizeProvider(a.provider) === tp) matched.add(a.name);
    }
  }

  for (const pat of accountPatterns) {
    const hits = matchAccountPattern(poolNames, pat);
    if (!hits.length) {
      if (explicitProviders.length && matchAccountPattern(allNames, pat).length) {
        throw new Error(`No account matched "${pat}" in provider ${explicitProviders.join(', ')}.`);
      }
      throw new Error(`Unknown provider or account: ${pat}. Use asx ls to see registered names.`);
    }
    for (const h of hits) matched.add(h);
  }

  return {
    scope: { accounts: [...matched], ...(opts.cost && explicitProviders.length ? { providers: explicitProviders } : {}) },
    legacyExplicitProviders: [],
    legacyTargetProviders: [],
    legacyAccountPatterns: [],
  };
}

async function refreshUsage(poller: UsagePoller, scope: UsageScope, force: boolean, signal?: AbortSignal) {
  const pid = readDaemonPid();
  if (pid) {
    const base = daemonUrl();
    if (!await checkDaemon(base, pid, usageTimeout(signal, 2500))) {
      throw new Error('ASX daemon mismatch. Check asx status or run asx restart after upgrading.');
    }
    const query = new URLSearchParams();
    const { providers, accounts } = scopeLists(scope);
    for (const p of providers) query.append('provider', p);
    for (const a of accounts) query.append('account', a);
    if (!force) query.set('due', '1');
    const res = await fetch(base + '/api/usage/refresh?' + query, { method: 'POST', signal: usageTimeout(signal, 60000) });
    if (!res.ok) throw new Error(`Refresh failed (HTTP ${res.status})`);
    await res.json();
  } else {
    await poller.pollAll(force, scope, signal);
  }
}

function positive(value: string | undefined, fallback: number, max: number) {
  if (value == null) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`Expected 1–${max}, got ${value}`);
  return n;
}

export async function runUsage(mode: View, targets: string[] = [], opts: Options = {}) {
  const resolved = resolveScope(targets, opts);
  const { scope } = resolved;
  const estimateMode = parseEstimateMode(opts.estimate);
  if (opts.compact && opts.full) throw new Error('Choose either --compact or --full');
  const force = !!(opts.refresh || opts.force);
  const watch = mode === 'live' || !!opts.live;
  const live = watch && !opts.json && process.stdin.isTTY && process.stdout.isTTY;
  const view: LiveView = { chart: opts.chart !== false && (mode === 'chart' || watch), full: !!opts.full,
    window: opts.window };
  const limit = positive(opts.limit, 200, 100000);
  const width = positive(opts.width, process.stdout.columns || 80, 1000);
  const height = positive(opts.height, 21, 200);
  const interval = opts.minutes ? positive(opts.minutes, 5, 1440) * 60000 : positive(opts.interval, 5, 86400) * 1000;
  const opened = Date.now();
  const fixedEnd = opts.to && !/^\d+(?:\.\d+)?[smhdw]$/i.test(opts.to.trim());
  const range = () => {
    const now = fixedEnd ? opened : Date.now();
    const to = parseTimeArg(opts.to, now) ?? now;
    const from = parseTimeArg(opts.from, now) ?? to - (mode === 'history' ? 14 : 2) * 86400000;
    if (!(from < to && Number.isFinite(from) && Number.isFinite(to))) throw new Error('--from must precede --to');
    return { from, to };
  };
  range();
  if (opts.legacyDb && (force || watch)) throw new Error('--legacy-db is read-only. Omit --refresh and --live.');
  const history = (db: Database) => {
    const { from, to } = range();
    let effectiveScope: UsageScope = scope;
    if (opts.legacyDb && resolved.legacyAccountPatterns.length) {
      const allDbRows = db.query('SELECT DISTINCT account, provider FROM usage_history').all() as Array<{
        account: string;
        provider: string;
      }>;
      const poolRows = resolved.legacyExplicitProviders.length
        ? allDbRows.filter((r) => resolved.legacyExplicitProviders.includes(normalizeProvider(r.provider)))
        : allDbRows;
      const dbNames = [...new Set(poolRows.map((r) => r.account))];
      const matched = new Set<string>();
      for (const tp of resolved.legacyTargetProviders) {
        for (const r of allDbRows) {
          if (normalizeProvider(r.provider) === tp) matched.add(r.account);
        }
      }
      for (const pat of resolved.legacyAccountPatterns) {
        for (const hit of matchAccountPattern(dbNames, pat)) matched.add(hit);
      }
      effectiveScope = { accounts: [...matched] };
    }
    const points = readUsageHistory(db, {
      ...effectiveScope,
      from,
      to,
      window: mode === 'history' ? opts.window : undefined,
      limit: mode === 'history' ? limit : undefined,
      includeLatestQuotas: mode === 'chart' && !opts.legacyDb,
    });
    if (opts.json) return console.log(JSON.stringify(mode === 'history' ? points : seriesFor(points, opts.window), null, 2));
    if (mode === 'chart') {
      const detected = detectImageProtocol();
      const forced = opts.image === true ? detectImageProtocol(process.stdout, process.env, { ignoreTty: true }) : 'none';
      const protocol =
        opts.image === false
          ? 'none'
          : opts.image === true
            ? (forced === 'none' ? 'kitty' : forced)
            : detected;
      if (protocol !== 'none') {
        const pixel = renderPixelChart(points, from, to, width, height, protocol, {
          window: opts.window,
          showValues: opts.values !== false,
          estimate: estimateMode,
        });
        if (pixel) {
          process.stdout.write(pixel + '\n');
          return;
        }
      }
      return console.log(renderChart(points, from, to, width, height, Infinity, opts.window, estimateMode).join('\n'));
    }
    console.log(points.length ? points.map((p) =>
      `${formatTs(p.ts)}  ${p.account}  ${p.provider}  ${p.label}  ${p.pct.toFixed(1)}%  ${p.resetsAt ?? ''}`).join('\n') : emptyHistory);
  };
  if (opts.legacyDb) {
    const old = new Database(opts.legacyDb, { readonly: true });
    try { return history(old); } finally { old.close(); }
  }

  const db = new StatsDb();
  const poller = new UsagePoller(db);
  try {
    const refresh = (force: boolean, signal?: AbortSignal) =>
      refreshUsage(poller, force && view.account ? { accounts: [view.account] } : scope, force, signal);
    if (!live && force) await refresh(true);
    if (mode === 'history' || (mode === 'chart' && !live)) return history(db.db);
    const load = () => collectUsageTableRows(db, scope);
    let rows = load();
    let next = nextRefreshAt(db, scope);
    let points: ReturnType<typeof readUsageHistory> | undefined;
    let lastRead = Date.now();
    let lastAttempt = 0;
    let chartRev = 0;
    const reload = () => {
      rows = load();
      points = undefined;
      next = nextRefreshAt(db, scope);
      lastRead = Date.now();
      chartRev++;
    };
    const detectedLive = detectImageProtocol();
    const forcedLive = opts.image === true ? detectImageProtocol(process.stdout, process.env, { ignoreTty: true }) : 'none';
    const liveProtocol =
      opts.image === false
        ? 'none'
        : opts.image === true
          ? (forcedLive === 'none' ? 'kitty' : forcedLive)
          : detectedLive;
    const showValues = opts.values !== false;

    function draw(cols: number, lines: number): LiveFrame {
      const now = Date.now();
      if (live && now - lastRead >= interval) reload();
      const selected = rows.filter((r) => !view.account || r.accountName === view.account)
        .map((r) => view.window ? { ...r, windows: r.windows.filter((w) => matchesSeriesLabel(w.windowLabel, view.window!)) } : r);
      if (opts.json) return [JSON.stringify(selected, null, 2)];
      if (!watch && !opts.compact && !opts.full) return renderUsageTableLines(selected, now);
      let body = summaryLines(selected, now, cols, view.full, next);
      if (view.full && live) body = columnizeTable(body, cols, lines);
      if (view.chart) {
        const { from, to } = range();
        points ??= readUsageHistory(db.db, { ...scope, from, to, includeLatestQuotas: true });
        const visible = points.filter((p) => p.ts >= from && p.ts <= to && Number.isFinite(p.pct) &&
          (!view.account || p.account === view.account) && (!view.window || matchesSeriesLabel(p.label, view.window)));
        const space = lines - body.length;
        const chartCols = Math.min(200, opts.width ? Math.min(width, cols) : cols);
        if (live && liveProtocol !== 'none' && space >= 6 && chartCols >= 20) {
          if (!visible.length) {
            body.push(emptyHistory);
            return body;
          }
          const plotRows = Math.min(61, snapChartHeight(height, Math.max(4, space - 2)));
          const chartRows = plotRows + 2;
          const key = [
            liveProtocol,
            chartRev,
            body.length,
            chartCols,
            chartRows,
            view.account ?? '',
            view.window ?? '',
            showValues ? 1 : 0,
            estimateMode ?? '',
            Math.floor(from / 60_000),
            Math.floor(to / 60_000),
          ].join('|');
          return {
            lines: body,
            image: {
              row: body.length,
              cols: chartCols,
              rows: chartRows,
              key,
              protocol: liveProtocol,
              render: () =>
                renderPixelChart(
                  visible,
                  from,
                  to,
                  chartCols,
                  height,
                  liveProtocol,
                  { window: view.window, showValues, available: space, estimate: estimateMode },
                  { id: LIVE_KITTY_IMAGE_ID, placementId: 1, noCursorMove: true },
                ),
            },
          };
        }
        if (space >= 5) body.push(...renderChart(visible, from, to, opts.width ? Math.min(width, cols) : cols, height, space, view.window, estimateMode));
        else body.push('Chart needs more rows · ↑↓ focus');
      }
      return body;
    }
    if (!live) {
      const frame = draw(width, Infinity);
      return console.log((Array.isArray(frame) ? frame : frame.lines).join('\n'));
    }
    await runUsageLive(view, {
      force, draw,
      choices: () => ({
        accounts: rows.map((r) => r.accountName),
        windows: [...new Set(rows.flatMap((r) => r.windows.map((w) => w.windowLabel).filter((l) => !amountLabel.test(l))))],
      }),
      due: () => next != null && Date.now() >= Math.max(next, lastAttempt + interval),
      refresh: async (force, signal) => {
        lastAttempt = Date.now();
        try { await refresh(force, signal); } finally { if (!signal.aborted) reload(); }
      },
    });
  } finally {
    db.close();
  }
}
