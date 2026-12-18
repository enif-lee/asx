import { useCallback, useEffect, useRef, useState } from 'react';
import { initialUsagePoll, reduceUsagePoll, type UsagePollPhase, type UsagePollStep } from './usage-poll';

export interface UsagePollView {
  phase: UsagePollPhase | null;
  nextAt: number;
  pollNow: (force: boolean) => void;
}

/** Runs the usage poll schedule and applies idle seconds published by the menubar. */
export function useUsagePoll(onPoll: (force: boolean) => void): UsagePollView {
  const onPollRef = useRef(onPoll);
  onPollRef.current = onPoll;
  const pollNowRef = useRef<(force: boolean) => void>(() => {});
  const [view, setView] = useState(() => initialUsagePoll(Date.now()));

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let state = initialUsagePoll(Date.now());

    function arm(nextAt: number) {
      if (timer != null) clearTimeout(timer);
      const delay = Math.max(0, nextAt - Date.now());
      timer = setTimeout(() => {
        if (Date.now() + 250 < state.nextAt) {
          arm(state.nextAt);
          return;
        }
        commit(reduceUsagePoll(state, { type: 'due' }, Date.now()));
      }, delay);
    }

    function commit(step: UsagePollStep, force = false) {
      const changed = state.nextAt !== step.state.nextAt || state.phase !== step.state.phase || state.lastPollAt !== step.state.lastPollAt;
      state = step.state;
      if (changed) {
        setView(state);
        arm(state.nextAt);
      }
      if (step.effect === 'poll') onPollRef.current(force);
    }

    pollNowRef.current = (force: boolean) => {
      commit(reduceUsagePoll(state, { type: 'due' }, Date.now()), force);
    };
    window.__asxSetIdleSeconds = (seconds: number) => {
      if (!Number.isFinite(seconds) || seconds < 0) return;
      window.__asxIdleSeconds = seconds;
      commit(reduceUsagePoll(state, { type: 'idle', idleForMs: seconds * 1000 }, Date.now()));
    };
    window.__asxOnSystemWake = () => {
      commit(reduceUsagePoll(state, { type: 'wake' }, Date.now()));
    };

    setView(state);
    arm(state.nextAt);
    onPollRef.current(false);
    const seeded = window.__asxIdleSeconds;
    if (typeof seeded === 'number') window.__asxSetIdleSeconds(seeded);

    return () => {
      if (timer != null) clearTimeout(timer);
      delete window.__asxSetIdleSeconds;
      delete window.__asxOnSystemWake;
    };
  }, []);

  const pollNow = useCallback((force: boolean) => pollNowRef.current(force), []);
  return { phase: view.phase, nextAt: view.nextAt, pollNow };
}
