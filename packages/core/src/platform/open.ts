import { findExecutable } from './which.ts';

/**
 * The command that opens a folder in the desktop's file manager. Minimal Linux systems may
 * have neither xdg-open (xdg-utils) nor gio (GLib), which is an error worth explaining.
 */
export function fileManagerCommand(
  path: string,
  opts: { platform?: NodeJS.Platform; find?: (name: string) => string | null } = {},
): { command: string; args: string[] } {
  const platform = opts.platform ?? process.platform;
  if (platform === 'darwin') return { command: 'open', args: [path] };
  if (platform === 'win32') return { command: 'explorer', args: [path] };
  const find = opts.find ?? ((n: string) => findExecutable(n));
  const xdg = find('xdg-open');
  if (xdg) return { command: xdg, args: [path] };
  const gio = find('gio');
  if (gio) return { command: gio, args: ['open', path] };
  throw new Error(`No way to open folders here: install xdg-utils (xdg-open) or open ${path} yourself.`);
}
