import { scopeLists, type UsageScope } from '../daemon/poller.js';
import { amountLabel, formatDeviation, formatResetExpiry, paceFor, primaryLabel, representativeWindow, resetCouponUrgency } from '../usage-pace.js';
import chalk from 'chalk';
import Table from 'cli-table3';
import { getLiveProfilePids, getRunningAgyPids } from '../platform/process.js';
import type { ResetCoupon } from '../providers/types.js';
import { getActiveAccountName, loadAccountsFile, normalizeProvider } from '../store/accounts.js';
import { getProfileDir } from '../store/paths.js';
import type { StatsDb } from '../store/sqlite.js';
import { formatReset, LEVEL_COLOR, renderUsageBar } from './usage-bar.js';
import { encodeKittyDelete } from './usage-chart-pixel.js';

const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/y;

/** Pad plain text to a display width (CJK and emoji take two columns). */
export function padDisplay(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - Bun.stringWidth(text)));
}

export function truncateAnsi(line: string, cols: number): string {
  let out = '';
  let visible = 0;
  let i = 0;
  let cut = false;
  while (i < line.length) {
    ANSI_RE.lastIndex = i;
    const m = ANSI_RE.exec(line);
    if (m) {
      out += m[0];
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(line.codePointAt(i)!);
    // Display columns, not characters: CJK and emoji take two
    const width = Bun.stringWidth(ch);
    if (visible + width > cols) {
      cut = true;
      break;
    }
    out += ch;
    visible += width;
    i += ch.length;
  }
  return cut && out.includes('\u001b') ? `${out}\u001b[0m` : out;
}

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

export function columnizeTable(lines: string[], cols: number, rows: number): string[] {
  if (lines.length <= rows) return lines;
  const plain = lines.map(stripAnsi);
  const top = plain.findIndex((l) => l.startsWith('┌'));
  const bottom = plain.findIndex((l) => l.startsWith('└'));
  const seps = plain.map((l, i) => (l.startsWith('├') ? i : -1)).filter((i) => i > top && i < bottom);
  if (top < 0 || bottom < 0 || seps.length < 2) return lines;
  const width = plain[top]!.length;
  const gap = 2;
  const maxN = Math.floor((cols + gap) / (width + gap));
  if (maxN < 2) return lines;

  const header = lines.slice(top, seps[0]! + 1);
  const sep = lines[seps[1]!]!;
  const blocks: string[][] = [];
  const bounds = [...seps, bottom];
  for (let i = 0; i < bounds.length - 1; i++) blocks.push(lines.slice(bounds[i]! + 1, bounds[i + 1]!));
  const tail = lines.slice(bottom + 1);
  const room = rows - tail.length;

  const colHeight = (bs: string[][]) => header.length + bs.reduce((n, b) => n + b.length, 0) + bs.length;
  const pack = (n: number, limit: number): string[][][] | null => {
    const out: string[][][] = [[]];
    for (const b of blocks) {
      const cur = out[out.length - 1]!;
      if (cur.length && colHeight([...cur, b]) > limit) {
        if (out.length === n) return null;
        out.push([b]);
      } else {
        cur.push(b);
      }
    }
    return out;
  };

  let best: string[][][] | null = null;
  for (let n = 2; n <= Math.min(maxN, blocks.length); n++) {
    let lo = Math.max(...blocks.map((b) => colHeight([b])));
    let hi = colHeight(blocks);
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pack(n, mid)) hi = mid;
      else lo = mid + 1;
    }
    best = pack(n, lo);
    if (lo <= room) break;
  }
  if (!best) return lines;

  const columns = best.map((bs) => [
    ...header,
    ...bs.flatMap((b, i) => (i === 0 ? b : [sep, ...b])),
    lines[bottom]!,
  ]);
  const height = Math.max(...columns.map((c) => c.length));
  const blank = ' '.repeat(width);
  const merged: string[] = [];
  for (let r = 0; r < height; r++) {
    merged.push(columns.map((c) => c[r] ?? blank).join(' '.repeat(gap)));
  }
  return [...lines.slice(0, top), ...merged, ...tail];
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface UsageTableRow {
  accountName: string;
  provider: string;
  active: boolean;
  busy: boolean;
  windows: Array<{
    windowLabel: string;
    usedPct: number;
    resetsAt: string | null;
    windowStart: string | null;
  }>;
  resets?: ResetCoupon[] | null;
  error: string | null;
  fetchedAt?: number | null;
  disabled?: boolean;
}

export function collectUsageTableRows(db: StatsDb, scopeOrProvider?: UsageScope | string, account?: string): UsageTableRow[] {
  const scope: UsageScope =
    typeof scopeOrProvider === 'string'
      ? { provider: scopeOrProvider, account }
      : { ...(scopeOrProvider ?? {}), ...(account ? { account } : {}) };
  const { providers, accounts: wantedAccounts } = scopeLists(scope);
  const providerSet = providers.length ? new Set(providers) : null;
  const accountSet = wantedAccounts.length ? new Set(wantedAccounts) : null;
  const { accounts, active: activeNames } = loadAccountsFile();
  return accounts
    .filter((a) => (!providerSet || providerSet.has(normalizeProvider(a.provider))) && (!accountSet || accountSet.has(a.name)))
    .map((a) => {
    const quotas = db.getQuotas(a.name);
    const poll = db.getPollState(a.name);
    const active = getActiveAccountName(a.provider, activeNames) === a.name;
    const pids =
      a.kind === 'single_slot' && a.provider === 'agy'
        ? active ? getRunningAgyPids() : []
        : getLiveProfilePids(a.profileDir ?? getProfileDir(a.provider, a.name));
    return {
      accountName: a.name,
      provider: a.provider,
      active,
      busy: pids.length > 0,
      disabled: !!a.disabled,
      fetchedAt: quotas[0]?.fetchedAt ?? null,
      windows: quotas.map((w) => ({
        windowLabel: w.windowLabel,
        usedPct: w.usedPct,
        resetsAt: w.resetsAt,
        windowStart: w.windowStart,
      })),
      resets: poll?.resets ?? null,
      error: poll?.lastError ?? null,
    };
  });
}

function formatResetCouponLines(resets: ResetCoupon[], nowMs: number): string[] {
  if (resets.length === 0) return [`${chalk.dim('resets'.padEnd(7))} ${chalk.dim('0 left')}`];
  return resets.map((r) => {
    const exp = formatResetExpiry(r.expiresAt, nowMs);
    const kind = r.label && r.label.toLowerCase() !== 'reset' && r.label.toLowerCase() !== 'resets' ? ` · ${r.label}` : '';
    const urgency = resetCouponUrgency(r, nowMs);
    if (urgency === 'urgent') {
      return `${chalk.redBright('resets'.padEnd(7))} ${chalk.redBright.bold(`${r.remaining} left${kind}${exp ? ` (${exp})` : ''}`)}`;
    }
    if (urgency === 'soon') {
      const orange = chalk.hex('#ff9500');
      return `${orange('resets'.padEnd(7))} ${orange.bold(`${r.remaining} left${kind}${exp ? ` (${exp})` : ''}`)}`;
    }
    return `${chalk.dim('resets'.padEnd(7))} ${r.remaining} left${kind}${exp ? chalk.dim(` (${exp})`) : ''}`;
  });
}

export function renderUsageTableLines(rows: UsageTableRow[], nowMs = Date.now(), showEstimate = false): string[] {
  if (rows.length === 0) {
    return [chalk.dim('No accounts registered. Run `asx login claude <name>` or `asx add zai <name> --api-key <key>`.')];
  }

  const table = new Table({
    head: [chalk.cyan('Account'), chalk.cyan('Provider'), chalk.cyan('Usage')],
    style: { head: [], border: chalk.level ? ['gray'] : [] },
  });

  for (const row of rows) {
    const nameBadge = row.active ? chalk.bold.white(`* ${row.accountName}`) : `  ${row.accountName}`;
    const busySuffix = row.disabled ? ' [off]' : row.busy ? chalk.yellow(' [run]') : '';
    let usageCell: string;
    if (row.windows.length === 0) {
      const lines = [row.error ? chalk.yellow(row.error) : chalk.dim('no cached quota (press r or --refresh)')];
      if (row.resets != null) lines.push(...formatResetCouponLines(row.resets, nowMs));
      usageCell = lines.join('\n');
    } else {
      const lines = row.windows
        .map((w) => {
          // Credits are an amount, not a quota window: text only, no bar
          const credit = amountLabel.exec(w.windowLabel);
          if (credit) return `${chalk.dim(credit[1]!.toLowerCase().padEnd(7))} ${credit[2]}`;
          const { estimatePct, deviation } = paceFor(w, nowMs);
          const bar = renderUsageBar(w.usedPct, estimatePct, showEstimate ? 10 : 20);
          const pct = `${w.usedPct.toFixed(1).padStart(5)}%`;
          const reset = w.resetsAt ? chalk.dim(` (${formatReset(w.resetsAt, nowMs)})`) : '';
          const estimate = showEstimate && estimatePct != null && deviation != null
            ? ` vs ${estimatePct.toFixed(1)}% ${formatDeviation(deviation)}` : '';
          return `${chalk.dim(w.windowLabel.padEnd(7))} ${bar} ${pct}${estimate}${reset}`;
        });
      if (row.resets != null) lines.push(...formatResetCouponLines(row.resets, nowMs));
      usageCell = lines.join('\n');
      if (row.error) {
        usageCell += `\n${chalk.yellow(`stale: ${row.error}`)}`;
      }
    }
    table.push([`${nameBadge}${busySuffix}`, chalk.dim(row.provider), usageCell]);
  }

  const legend = chalk.dim('Legend: █ used · ▒ elapsed pace · ░ remaining (bright excess = over pace)');
  return [...table.toString().split('\n'), legend];
}


export function compactLines(rows: UsageTableRow[], now: number, width: number): string[] {
  if (!rows.length) return renderUsageTableLines(rows);
  const nameWidth = Math.min(Math.max(6, ...rows.map((r) => Bun.stringWidth(r.accountName))), Math.max(6, Math.floor(width / 4)));
  const providerWidth = Math.max(6, ...rows.map((r) => r.provider.length));
  return rows.map((r) => {
    const lead = (r.active ? '*' : ' ') + (r.busy ? '●' : ' ') + padDisplay(truncateAnsi(r.accountName, nameWidth), nameWidth);
    const provider = width >= 46 ? ' ' + chalk.dim(r.provider.padEnd(providerWidth)) : '';
    const state = r.disabled ? 'off ' : r.error ? chalk.yellow(r.windows.length ? 'stale ' : 'error ') : '';
    const top = representativeWindow(r.windows, now);
    const primary = r.windows.filter((w) => primaryLabel.test(w.windowLabel));
    const windows = primary.length ? primary : r.windows.slice(0, 2);
    const bars = windows.map((w) => {
      if (amountLabel.test(w.windowLabel)) return w.windowLabel;
      const { estimatePct, level } = paceFor(w, now);
      const bar = width >= 60 ? renderUsageBar(w.usedPct, estimatePct, width >= 80 ? 9 : 5) + ' ' : '';
      return `${w.windowLabel} ${bar}${LEVEL_COLOR[level](Math.round(w.usedPct) + "%")}`;
    });
    if (top && !windows.some((w) => w.windowLabel === top.windowLabel) && top.level === 'danger') {
      bars.unshift(chalk.red(`!${top.windowLabel} ${Math.round(top.usedPct)}%`));
    }
    if (r.resets && r.resets.length > 0) {
      const active = r.resets.filter((c) => c.remaining > 0);
      const total = active.reduce((s, c) => s + c.remaining, 0);
      if (total > 0) {
        const expMsList = active
          .map((c) => (c.expiresAt ? Date.parse(c.expiresAt) : NaN))
          .filter(Number.isFinite)
          .sort((a, b) => a - b);
        const chosenMs = expMsList.find((ms) => ms > now) ?? expMsList[0];
        const expHint = chosenMs != null ? ` (${formatResetExpiry(new Date(chosenMs).toISOString(), now)})` : '';
        const text = `resets ${total}${expHint}`;
        const hasUrgent = active.some((c) => resetCouponUrgency(c, now) === 'urgent');
        const hasSoon = active.some((c) => resetCouponUrgency(c, now) === 'soon');
        bars.push(hasUrgent ? chalk.redBright.bold(text) : hasSoon ? chalk.hex('#ff9500').bold(text) : chalk.dim(text));
      }
    }
    return `${lead}${provider}  ${state}${bars.join('  ') || r.error || 'no cache · use -r'}`;
  });
}

export function summaryLines(rows: UsageTableRow[], now: number, width: number, full: boolean, next: number | null) {
  const updated = Math.max(0, ...rows.map((r) => r.fetchedAt ?? 0));
  const over = rows.filter((r) => representativeWindow(r.windows, now)?.level === 'danger').length;
  const header = [updated ? 'Updated ' + formatClock(updated) : 'No samples',
    next == null ? '' : next > now ? 'next ' + formatCountdown(next - now) : 'refresh due'].filter(Boolean).join(' · ');
  const footer = `${rows.length} account${rows.length === 1 ? '' : 's'} · ${over} over pace · ${rows.filter((r) => r.busy).length} running`;
  return [chalk.bold(header), ...(full ? renderUsageTableLines(rows, now, true) : compactLines(rows, now, width)), chalk.dim(footer)];
}

export interface LiveView {
  chart: boolean;
  full: boolean;
  account?: string;
  window?: string;
}

export const LIVE_KITTY_IMAGE_ID = 77;

export interface LiveImageOverlay {
  /** 0-indexed row where the inline image begins. */
  row: number;
  cols: number;
  rows: number;
  /** Stable key; when unchanged across 1s ticks, the image is kept in place without re-sending. */
  key: string;
  protocol: 'kitty' | 'iterm2';
  /** Lazily generates the protocol escape sequence only when `key` changes. */
  render: () => string | null;
}

export type LiveFrame = string[] | { lines: string[]; image?: LiveImageOverlay };

export async function runUsageLive(view: LiveView, options: {
  choices: () => { accounts: string[]; windows: string[] };
  draw: (width: number, height: number) => LiveFrame;
  refresh: (force: boolean, signal: AbortSignal) => Promise<void>;
  due: () => boolean;
  force: boolean;
}) {
  const out = process.stdout;
  const input = process.stdin;
  const controller = new AbortController();
  let task: Promise<void> | undefined;
  let done = false;
  let error = '';
  let placed: { key: string; row: number; rows: number; cols: number; protocol: 'kitty' | 'iterm2' } | undefined;

  const draw = () => {
    if (done) return;
    const width = out.columns || 80;
    const height = out.rows || 24;
    let body: string[];
    let image: LiveImageOverlay | undefined;
    try {
      const frame = options.draw(width, height - 1);
      if (Array.isArray(frame)) {
        body = [...frame];
      } else {
        body = [...frame.lines];
        image = frame.image;
      }
    } catch (err) {
      body = [chalk.red(String(err))];
      image = undefined;
    }

    if (image && (image.row < 0 || image.rows <= 0 || image.cols <= 0 || image.row + image.rows > height - 1)) {
      image = undefined;
    }

    const keys = width < 64 ? '↑↓ acct  ←→ win  c/f  r  q quit' : '↑↓ account · ←→ window · c chart · f full · r refresh · q quit';
    const syncStart = '\u001b[?2026h';
    const syncEnd = '\u001b[?2026l';

    const samePlacement = Boolean(
      image &&
      placed &&
      placed.key === image.key &&
      placed.row === image.row &&
      placed.rows === image.rows &&
      placed.cols === image.cols &&
      placed.protocol === image.protocol,
    );

    if (image && samePlacement) {
      // Unchanged chart: update only text rows outside the image region
      const status = error || (task ? 'Refreshing… ' : '') + keys;
      const rows = body.slice(0, Math.max(0, height - 1));
      while (rows.length < height - 1) rows.push('');
      rows.push(chalk.gray(status));
      let seq = syncStart;
      for (let r = 0; r < rows.length; r++) {
        if (r >= image.row && r < image.row + image.rows) continue;
        seq += `\u001b[${r + 1};1H${truncateAnsi(rows[r]!, width)}\u001b[K`;
      }
      out.write(seq + syncEnd);
      return;
    }

    if (image) {
      let payload: string | null = null;
      try {
        payload = image.render();
      } catch (err) {
        error = String(err);
      }
      if (payload) {
        const status = error || (task ? 'Refreshing… ' : '') + keys;
        const rows = body.slice(0, Math.max(0, height - 1));
        while (rows.length < height - 1) rows.push('');
        rows.push(chalk.gray(status));
        let seq = syncStart;
        if (placed?.protocol === 'kitty') seq += encodeKittyDelete(LIVE_KITTY_IMAGE_ID);
        // Clear image band rows to blank so no text peeks behind the PNG
        for (let r = image.row; r < image.row + image.rows && r < height - 1; r++) {
          rows[r] = '';
        }
        seq += '\u001b[H' + rows.map((line) => truncateAnsi(line, width) + '\u001b[K').join('\r\n') + '\u001b[J';
        seq += `\u001b[${image.row + 1};1H${payload}`;
        out.write(seq + syncEnd);
        placed = { key: image.key, row: image.row, rows: image.rows, cols: image.cols, protocol: image.protocol };
        return;
      }
    }

    if (body.length >= height) {
      body.splice(Math.max(0, height - 2), Infinity, '… ↑↓ focus one account');
    }
    const status = error || (task ? 'Refreshing… ' : '') + keys;
    const rows = body.slice(0, Math.max(0, height - 1));
    while (rows.length < height - 1) rows.push('');
    rows.push(chalk.gray(status));
    let seq = syncStart;
    if (placed?.protocol === 'kitty') seq += encodeKittyDelete(LIVE_KITTY_IMAGE_ID);
    placed = undefined;
    seq += '\u001b[H' + rows.map((line) => truncateAnsi(line, width) + '\u001b[K').join('\r\n') + '\u001b[J';
    out.write(seq + syncEnd);
  };
  const refresh = (force: boolean) => {
    if (task || done) return;
    error = '';
    task = options.refresh(force, controller.signal).catch((err) => { error = String(err); }).finally(() => { task = undefined; draw(); });
    draw();
  };
  await new Promise<void>((resolve) => {
    const tick = setInterval(() => {
      if (!task && options.due()) refresh(false);
      else draw();
    }, 1000);
    const restore = () => {
      const del = placed?.protocol === 'kitty' ? encodeKittyDelete(LIVE_KITTY_IMAGE_ID) : '';
      out.write(del + '\u001b[?25h\u001b[?1049l');
    };
    const raw = input.isRaw;
    const onResize = () => {
      if (placed) placed.key = '';
      draw();
    };
    const finish = () => {
      if (done) return;
      done = true;
      controller.abort();
      clearInterval(tick);
      out.off('resize', onResize);
      input.off('data', onKey);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      process.off('exit', restore);
      input.setRawMode(!!raw);
      input.pause();
      restore();
      resolve();
    };
    const onKey = (buf: Buffer) => {
      const key = buf.toString();
      if (['q','Q','\u0003','\u001b'].includes(key)) return finish();
      if (key.toLowerCase() === 'r') return refresh(true);
      if (key === 'f') view.full = !view.full;
      if (key === 'c') view.chart = !view.chart;
      if (/^\x1b\[[ABCD]$/.test(key)) {
        const axis = /[AB]$/.test(key) ? 'account' : 'window';
        const values = [undefined, ...options.choices()[axis === 'account' ? 'accounts' : 'windows']];
        const shift = /[AD]$/.test(key) ? -1 : 1;
        view[axis] = values[(values.indexOf(view[axis]) + shift + values.length) % values.length];
      }
      draw();
    };
    out.write('\u001b[?1049h\u001b[?25l');
    process.on('exit', restore);
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
    out.on('resize', onResize);
    input.setRawMode(true);
    input.resume();
    input.on('data', onKey);
    draw();
    if (options.force || options.due()) refresh(options.force);
  });
  await task;
}
