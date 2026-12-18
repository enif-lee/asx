/** Dashboard usage poll while someone is at the Mac. Provider fetches stay on the gateway cache TTL. */
export const ACTIVE_USAGE_POLL_MS = 30_000;

/** Dashboard usage poll after the Mac has been idle. */
export const IDLE_USAGE_POLL_MS = 60 * 60 * 1000;

/** No keyboard or pointer input for this long counts as idle. */
export const IDLE_AFTER_MS = 10 * 60 * 1000;

export type UsagePollPhase = 'active' | 'idle';

export interface UsagePollState {
  phase: UsagePollPhase | null;
  lastPollAt: number;
  nextAt: number;
}

export type UsagePollEvent =
  | { type: 'idle'; idleForMs: number }
  | { type: 'wake' }
  | { type: 'due' };

export interface UsagePollStep {
  state: UsagePollState;
  effect: 'poll' | 'wait';
}

export function usagePollPhase(idleForMs: number, idleAfterMs = IDLE_AFTER_MS): UsagePollPhase {
  if (!Number.isFinite(idleForMs) || idleForMs < idleAfterMs) return 'active';
  return 'idle';
}

export function usagePollIntervalMs(phase: UsagePollPhase | null): number {
  return phase === 'idle' ? IDLE_USAGE_POLL_MS : ACTIVE_USAGE_POLL_MS;
}

export function initialUsagePoll(now: number): UsagePollState {
  return { phase: null, lastPollAt: now, nextAt: now + ACTIVE_USAGE_POLL_MS };
}

function polled(phase: UsagePollPhase | null, now: number): UsagePollState {
  return { phase, lastPollAt: now, nextAt: now + usagePollIntervalMs(phase) };
}

/**
 * Pure schedule for the dashboard's usage poll.
 * The menubar reports idle seconds; this decides when /api/usage runs.
 */
export function reduceUsagePoll(state: UsagePollState, event: UsagePollEvent, now: number): UsagePollStep {
  if (event.type === 'due') return { state: polled(state.phase, now), effect: 'poll' };
  if (event.type === 'wake') {
    if (now < state.nextAt) return { state, effect: 'wait' };
    return { state: polled(state.phase, now), effect: 'poll' };
  }

  const phase = usagePollPhase(event.idleForMs);
  if (state.phase === phase) {
    if (now < state.nextAt) return { state, effect: 'wait' };
    return { state: polled(phase, now), effect: 'poll' };
  }
  if (phase === 'active') {
    if (state.phase === null) return { state: { ...state, phase }, effect: 'wait' };
    return { state: polled(phase, now), effect: 'poll' };
  }
  const nextAt = state.lastPollAt + IDLE_USAGE_POLL_MS;
  if (now >= nextAt) return { state: polled('idle', now), effect: 'poll' };
  return { state: { phase: 'idle', lastPollAt: state.lastPollAt, nextAt }, effect: 'wait' };
}
