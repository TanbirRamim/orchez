import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunEvent, RunSnapshot } from '@orchez/core/types';
import { api, followEvents } from './api.ts';

/**
 * Everything the run screen needs: a snapshot (agents, tasks, messages) kept fresh by the
 * live event stream. Events arrive in order; the snapshot is re-fetched (debounced) after
 * each burst, so the board can never drift from the daemon's truth.
 */
export function useRun(runId: string | null) {
  const [snap, setSnap] = useState<RunSnapshot | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [live, setLive] = useState<boolean | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async () => {
    if (!runId) return;
    try {
      setSnap(await api.run(runId));
      setError(null);
    } catch (e) {
      setError(e as Error);
    }
  }, [runId]);

  useEffect(() => {
    setSnap(null);
    setEvents([]);
    if (!runId) return;
    refresh();
    const stop = followEvents(
      runId,
      0,
      (e) => {
        setEvents((prev) => (prev.length && prev[prev.length - 1].seq >= e.seq ? prev : [...prev, e]));
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(refresh, 120);
      },
      setLive,
    );
    return () => {
      stop();
      window.clearTimeout(timer.current);
    };
  }, [runId, refresh]);

  return { snap, events, live, error, refresh };
}

export function useToast() {
  const [msg, setMsg] = useState<string | null>(null);
  const t = useRef<number | undefined>(undefined);
  const show = useCallback((m: string) => {
    setMsg(m);
    window.clearTimeout(t.current);
    t.current = window.setTimeout(() => setMsg(null), 3500);
  }, []);
  return { msg, show };
}
