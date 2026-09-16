import { usageLevel, type UsageLevel } from '../utils/bar.js';

export { usageLevel, type UsageLevel };

export interface WindowBarInput {
  usedPct: number;
  elapsedPct: number | null;
}

export interface WindowBarLayout {
  usedPct: number;
  elapsedPct: number | null;
  level: UsageLevel;
  /** Width of the solid used fill (clipped to elapsed when pace is known). */
  fillPct: number;
  elapsedWidthPct: number;
  over: { leftPct: number; widthPct: number } | null;
  usedLabel: string;
}

/** CLI-parity bar: used fill, elapsed shade, dim estimate + bright excess when over pace. */
export function windowBarLayout(w: WindowBarInput): WindowBarLayout {
  const used = Math.min(100, Math.max(0, Number.isFinite(w.usedPct) ? w.usedPct : 0));
  const hasElapsed = w.elapsedPct != null && Number.isFinite(w.elapsedPct);
  const level = usageLevel(used, hasElapsed ? w.elapsedPct : null);
  const e = hasElapsed ? Math.min(100, Math.max(0, w.elapsedPct as number)) : 0;
  const over = hasElapsed && used > e ? { leftPct: e, widthPct: used - e } : null;
  return {
    usedPct: used,
    elapsedPct: hasElapsed ? e : null,
    level,
    fillPct: hasElapsed ? Math.min(used, e) : used,
    elapsedWidthPct: hasElapsed ? e : 0,
    over,
    usedLabel: `used ${used.toFixed(1)}%`,
  };
}
