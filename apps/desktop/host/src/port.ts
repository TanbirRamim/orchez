// Which port the desktop app's daemon uses. An Orchez already running on the default port
// (`orchez serve` in a terminal) is reused, so the app and the terminal see the same runs.
// If the port is taken by another program, a short list of stable fallbacks is tried before
// a random port: the web UI keeps its settings per origin, so a stable port keeps them.
import { createServer } from 'node:net';

export const DEFAULT_PORT = 4317;
export const FALLBACK_PORTS = [4318, 4319, 4320, 4321, 4322, 4323, 4324, 4325, 4326, 4327];

export type PortState = { state: 'orchez'; version: string } | { state: 'busy' } | { state: 'free' };

/** True if nothing listens on the port (we could bind it right now). */
export function isFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise<boolean>((res) => {
    const s = createServer();
    s.once('error', () => res(false));
    s.listen(port, host, () => s.close(() => res(true)));
  });
}

/** An Orchez daemon answers /api/health with { ok: true, version }; anything else is "busy". */
export async function probePort(port: number, host = '127.0.0.1', timeoutMs = 800): Promise<PortState> {
  if (await isFree(port, host)) return { state: 'free' };
  // Our own timer, and a referenced one: AbortSignal.timeout's is unref'd, so a fetch left with
  // no open socket (a program that resets the connection, seen on Windows with Node 22) let the
  // host's event loop run dry, and it exited with code 13 before choosing a port.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`http://${host}:${port}/api/health`, { signal: ac.signal });
    const j = (await r.json()) as { ok?: unknown; version?: unknown };
    if (j && j.ok === true && typeof j.version === 'string') return { state: 'orchez', version: j.version };
  } catch {
    // not an Orchez daemon, or one too busy to answer: either way, not ours to use
  } finally {
    clearTimeout(timer);
  }
  return { state: 'busy' };
}

export type PortChoice =
  | { reuse: true; port: number; version: string }
  | { reuse: false; candidates: number[]; note?: string };

export interface ChoosePortOptions {
  preferred?: number;
  fallbacks?: number[];
  probe?: (port: number) => Promise<PortState>;
  free?: (port: number) => Promise<boolean>;
}

/**
 * Reuse an Orchez on the preferred port. Otherwise return the ports to try, in order:
 * the preferred one if it is free, then the free fallbacks. The caller binds them one by
 * one (something may take a port between this check and the bind) and ends with port 0.
 */
export async function choosePort(opts: ChoosePortOptions = {}): Promise<PortChoice> {
  const preferred = opts.preferred ?? DEFAULT_PORT;
  const probe = opts.probe ?? ((p: number) => probePort(p));
  const free = opts.free ?? ((p: number) => isFree(p));
  const first = await probe(preferred);
  if (first.state === 'orchez') return { reuse: true, port: preferred, version: first.version };
  const candidates: number[] = first.state === 'free' ? [preferred] : [];
  // A fallback only has to be free: an Orchez there was started on purpose on another port.
  for (const p of opts.fallbacks ?? FALLBACK_PORTS) {
    if (candidates.length >= 3) break;
    if (p !== preferred && (await free(p))) candidates.push(p);
  }
  return {
    reuse: false,
    candidates,
    ...(first.state === 'busy' ? { note: `Port ${preferred} is used by another program.` } : {}),
  };
}
