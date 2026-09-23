import chalk from 'chalk';
import { renderUsageBar } from './utils/bar.js';

// `asx usage --compact`: one line per account, windows side by side with
// narrow bars. Built from the same usage text the table shows, so every
// provider works without a second fetch path.
//
// Bars are redrawn with renderUsageBar (same pace colors) from the parsed
// used % and elapsed fraction, never copied: the 5-minute usage cache keeps
// whatever the fetching process rendered, which is uncolored when that
// process had no TTY (gateway container, piped runs).

const SGR = /\u001b\[[0-9;]*m/g;
const stripAnsi = (s: string) => s.replace(SGR, '');
// One bar cell with its styling: opening codes, glyph, closing codes.
const CELL_RE = /((?:\u001b\[(?!(?:0|22|39|49)m)[0-9;]*m)*)([█▒░])((?:\u001b\[(?:0|22|39|49)m)*)/g;
const DIM = '\u001b[2m';

/** Providers whose usage bars shade elapsed window time (pace-aware). */
export const PACE_PROVIDERS = new Set(['codex', 'claude', 'cursor', 'grok', 'devin']);

/**
 * Windows compact views (compact lines, the live chart) leave out: side
 * quotas that crowd the line without saying how much of the plan is left —
 * Antigravity's Claude pool, Claude's per-model Fable and Extra (API spend),
 * Codex API credits, Cursor's api pool.
 */
export function isMinorWindow(provider: string, label: string): boolean {
  const l = stripAnsi(label).trim().toLowerCase();
  switch (provider) {
    case 'agy': return /^claude\b/.test(l);
    case 'claude': return l === 'fable' || l === 'extra' || l.startsWith('api');
    case 'codex': return l.startsWith('credits') || l.startsWith('api');
    case 'cursor': return l === 'api';
    default: return false;
  }
}

export interface UsageWindowCell {
  label: string;
  usedPct: number;
  /** Elapsed fraction of the window (0..1); null = unknown (absolute color bands). */
  elapsed: number | null;
  /** Compact reset, e.g. `3d13h`, `4h10m`, `now`; '' when unknown. */
  reset: string;
}

/** Window length from its label: `5h`, `7d`, `gemini (7d)`, `daily`, `weekly`, `web/mo`. */
export function windowSecsFromLabel(label: string): number | null {
  const l = label.toLowerCase();
  const n = l.match(/(\d+)\s*([hd])\b/);
  if (n) return Number(n[1]) * (n[2] === 'h' ? 3600 : 86400);
  if (/\bdaily\b|\bday\b/.test(l)) return 86400;
  if (/\bweekly\b|\bweek\b/.test(l)) return 7 * 86400;
  if (/\bmonthly\b|\bmonth\b|\/mo\b|\bmo\b/.test(l)) return 30 * 86400;
  return null;
}

/** Seconds left from a compact reset (`3d12h`, `4h10m`, `10m`, `now`). */
function secsFromReset(reset: string): number | null {
  if (!reset) return null;
  if (reset === 'now') return 0;
  const m = reset.match(/^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return (Number(m[1] || 0) * 86400) + (Number(m[2] || 0) * 3600) + (Number(m[3] || 0) * 60);
}

/**
 * Elapsed fraction as renderUsageBar drew it: ▒ marks elapsed-but-unspent
 * cells (under pace), dim █ marks the elapsed estimate (over pace, needs the
 * color codes). Null when the bar carries no elapsed information.
 */
function elapsedFromBar(rawBar: string): number | null {
  const cells = [...rawBar.matchAll(CELL_RE)];
  if (!cells.length) return null;
  const filled = cells.filter((c) => c[2] === '█').length;
  const shade = cells.filter((c) => c[2] === '▒').length;
  if (shade) return (filled + shade) / cells.length;
  const dimFull = cells.filter((c) => c[2] === '█' && c[1].includes(DIM)).length;
  return dimFull ? dimFull / cells.length : null;
}

export interface CompactAccount {
  name: string;
  provider: string;
  plan: string;
  limitReached: boolean;
  windows: UsageWindowCell[];
  /** First line of a usage text that has no quota bars (error / note). */
  note: string;
}

function compactReset(s: string | undefined): string {
  if (!s) return '';
  const t = s.trim();
  if (/^resets now$/i.test(t)) return 'now';
  return t.replace(/\s*left$/i, '').replace(/\s+/g, '');
}

/**
 * Parse one rendered usage line (`5h: [██▒░] used 9.0% - 4h 10m left`).
 * For pace-aware providers whose bar lost its elapsed shading (uncolored
 * over-pace bar), elapsed is recovered from the window label + time left.
 */
export function parseUsageWindowLine(line: string, provider?: string): UsageWindowCell | null {
  const plain = stripAnsi(line);
  const m = plain.match(/^\s*(.+?):\s*\[[█▒░]+\]\s*used\s+([\d.]+)%[^-]*(?:-\s*(.+))?$/);
  if (!m) return null;
  const open = line.indexOf('[');
  const close = line.indexOf(']', open);
  const label = m[1].trim();
  const reset = compactReset(m[3]);
  let elapsed = elapsedFromBar(line.slice(open + 1, close));
  if (elapsed == null && provider && PACE_PROVIDERS.has(provider)) {
    const win = windowSecsFromLabel(label);
    const left = secsFromReset(reset);
    if (win && left != null && left <= win) elapsed = 1 - left / win;
  }
  return { label, usedPct: Number(m[2]), elapsed, reset };
}

/** The line's bar redrawn by renderUsageBar at `width` cells (brackets dropped). */
export function renderWindowBar(w: UsageWindowCell, width: number): string {
  return renderUsageBar(w.usedPct, w.elapsed, width).slice(1, -1);
}

/**
 * Redraw an uncolored bar line with renderUsageBar so cache-served usage
 * keeps the same pace colors as a fresh fetch. Other lines pass through.
 */
export function recolorUsageLine(line: string, provider?: string): string {
  if (line.includes('\u001b[')) return line;
  const w = parseUsageWindowLine(line, provider);
  if (!w) return line;
  const open = line.indexOf('[');
  const close = line.indexOf(']', open);
  return line.slice(0, open) + renderUsageBar(w.usedPct, w.elapsed, close - open - 1) + line.slice(close + 1);
}

export function parseCompactAccount(row: { name: string; provider: string; usage: string }): CompactAccount {
  const lines = row.usage.split('\n').filter((l) => l.trim());
  const windows: UsageWindowCell[] = [];
  let plan = '';
  let limitReached = false;
  const other: string[] = [];
  for (const line of lines) {
    const w = parseUsageWindowLine(line, row.provider);
    if (w) {
      if (!isMinorWindow(row.provider, w.label)) windows.push(w);
      continue;
    }
    const plain = stripAnsi(line).trim();
    const p = plain.match(/\b(?:plan|subscription)\s*[=:]\s*([^\s(]+)/i);
    if (p && !plan) plan = p[1];
    if (/limit reached/i.test(plain)) limitReached = true;
    if (!p) other.push(plain);
  }
  return {
    name: row.name,
    provider: row.provider,
    plan,
    limitReached,
    windows,
    note: windows.length ? '' : (other[0] || ''),
  };
}

/**
 * Render accounts as aligned single lines. Window k lines up across rows;
 * a row wider than `cols` wraps at window boundaries under the first window.
 */
export function renderCompactUsage(
  rows: Array<{ name: string; provider: string; usage: string }>,
  opts: { cols?: number; barWidth?: number } = {},
): string[] {
  const cols = opts.cols ?? 120;
  const barWidth = opts.barWidth ?? 10;
  const accts = rows.map(parseCompactAccount);
  const nameW = Math.max(0, ...accts.map((a) => a.name.length));
  const provW = Math.max(0, ...accts.map((a) => a.provider.length));
  const planW = Math.max(0, ...accts.map((a) => (a.plan + (a.limitReached ? '!' : '')).length));
  // One width for every window cell, so wrapped rows stay on the same grid.
  const all = accts.flatMap((a) => a.windows);
  const labelW = Math.max(0, ...all.map((w) => w.label.length));
  const resetW = Math.max(0, ...all.map((w) => w.reset.length));

  const out: string[] = [];
  for (const a of accts) {
    const planText = a.plan + (a.limitReached ? '!' : '');
    const plan = (a.limitReached ? chalk.red : chalk.cyan)(planText) + ' '.repeat(planW - planText.length);
    const prefix = `${chalk.bold(a.name.padEnd(nameW))}  ${chalk.gray(a.provider.padEnd(provW))}${planW ? `  ${plan}` : ''}`;
    const prefixW = nameW + 2 + provW + (planW ? 2 + planW : 0);
    if (!a.windows.length) {
      out.push(`${prefix}  ${chalk.gray(a.note || '—')}`);
      continue;
    }
    const segs = a.windows.map((w) => {
      const pct = `${Math.round(w.usedPct)}%`.padStart(4);
      const text = `${w.label.padEnd(labelW)} ${renderWindowBar(w, barWidth)} ${pct}${resetW ? ` ${chalk.gray(w.reset)}${' '.repeat(resetW - w.reset.length)}` : ''}`;
      return { text, width: labelW + 1 + barWidth + 1 + 4 + (resetW ? 1 + resetW : 0) };
    });
    let line = prefix;
    let width = prefixW;
    for (const s of segs) {
      if (width + 3 + s.width > cols && width > prefixW) {
        out.push(line.trimEnd());
        line = ' '.repeat(prefixW);
        width = prefixW;
      }
      line += `   ${s.text}`;
      width += 3 + s.width;
    }
    out.push(line.trimEnd());
  }
  return out;
}
