import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pidAlive } from './lease.ts';

/**
 * The ports an Orchez server on this home listens on (the daemon's API, its page servers), written
 * by that server, so an engine in another process on the same home (`orchez run` from the CLI)
 * keeps its test runs off them too.
 */

/** The daemon's port when nobody said otherwise. */
export const DEFAULT_DAEMON_PORT = 4317;

const file = (home: string) => join(home, 'ports.json');
const valid = (p: unknown): p is number => Number.isInteger(p) && (p as number) > 0 && (p as number) < 65536;

/** Say which ports this process serves on (replacing what it said before). */
export function writeServedPorts(home: string, ports: number[]) {
  const tmp = `${file(home)}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, ports: [...new Set(ports.filter(valid))] }));
    renameSync(tmp, file(home));
  } catch {
    rmSync(tmp, { force: true });
  }
}

/** Take the announcement back, if it is this process's. */
export function clearServedPorts(home: string) {
  try {
    if (JSON.parse(readFileSync(file(home), 'utf8')).pid === process.pid) rmSync(file(home), { force: true });
  } catch {
    // none, or not ours
  }
}

/** The ports an Orchez server on this home announced, while that server is alive. */
export function servedPorts(home: string): number[] {
  try {
    const { pid, ports } = JSON.parse(readFileSync(file(home), 'utf8')) as { pid?: unknown; ports?: unknown };
    if (typeof pid !== 'number' || !pidAlive(pid) || !Array.isArray(ports)) return [];
    return ports.filter(valid);
  } catch {
    return [];
  }
}

/** The daemon's port as configured here: `ORCHEZ_PORT`, else 4317. */
export function configuredDaemonPort(env: NodeJS.ProcessEnv = process.env): number {
  const p = Number(env.ORCHEZ_PORT ?? DEFAULT_DAEMON_PORT);
  return valid(p) ? p : DEFAULT_DAEMON_PORT;
}
