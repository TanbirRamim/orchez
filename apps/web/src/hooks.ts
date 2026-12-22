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
      const next = await api.run(runId);
      // Requests overlap (every burst of events asks again, and so does a save): an older
      // answer that arrives last must not put back the state from before a change.
      setSnap((prev) => (prev && prev.run.id === next.run.id && prev.lastSeq > next.lastSeq ? prev : next));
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

export type ToastTone = 'neutral' | 'success' | 'error';
export type Toast = (msg: string, tone?: ToastTone) => void;
export interface ToastItem {
  id: number;
  msg: string;
  tone: ToastTone;
}

/** A short stack of toasts (newest last, three at most), each gone after a few seconds. */
export function useToast() {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const show = useCallback(
    (msg: string, tone: ToastTone = 'neutral') => {
      const id = next.current++;
      setItems((list) => [...list.filter((t) => t.msg !== msg), { id, msg, tone }].slice(-3));
      window.setTimeout(() => dismiss(id), tone === 'error' ? 6000 : 4000);
    },
    [dismiss],
  );
  return { items, show, dismiss };
}
