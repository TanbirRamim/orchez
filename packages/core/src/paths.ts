import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where state lives. Override with ORCHEZ_HOME (tests use a temp dir). */
export function orchezHome(): string {
  return process.env.ORCHEZ_HOME || join(homedir(), '.orchez');
}

export function dbPath(home = orchezHome()): string {
  return join(home, 'state.db');
}
