// The daemon host: the process the desktop app starts as its sidecar. It fixes PATH (a
// Finder- or Explorer-started app doesn't get the shell's), picks a port, starts the
// daemon, and prints one JSON line saying how that went. It stops cleanly when its stdin
// closes, which also happens when the app crashes, so it never outlives the app. Signals
// are not the stop path: Windows has none worth the name.
//
//   orchez-host [serve] [--port N] [--web DIR] [--app-version V]   start (or find) the daemon
//   orchez-host check [--fresh-path]                                the first-run check, as JSON
import { join } from 'node:path';
import { defaultRegistry, findExecutable, onShutdown, orchezHome } from '@orchez/core';
import { startDaemon, type DaemonHandle } from '@orchez/daemon';
import { cachedGuiPath, type CachedPath } from './path-cache.ts';
import { choosePort, DEFAULT_PORT, FALLBACK_PORTS } from './port.ts';
import { runChecks } from './checks.ts';

export type HostMessage =
  | { type: 'ready'; port: number; pid: number; version: string; ms: number; path: { source: string; ms: number }; resumed: number; note?: string }
  | { type: 'reuse'; port: number; version: string; ms: number }
  | { type: 'error'; code: string; message: string }
  | { type: 'checks'; report: Awaited<ReturnType<typeof runChecks>>; path: { source: string; ms: number } };

export interface HostIo {
  argv: string[];
  env: NodeJS.ProcessEnv;
  write: (msg: HostMessage) => void;
  log: (line: string) => void;
  stdin: NodeJS.ReadableStream;
  exit: (code: number) => void;
}

/** How long a clean shutdown may take before the host gives up and exits anyway. */
export const SHUTDOWN_DEADLINE_MS = 15_000;

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const PROVIDER_CLIS = ['claude', 'codex', 'agy'];

/** PATH for this process and everything it starts. */
export function fixPath(env: NodeJS.ProcessEnv, fresh: boolean): CachedPath {
  const r = cachedGuiPath({
    file: join(orchezHome(), 'desktop.json'),
    env,
    fresh,
    usable: (path) => PROVIDER_CLIS.some((c) => findExecutable(c, { env: { ...env, PATH: path } })),
  });
  if (r.path) env.PATH = r.path;
  return r;
}

export async function runHost(io: HostIo): Promise<void> {
  const started = Date.now();
  const { argv, env } = io;
  const mode = argv[0] === 'check' ? 'check' : 'serve';
  const pathFix = argv.includes('--no-path-fix') ? { path: env.PATH ?? '', source: 'unchanged', ms: 0 } : fixPath(env, argv.includes('--fresh-path'));

  if (mode === 'check') {
    const registry = defaultRegistry();
    const report = await runChecks({ providers: () => registry.describe(), env });
    io.write({ type: 'checks', report, path: { source: pathFix.source, ms: pathFix.ms } });
    io.exit(0);
    return;
  }

  const preferred = Number(arg(argv, '--port') ?? env.ORCHEZ_PORT ?? DEFAULT_PORT);
  const fallbacks = arg(argv, '--fallback-ports')?.split(',').filter(Boolean).map(Number) ?? FALLBACK_PORTS;
  const choice = await choosePort({ preferred, fallbacks });
  if (choice.reuse) {
    // Someone ran `orchez serve`: use that daemon. Nothing of ours to keep running.
    io.write({ type: 'reuse', port: choice.port, version: choice.version, ms: Date.now() - started });
    io.exit(0);
    return;
  }

  const web = arg(argv, '--web');
  const version = arg(argv, '--app-version');
  let daemon: DaemonHandle | null = null;
  let lastError: NodeJS.ErrnoException | null = null;
  // Something may take a port between the check and the bind: try the next one. Port 0 last.
  for (const port of [...choice.candidates, 0]) {
    try {
      daemon = await startDaemon({ quiet: true, port, ...(web !== undefined ? { webDist: web } : {}), ...(version ? { version } : {}) });
      break;
    } catch (err) {
      lastError = err as NodeJS.ErrnoException;
      if (lastError.code !== 'EADDRINUSE') break;
    }
  }
  if (!daemon) {
    io.write({ type: 'error', code: lastError?.code ?? 'EUNKNOWN', message: lastError?.message ?? 'The daemon did not start.' });
    io.exit(1);
    return;
  }

  let stopping = false;
  const stop = async (why: string) => {
    if (stopping) return;
    stopping = true;
    io.log(`orchez host: stopping (${why})`);
    const deadline = setTimeout(() => {
      io.log('orchez host: shutdown took too long, exiting');
      io.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref?.();
    try {
      await daemon!.close();
      io.exit(0);
    } catch (err) {
      io.log(`orchez host: shutdown failed: ${(err as Error).message}`);
      io.exit(1);
    }
  };
  // The app holds the other end of stdin. It closes when the app quits or crashes.
  io.stdin.on('end', () => void stop('the app closed'));
  io.stdin.on('close', () => void stop('the app closed'));
  io.stdin.resume();
  onShutdown(() => void stop('asked to stop'));

  io.write({
    type: 'ready',
    port: daemon.port,
    pid: process.pid,
    version: version ?? '',
    ms: Date.now() - started,
    path: { source: pathFix.source, ms: pathFix.ms },
    resumed: daemon.resumed.length,
    ...('note' in choice && choice.note ? { note: choice.note } : {}),
  });
}

/** Wire runHost to this process. */
export function main(argv = process.argv.slice(2)): Promise<void> {
  // When the app crashes, the OS closes our stdout and stderr along with stdin. Writing to
  // them then fails with EPIPE, and an unhandled stream 'error' would kill this process in
  // the middle of the shutdown that stdin closing just started, leaving agents running.
  // Nobody is left to read those lines anyway: drop them and finish stopping.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  return runHost({
    argv,
    env: process.env,
    write: (m) => process.stdout.write(`${JSON.stringify(m)}\n`),
    log: (l) => process.stderr.write(`${l}\n`),
    stdin: process.stdin,
    exit: (code) => process.exit(code),
  }).catch((err: Error) => {
    process.stdout.write(`${JSON.stringify({ type: 'error', code: 'EHOST', message: err.message })}\n`);
    process.exit(1);
  });
}
