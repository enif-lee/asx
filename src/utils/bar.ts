import chalk from 'chalk';

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

// Usage bar: █ = used portion (bright green→yellow→red by level for vivid
// saturation). Elapsed window
// time is shaded (dim ▒, same hue as terminal fg) denser than the faint
// future ░ so pace reads directly without washing out the table:
//   - used cells past the shaded region = burning faster than the pace
//   - ▒ band after the fill = elapsed but unspent (under pace)
// Cell styles: used → colored █ (dimmed past elapsed); elapsed & unspent →
// dim ▒; future → faint ░. No elapsed info → plain used-fill bar.
export function renderUsageBar(usedPct: number, elapsedFrac?: number | null, width = 20): string {
  const used = Math.max(0, Math.min(100, Number.isFinite(usedPct) ? usedPct : 0));
  const filled = Math.round((used / 100) * width);
  const color = used <= 10 ? chalk.greenBright : used <= 30 ? chalk.yellowBright : chalk.redBright;
  const hasElapsed = elapsedFrac != null && Number.isFinite(elapsedFrac);
  const elapsedCells = hasElapsed ? Math.round(clamp01(elapsedFrac as number) * width) : 0;
  const chars: string[] = [];
  for (let i = 0; i < width; i++) {
    if (i < filled) {
      // Used: full color inside elapsed time, dimmed past it (over pace).
      chars.push(hasElapsed && i >= elapsedCells ? color.dim('█') : color('█'));
    } else if (hasElapsed && i < elapsedCells) {
      // Elapsed but unspent: dim only (keep terminal fg hue, no gray tint).
      chars.push(chalk.dim('▒'));
    } else {
      chars.push(chalk.dim('░'));
    }
  }
  return '[' + chars.join('') + ']';
}

// Coerce Date | epoch (seconds or ms) | date string to a ms epoch. Null on bad input.
// NOTE: relative durations (e.g. reset_after_seconds) must be converted to an
// absolute timestamp by the caller first — small numbers return null here.
export function toMs(v: Date | number | string | null | undefined): number | null {
  if (v == null) return null;
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    if (v >= 1e12) return v; // ms epoch
    if (v >= 1e9) return v * 1000; // seconds epoch
    return null;
  }
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

// Fraction of [start, end] elapsed at nowMs (0..1). Null when unknowable.
export function elapsedFromRange(
  nowMs: number,
  start: Date | number | string | null | undefined,
  end: Date | number | string | null | undefined,
): number | null {
  const s = toMs(start);
  const e = toMs(end);
  if (s == null || e == null || e <= s) return null;
  return clamp01((nowMs - s) / (e - s));
}

// Fraction elapsed given a window end + fixed window length. Null when unknowable.
export function elapsedFromEndAndWindow(
  nowMs: number,
  end: Date | number | string | null | undefined,
  windowSecs: number | null | undefined,
): number | null {
  const e = toMs(end);
  if (e == null || typeof windowSecs !== 'number' || !Number.isFinite(windowSecs) || windowSecs <= 0) return null;
  return clamp01(1 - (e - nowMs) / (windowSecs * 1000));
}

// Format the time left before a reset, e.g. "3d 2h 30m left" / "30m left".
// The absolute reset date is intentionally omitted so CLI rows stay compact.
// Accepts a Date, ms epoch, or ISO string. Returns '' on bad input.
export function formatReset(when: Date | number | string, nowMs = Date.now()): string {
  const d = when instanceof Date ? when : new Date(when);
  const t = d.getTime();
  if (isNaN(t)) return '';
  const diff = t - nowMs;
  if (diff <= 0) return 'resets now';
  const totalMinutes = Math.floor(diff / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = days > 0 ? [`${days}d`, `${hours}h`, `${minutes}m`]
    : hours > 0 ? [`${hours}h`, `${minutes}m`]
    : [`${minutes}m`];
  return `${parts.join(' ')} left`;
}
