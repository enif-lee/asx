import { usageLevel, type UsageLevel } from '../usage-pace.js';
import chalk, { type ChalkInstance } from 'chalk';

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export const LEVEL_COLOR: Record<UsageLevel, ChalkInstance> = {
  unknown: chalk.gray,
  ok: chalk.greenBright,
  warn: chalk.yellowBright,
  danger: chalk.redBright,
};

/**
 * Pace-relative usage bar:
 * - under pace: bright █ (used), dim ▒ (elapsed-but-unspent), dim ░ (future)
 * - over pace:  dim █ (estimate), bright █ (excess over pace), dim ░ (future)
 */
export function renderUsageBar(usedPct: number, estimatePct?: number | null, width = 20): string {
  const used = Math.max(0, Math.min(100, Number.isFinite(usedPct) ? usedPct : 0));
  const filled = Math.round((used / 100) * width);
  const hasElapsed = estimatePct != null && Number.isFinite(estimatePct);
  const color = LEVEL_COLOR[usageLevel(used, estimatePct)];
  const elapsedCells = hasElapsed ? Math.round(clamp01((estimatePct as number) / 100) * width) : 0;
  const overPace = hasElapsed && filled > elapsedCells;
  const chars: string[] = [];
  for (let i = 0; i < width; i++) {
    if (i < filled) {
      if (overPace) {
        chars.push(i < elapsedCells ? color.dim('█') : color('█'));
      } else {
        chars.push(color('█'));
      }
    } else if (hasElapsed && i < elapsedCells) {
      chars.push(chalk.dim('▒'));
    } else {
      chars.push(chalk.dim('░'));
    }
  }
  return '[' + chars.join('') + ']';
}

export function toMs(v: Date | number | string | null | undefined): number | null {
  if (v == null) return null;
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    if (v >= 1e12) return v;
    if (v >= 1e9) return v * 1000;
    return null;
  }
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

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

export function formatReset(when: Date | number | string | null | undefined, nowMs = Date.now()): string {
  if (when == null) return '';
  const d = when instanceof Date ? when : new Date(when);
  const t = d.getTime();
  if (Number.isNaN(t)) return '';
  const diff = t - nowMs;
  if (diff <= 0) return 'resets now';
  const totalMinutes = Math.floor(diff / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts =
    days > 0
      ? [`${days}d`, `${hours}h`]
      : hours > 0
        ? [`${hours}h`, `${minutes}m`]
        : [`${minutes}m`];
  return `${parts.join(' ')} left`;
}
