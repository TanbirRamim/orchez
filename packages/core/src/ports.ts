import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pidAlive } from './lease.ts';

/**
 * The ports an Orchez server on this home listens on (the daemon's API, its page servers), written
 * by that server, so an engine in another process on the same home (`orchez run` from the CLI)
 * keeps its test runs off them too.
 */

/** The daemon's port when nobody said otherwise. */
export const DEFAULT_DAEMON_PORT = 4317;

// One file per server process, so two daemons on one home (the desktop app takes the next port when
// 4317 is busy) never hide or take back each other's ports.
const dir = (home: string) => join(home, 'ports');
const file = (home: string, pid = process.pid) => join(dir(home), `${pid}.json`);
const valid = (p: unknown): p is number => Number.isInteger(p) && (p as number) > 0 && (p as number) < 65536;

/** Say which ports this process serves on (replacing what it said before). */
export function writeServedPorts(home: string, ports: number[]) {
  const tmp = `${file(home)}.tmp`;
  try {
    mkdirSync(dir(home), { recursive: true });
    removeDeadAnnouncements(home);
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, ports: [...new Set(ports.filter(valid))] }));
    renameSync(tmp, file(home));
  } catch {
    rmSync(tmp, { force: true });
  }
}

// A crashed daemon never took its file back; one whose pid is reused would keep its ports closed.
function removeDeadAnnouncements(home: string) {
  for (const name of readdirSync(dir(home))) {
    const m = /^(\d+)\.json$/.exec(name);
    if (m && Number(m[1]) !== process.pid && !pidAlive(Number(m[1]))) rmSync(join(dir(home), name), { force: true });
  }
}

/** Take this process's announcement back. */
export function clearServedPorts(home: string) {
  rmSync(file(home), { force: true });
}

/** The ports the Orchez servers on this home announced, while each server is alive. */
export function servedPorts(home: string): number[] {
  let names: string[];
  try {
    names = readdirSync(dir(home)).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return [];
  }
  const out = new Set<number>();
  for (const name of names) {
    try {
      const { pid, ports } = JSON.parse(readFileSync(join(dir(home), name), 'utf8')) as { pid?: unknown; ports?: unknown };
      if (typeof pid !== 'number' || !pidAlive(pid) || !Array.isArray(ports)) continue;
      for (const p of ports) if (valid(p)) out.add(p);
    } catch {
      // half-written or not ours: skip it
    }
  }
  return [...out];
}

/** The daemon's port as configured here: `ORCHEZ_PORT`, else 4317. */
export function configuredDaemonPort(env: NodeJS.ProcessEnv = process.env): number {
  const p = Number(env.ORCHEZ_PORT ?? DEFAULT_DAEMON_PORT);
  return valid(p) ? p : DEFAULT_DAEMON_PORT;
}
