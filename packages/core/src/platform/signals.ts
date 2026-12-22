interface Proc {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  send?: unknown;
  connected?: boolean;
}

/**
 * Call `stop` when this process is asked to stop: SIGINT and SIGTERM, SIGBREAK (Ctrl-Break)
 * on Windows, a `shutdown` message over IPC, and the IPC channel closing (the parent that
 * started us is gone). Windows never delivers SIGTERM, so a desktop host stops the daemon
 * with that message, never with a signal. Returns a function that removes the listeners.
 */
export function onShutdown(stop: () => void, opts: { platform?: NodeJS.Platform; proc?: Proc } = {}): () => void {
  const platform = opts.platform ?? process.platform;
  const proc: Proc = opts.proc ?? process;
  const signals = ['SIGINT', 'SIGTERM', ...(platform === 'win32' ? ['SIGBREAK'] : [])];
  // A second Ctrl-C means "stop now", so signals always go through. A host that sent
  // `shutdown` and then exits closes the channel too; that is not a second request.
  let asked = false;
  let removed = false;
  const onSignal = () => {
    asked = true;
    stop();
  };
  const onMessage = (m: unknown) => {
    if (m === 'shutdown' || (!!m && typeof m === 'object' && (m as { type?: unknown }).type === 'shutdown')) onSignal();
  };
  const onDisconnect = () => {
    if (!asked) onSignal();
  };
  for (const s of signals) proc.on(s, onSignal);
  const ipc = typeof proc.send === 'function';
  if (ipc) {
    proc.on('message', onMessage);
    proc.on('disconnect', onDisconnect);
    // The parent may have gone while we were starting, before anyone listened.
    if (proc.connected === false) queueMicrotask(() => removed || onDisconnect());
  }
  return () => {
    removed = true;
    for (const s of signals) proc.off(s, onSignal);
    if (ipc) {
      proc.off('message', onMessage);
      proc.off('disconnect', onDisconnect);
    }
  };
}
