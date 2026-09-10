/**
 * OpenUsage-style quota pacing (docs/dashboard.md "Rows"):
 * - With a reset window old enough to project: color by burn vs even pace.
 *   on-course = finish with >= 10% spare; last-10 = land in the last 10% with
 *   a little cushion (>= 1%); early-depletion = run out before reset or finish
 *   at the limit with no spare.
 * - Empty / rounds-to-0 remaining is always early-depletion ("Limit reached").
 * - No reset, or a window too young to project: color by level (80% used /
 *   10% left).
 */

export type PaceVerdict = 'on-course' | 'last-10' | 'early-depletion';

export interface PaceInput {
  used: number;
  limit: number;
  resetsAt?: number | string | Date;
  now?: number | string | Date;
  windowStart?: number | string | Date;
}

export interface PaceProjection {
  verdict: PaceVerdict;
  utilization: number;
  remainingPct: number;
  hasReset: boolean;
  tooYoung: boolean;
  empty: boolean;
  evenPacePct?: number;
  remainingAtResetPct?: number;
  runOutAt?: number;
  resetsAt?: number;
  resetsInMs?: number;
  note: string;
}

const MIN_ELAPSED_MS = 5 * 60 * 1000;
const SPARE_ON_COURSE = 10;
const SPARE_YELLOW_MIN = 1;

function toMs(value: number | string | Date | undefined): number | undefined {
  if (value == null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const t = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(t) ? t : undefined;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return 'now';
  const days = Math.floor(mins / (60 * 24));
  const hours = Math.floor((mins % (60 * 24)) / 60);
  const m = mins % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return m > 0 ? `${hours}h ${m}m` : `${hours}h`;
  return `${m}m`;
}

export function formatResetRemaining(resetsAt: number | string | Date | undefined, now?: number | string | Date): string {
  const end = toMs(resetsAt);
  if (end == null) return '';
  const n = toMs(now) ?? Date.now();
  const diff = end - n;
  if (diff <= 0) return 'Resets now';
  return `Resets in ${formatDuration(diff)}`;
}

function levelVerdict(used: number, limit: number, remainingPct: number, empty: boolean): PaceVerdict {
  if (empty || remainingPct <= 10) return 'early-depletion';
  if (limit > 0 && used / limit >= 0.8) return 'last-10';
  return 'on-course';
}

function noteFor(p: {
  verdict: PaceVerdict;
  empty: boolean;
  remainingAtResetPct?: number;
  runOutAt?: number;
  resetsAt?: number;
  now: number;
}): string {
  if (p.empty) return 'Limit reached';
  if (p.verdict === 'on-course' && p.remainingAtResetPct != null) {
    return `~${Math.round(p.remainingAtResetPct)}% left at reset`;
  }
  if (p.verdict === 'last-10' && p.remainingAtResetPct != null) {
    const spare = Math.max(SPARE_YELLOW_MIN, Math.round(p.remainingAtResetPct));
    return `~${spare}% spare`;
  }
  if (p.verdict === 'early-depletion') {
    if (p.runOutAt != null && p.resetsAt != null && p.runOutAt < p.resetsAt) {
      return `Limit in ${formatDuration(p.runOutAt - p.now)}`;
    }
    if (p.resetsAt != null) return 'Limit at reset';
    return '10% or less left';
  }
  return '';
}

export function projectPace(input: PaceInput): PaceProjection {
  const now = toMs(input.now) ?? Date.now();
  const limit = Number(input.limit);
  const used = Number(input.used);
  const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 0;
  const safeUsed = Number.isFinite(used) ? Math.max(0, used) : 0;
  const utilization = safeLimit > 0 ? Math.min(1, safeUsed / safeLimit) : 0;
  const remainingPct = safeLimit > 0 ? Math.max(0, ((safeLimit - safeUsed) / safeLimit) * 100) : 0;
  const empty = safeLimit > 0 && (safeUsed >= safeLimit || remainingPct < 0.5);

  const resetsAt = toMs(input.resetsAt);
  const windowStart = toMs(input.windowStart);
  const hasReset = resetsAt != null && resetsAt > now;

  const base: PaceProjection = {
    verdict: 'on-course',
    utilization,
    remainingPct,
    hasReset,
    tooYoung: true,
    empty,
    resetsAt,
    resetsInMs: hasReset ? resetsAt! - now : undefined,
    note: '',
  };

  if (safeLimit <= 0) {
    return { ...base, verdict: 'on-course', note: '' };
  }

  if (empty) {
    return { ...base, verdict: 'early-depletion', tooYoung: false, note: 'Limit reached' };
  }

  const canProject = hasReset && windowStart != null && windowStart < now && resetsAt! > windowStart;
  if (!canProject) {
    const verdict = levelVerdict(safeUsed, safeLimit, remainingPct, empty);
    return { ...base, verdict, tooYoung: true, note: noteFor({ verdict, empty, now }) };
  }

  const elapsed = now - windowStart!;
  const duration = resetsAt! - windowStart!;
  const evenPacePct = duration > 0 ? Math.min(100, Math.max(0, (elapsed / duration) * 100)) : 0;

  if (elapsed < MIN_ELAPSED_MS || safeUsed <= 0) {
    const verdict = levelVerdict(safeUsed, safeLimit, remainingPct, empty);
    return {
      ...base,
      verdict,
      tooYoung: true,
      evenPacePct,
      note: noteFor({ verdict, empty, now }),
    };
  }

  const projectedUsedAtReset = safeUsed * (duration / elapsed);
  const remainingAtResetPct = ((safeLimit - projectedUsedAtReset) / safeLimit) * 100;
  const burnPerMs = safeUsed / elapsed;
  const remainingQty = Math.max(0, safeLimit - safeUsed);
  const runOutAt = burnPerMs > 0 ? now + remainingQty / burnPerMs : undefined;

  let verdict: PaceVerdict;
  if (remainingAtResetPct >= SPARE_ON_COURSE) verdict = 'on-course';
  else if (remainingAtResetPct >= SPARE_YELLOW_MIN) verdict = 'last-10';
  else verdict = 'early-depletion';

  return {
    ...base,
    verdict,
    tooYoung: false,
    evenPacePct,
    remainingAtResetPct,
    runOutAt,
    note: noteFor({ verdict, empty, remainingAtResetPct, runOutAt, resetsAt, now }),
  };
}
