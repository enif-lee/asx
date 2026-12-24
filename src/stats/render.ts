import chalk from 'chalk';
import { localDateKey } from '../integrations/slack-report.js';
import { padDisplay, truncateAnsi } from '../ui/usage-live.js';
import { providerAccent } from '../provider-colors.js';
import { SERIES_PALETTE } from '../ui/usage-chart.js';
import type { Summary, Totals } from './report.js';

// Text charts use terminal cells. At ~8 px per column, 75 columns fit in 600 px.
const MAX_CHART_COLUMNS = 75;

export const metrics = ['tokens', 'cost', 'requests'] as const;
type Metric = typeof metrics[number];
type Period = 'daily' | 'weekly';
type Row = { label: string; usage: Totals; detail?: string; highlight?: boolean };

function costLabel(row: Totals) {
  if (row.estimatedUsd === null) return 'N/A';
  const cost = row.estimatedUsd;
  return (cost > 0 && cost < 0.01 ? '<$0.01' : '$' + cost.toFixed(2)) + (row.unpricedRequests ? '*' : '');
}

const short = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const number = (n: number) => n.toLocaleString('en-US');
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
const size = (s: string) => Bun.stringWidth(s);

function section(title: string, rows: Row[], width: number): string[] {
  const header = ['Req', 'Input', 'Output', 'Cache read', 'Write', 'Total', 'Est. USD'];
  const numeric = rows.map(({ usage: r }) =>
    [r.requests, r.inputTokens, r.outputTokens, r.cachedTokens, r.cacheWriteTokens, r.totalTokens]);
  // Keep exact values wherever they fit. Drop less important columns last.
  const columns = [0, 1, 2, 3, 4, 5, 6];
  const labelWidth = Math.min(36, Math.max(15, ...rows.map(r => size(r.label))));
  const cells = numeric.map((values, i) => [...values.map(number), costLabel(rows[i]!.usage)]);
  const widths = () => header.map((h, j) => Math.max(h.length, ...cells.map(row => row[j]!.length)));
  let sizes = widths();
  const available = () => width - columns.reduce((sum, col) => sum + sizes[col]! + 2, 0);
  if (available() < labelWidth) {
    numeric.forEach((values, i) => values.forEach((n, j) => { cells[i]![j] = short.format(n); }));
    sizes = widths();
  }
  for (const index of [4, 3, 1, 2, 0]) {
    if (available() >= Math.min(labelWidth, Math.floor(width / 3))) break;
    columns.splice(columns.indexOf(index), 1);
  }
  const labelCols = Math.max(8, available());
  const lines = [chalk.bold.cyan(padDisplay(title, labelCols)) + chalk.dim(columns.map(c => header[c]!.padStart(sizes[c]! + 2)).join('')),
    chalk.dim('─'.repeat(width))];
  rows.forEach(({ label, detail, highlight }, i) => {
    const text = clean(label);
    const shown = size(text) > labelCols ? truncateAnsi(text, labelCols - 1) + '…' : text;
    let line = (highlight ? chalk.bold.cyan : chalk.white)(padDisplay(shown, labelCols));
    for (const col of columns) {
      const cell = cells[i]![col]!.padStart(sizes[col]! + 2);
      line += col === 6 ? chalk.green(cell) : col === 5 || highlight ? chalk.bold(cell) : chalk.dim(cell);
    }
    lines.push(line);
    if (shown !== text) lines.push('    ' + text.trim());
    if (detail) lines.push(chalk.dim('    ' + clean(detail)));
  });
  return lines;
}

function weekRange(week: string, start: string, end: string) {
  const sunday = new Date(week + 'T12:00:00');
  sunday.setDate(sunday.getDate() + 6);
  const last = localDateKey(sunday.getTime());
  const from = week < start ? start : week;
  const to = last > end ? end : last;
  return from === to ? from : from + '–' + (from.slice(0, 4) === to.slice(0, 4) ? to.slice(5) : to);
}

function chart(summary: Summary, period: Period, metric: Metric, width: number, since: number, until: number) {
  const value = (row: Totals) => metric === 'tokens' ? row.totalTokens : metric === 'requests' ? row.requests : row.estimatedUsd ?? 0;
  const label = (row: Totals) => metric === 'cost' ? costLabel(row) : number(value(row));
  const buckets = new Map(summary[period].map(row => ['day' in row ? row.day : row.week, row]));
  const date = new Date(since);
  date.setHours(0, 0, 0, 0);
  if (period === 'weekly') date.setDate(date.getDate() - (date.getDay() + 6) % 7);
  const entries = [];
  const start = localDateKey(since);
  const end = localDateKey(until);
  const keys = [...buckets.keys()];
  let index = 0;
  let emptyRun = 0;
  while (date.getTime() <= until) {
    const key = localDateKey(date.getTime());
    const usage = buckets.get(key);
    if (usage) {
      index++;
      emptyRun = 0;
    } else if (++emptyRun > 31) {
      entries.push({ title: '…', usage: undefined, text: '—' });
      if (!keys[index]) break;
      date.setTime(new Date(keys[index] + 'T00:00:00').getTime());
      continue;
    }
    const title = period === 'weekly' ? weekRange(key, start, end) : key;
    entries.push({ title, usage, text: usage ? label(usage) : '—' });
    date.setDate(date.getDate() + (period === 'weekly' ? 7 : 1));
  }
  const peak = Math.max(...summary[period].map(value));
  const labelCols = Math.max(...entries.map(r => size(r.title)));
  const valueCols = Math.max(...entries.map(r => r.text.length));
  const barCols = Math.max(1, width - labelCols - valueCols - 5);
  const symbols = ['█', '▓', '▒', '░', '▥', '▧', '▨', '▩'];
  const series = summary.byProvider.map(({ provider }, i) => {
    const color = chalk.hex(providerAccent(provider) ?? SERIES_PALETTE[i % SERIES_PALETTE.length]!);
    const symbol = symbols[i % symbols.length]!;
    return { provider, color, symbol };
  });
  const lines = [
    chalk.bold.cyan(metric === 'cost' ? 'Est. USD' : metric === 'requests' ? 'Requests' : 'Total tokens') +
      '   ' + series.map(s => s.color(s.symbol + ' ' + clean(s.provider))).join('   '),
    chalk.dim('─'.repeat(width)),
  ];
  for (const { title, usage, text } of entries) {
    let bar = '';
    if (usage && peak > 0 && value(usage) > 0) {
      const length = Math.max(1, Math.round(value(usage) / peak * barCols));
      let sum = 0, used = 0;
      for (const { provider, color, symbol } of series) {
        const segment = usage.byProvider.find(p => p.provider === provider);
        if (!segment) continue;
        sum += value(segment);
        const next = Math.round(sum / value(usage) * length);
        bar += color(symbol.repeat(next - used));
        used = next;
      }
    }
    lines.push(padDisplay(title, labelCols) + chalk.dim('  │ ') + padDisplay(bar, barCols) + ' ' + chalk.bold(text.padStart(valueCols)));
  }
  return lines;
}

export function renderStats(summary: Summary, since: number, until: number, period?: Period, metric?: Metric,
  width = Math.min(process.stdout.columns || 120, 140)) {
  if (metric) width = Math.min(width, MAX_CHART_COLUMNS);
  const { totals, byAccount, byProvider, byModel, pricing } = summary;
  const start = localDateKey(since), end = localDateKey(until);
  const title = period === 'weekly' ? 'Weekly' : period === 'daily' ? 'Daily' : 'Usage';
  const lines = [
    chalk.bold.cyan('ASX') + chalk.bold('  ' + title + (metric ? ' chart' : ' report')) + chalk.dim('   ' + start + ' → ' + end),
    chalk.bold(number(totals.totalTokens)) + ' tokens   ' + number(totals.requests) + ' requests   ' + chalk.green.bold(costLabel(totals)) + ' est.',
  ];
  if (!totals.requests) lines.push('', 'No recorded usage for this selection.');
  else if (period && metric) lines.push('', ...chart(summary, period, metric, width, since, until));
  else {
    if (period) {
      const rows: Row[] = [];
      for (const usage of summary[period]) {
        const label = 'day' in usage ? usage.day : weekRange(usage.week, start, end);
        if (usage.byProvider.length === 1) {
          const item = usage.byProvider[0]!;
          rows.push({ label, usage, highlight: true, detail: [item.provider, ...item.modelsUsed].join(' · ') });
          continue;
        }
        rows.push({ label, usage, highlight: true });
        for (const item of usage.byProvider) {
          rows.push({ label: '  ' + item.provider, usage: item, detail: item.modelsUsed.join(' · ') });
        }
      }
      rows.push({ label: 'Total', usage: totals, highlight: true });
      lines.push('', ...section(period === 'daily' ? 'Day' : 'Week', rows, width));
    }
    lines.push('', ...section('Providers', byProvider.map(r => ({ label: r.provider, usage: r })), width));
    lines.push('', ...section('Accounts', byAccount.map(r => ({
      label: r.accountName + (r.accountName.startsWith('system:') ? '' : ' · ' + r.provider), usage: r,
    })), width));
    lines.push('', ...section('Models', byModel.map(r => ({ label: r.model, usage: r })), width));
  }
  const note = metric ? 'USD estimates · input incl. cache' : 'API estimates in USD · input includes cache';
  lines.push('', chalk.dim('OpenRouter · ' + pricing.date + ' · ' + note));
  if (totals.unpricedRequests) {
    const missing = byModel.filter(m => m.unpricedRequests).map(m => clean(m.model));
    lines.push(chalk.yellow('* Excluded ' + totals.unpricedRequests + ' unpriced requests: ' + missing.join(', ')));
  }
  return lines.map(line => Bun.wrapAnsi(line, width, { hard: true, trim: false })).join('\n');
}
