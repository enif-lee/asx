// Shared by the CLI, daemon (including the native menu bar), and dashboard.
export type UsageLevel = 'unknown' | 'ok' | 'warn' | 'danger';
export const amountLabel = /^(credits|Extra) (\$.+)$/i;
export const primaryLabel = /^(5h|daily|weekly|7d|total|(gemini|argon)( \((5h|7d)\))?)$/i;

export interface UsageWindow {
  windowLabel: string;
  usedPct: number;
  windowStart: string | null;
  resetsAt: string | null;
}

export function usageLevel(usedPct: number, estimatePct?: number | null): UsageLevel {
  if (!Number.isFinite(usedPct)) return 'unknown';
  if (usedPct >= 100) return 'danger';
  if (estimatePct == null || !Number.isFinite(estimatePct)) return 'unknown';
  return usedPct > estimatePct + 10 ? 'danger' : usedPct > estimatePct ? 'warn' : 'ok';
}

export function paceFor(w: UsageWindow, now = Date.now()) {
  const start = Date.parse(w.windowStart ?? '');
  const end = Date.parse(w.resetsAt ?? '');
  const estimatePct = end > start ? Math.min(100, Math.max(0, (now - start) * 100 / (end - start))) : null;
  const deviation = estimatePct == null ? null : w.usedPct - estimatePct;
  return { windowLabel: w.windowLabel, usedPct: w.usedPct, estimatePct, deviation, level: usageLevel(w.usedPct, estimatePct) };
}

const priority = { unknown: 0, ok: 1, warn: 2, danger: 3 };

export function representativeWindow(windows: UsageWindow[], now = Date.now()) {
  let best: ReturnType<typeof paceFor> | null = null;
  for (const w of windows) {
    if (amountLabel.test(w.windowLabel)) continue;
    const p = paceFor(w, now);
    if (!best || priority[p.level] > priority[best.level] ||
      (p.level === best.level && p.usedPct > best.usedPct)) best = p;
  }
  return best;
}

export function formatDeviation(value: number): string {
  if (Math.abs(value) < 0.05) return '0.0pp';
  return (value > 0 ? '+' : '') + value.toFixed(1) + 'pp';
}

export interface ResetCoupon {
  label: string;
  remaining: number;
  expiresAt: string | null;
}

export type ResetUrgency = 'normal' | 'soon' | 'urgent';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export function resetCouponUrgency(coupon: ResetCoupon, nowMs = Date.now()): ResetUrgency {
  if (coupon.remaining <= 0 || !coupon.expiresAt || /\(paused\)/i.test(coupon.label)) return 'normal';
  const expMs = Date.parse(coupon.expiresAt);
  if (!Number.isFinite(expMs)) return 'normal';
  const diff = expMs - nowMs;
  if (diff <= 0) return 'normal';
  if (diff <= DAY_MS) return 'urgent';
  if (diff <= 3 * DAY_MS) return 'soon';
  return 'normal';
}

export function formatResetExpiry(expiresAt: string | null | undefined, nowMs = Date.now()): string {
  if (!expiresAt) return 'no expiry';
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return '';
  const diff = ms - nowMs;
  if (diff <= 0) return 'expired';
  const mins = Math.floor(diff / 60_000);
  const days = Math.floor(mins / 1440);
  const hrs = Math.floor((mins % 1440) / 60);
  const rem = days > 0 ? `${days}d ${hrs}h` : hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins % 60}m`;
  return `exp ${rem}`;
}
