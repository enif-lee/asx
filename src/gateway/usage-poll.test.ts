import { describe, expect, it } from 'vitest';
import {
  ACTIVE_USAGE_POLL_MS,
  IDLE_AFTER_MS,
  IDLE_USAGE_POLL_MS,
  initialUsagePoll,
  reduceUsagePoll,
  type UsagePollState,
} from '../../dashboard/src/lib/usage-poll.ts';

const start = 1_000_000;

function idle(state: UsagePollState, idleForMs: number, now: number) {
  return reduceUsagePoll(state, { type: 'idle', idleForMs }, now);
}

describe('usage poll schedule', () => {
  it('polls every 30s while the Mac is in use', () => {
    let state = initialUsagePoll(start);
    const due = reduceUsagePoll(state, { type: 'due' }, start + ACTIVE_USAGE_POLL_MS);
    expect(due.effect).toBe('poll');
    state = due.state;
    expect(state.phase).toBeNull();
    expect(state.nextAt).toBe(start + ACTIVE_USAGE_POLL_MS * 2);

    const reading = idle(state, IDLE_AFTER_MS - 1, start + ACTIVE_USAGE_POLL_MS + 1_000);
    expect(reading.effect).toBe('wait');
    expect(reading.state.phase).toBe('active');
    expect(reading.state.nextAt).toBe(state.nextAt);
  });

  it('stretches the next poll to an hour when the Mac becomes idle', () => {
    const state = { ...initialUsagePoll(start), phase: 'active' as const };
    const step = idle(state, IDLE_AFTER_MS, start + 20_000);
    expect(step.effect).toBe('wait');
    expect(step.state.phase).toBe('idle');
    expect(step.state.lastPollAt).toBe(start);
    expect(step.state.nextAt).toBe(start + IDLE_USAGE_POLL_MS);
  });

  it('keeps the hour schedule across later idle readings', () => {
    const idleState: UsagePollState = {
      phase: 'idle',
      lastPollAt: start,
      nextAt: start + IDLE_USAGE_POLL_MS,
    };
    const step = idle(idleState, IDLE_AFTER_MS + 60_000, start + 5 * 60_000);
    expect(step.effect).toBe('wait');
    expect(step.state).toEqual(idleState);
  });

  it('polls once when the idle hour elapses, then waits another hour', () => {
    const idleState: UsagePollState = {
      phase: 'idle',
      lastPollAt: start,
      nextAt: start + IDLE_USAGE_POLL_MS,
    };
    const step = idle(idleState, IDLE_AFTER_MS + IDLE_USAGE_POLL_MS, start + IDLE_USAGE_POLL_MS);
    expect(step.effect).toBe('poll');
    expect(step.state.nextAt).toBe(start + IDLE_USAGE_POLL_MS + IDLE_USAGE_POLL_MS);
  });

  it('polls immediately when input returns and resumes the 30s cadence', () => {
    const idleState: UsagePollState = {
      phase: 'idle',
      lastPollAt: start,
      nextAt: start + IDLE_USAGE_POLL_MS,
    };
    const back = idle(idleState, 0, start + 15 * 60_000);
    expect(back.effect).toBe('poll');
    expect(back.state.phase).toBe('active');
    expect(back.state.lastPollAt).toBe(start + 15 * 60_000);
    expect(back.state.nextAt).toBe(start + 15 * 60_000 + ACTIVE_USAGE_POLL_MS);
  });

  it('does not poll on wake until the scheduled poll is due', () => {
    const state: UsagePollState = {
      phase: 'idle',
      lastPollAt: start,
      nextAt: start + IDLE_USAGE_POLL_MS,
    };
    const early = reduceUsagePoll(state, { type: 'wake' }, start + 5 * 60_000);
    expect(early.effect).toBe('wait');
    expect(early.state).toEqual(state);

    const due = reduceUsagePoll(state, { type: 'wake' }, start + IDLE_USAGE_POLL_MS);
    expect(due.effect).toBe('poll');
    expect(due.state.phase).toBe('idle');
    expect(due.state.nextAt).toBe(start + IDLE_USAGE_POLL_MS * 2);
  });

  it('launches straight into the hour schedule when the Mac is already idle', () => {
    const state = initialUsagePoll(start);
    const step = idle(state, IDLE_AFTER_MS + 1, start + 500);
    expect(step.effect).toBe('wait');
    expect(step.state.phase).toBe('idle');
    expect(step.state.nextAt).toBe(start + IDLE_USAGE_POLL_MS);
  });
});
