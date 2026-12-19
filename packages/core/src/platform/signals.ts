interface Proc {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  send?: unknown;
}

/**
 * Call `stop` when this process is asked to stop: SIGINT and SIGTERM, SIGBREAK (Ctrl-Break)
 * on Windows, and a `shutdown` message over IPC. Windows never delivers SIGTERM, so a
 * desktop host stops the daemon with that message (or by closing its stdin), never with a
 * signal. Returns a function that removes the listeners.
 */
export function onShutdown(stop: () => void, opts: { platform?: NodeJS.Platform; proc?: Proc } = {}): () => void {
  const platform = opts.platform ?? process.platform;
  const proc: Proc = opts.proc ?? process;
  const signals = ['SIGINT', 'SIGTERM', ...(platform === 'win32' ? ['SIGBREAK'] : [])];
  const onSignal = () => stop();
  const onMessage = (m: unknown) => {
    if (m === 'shutdown' || (!!m && typeof m === 'object' && (m as { type?: unknown }).type === 'shutdown')) stop();
  };
  for (const s of signals) proc.on(s, onSignal);
  const ipc = typeof proc.send === 'function';
  if (ipc) proc.on('message', onMessage);
  return () => {
    for (const s of signals) proc.off(s, onSignal);
    if (ipc) proc.off('message', onMessage);
  };
}
