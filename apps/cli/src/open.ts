// `orchez open <run>`: serve a run's result folder on 127.0.0.1 (read-only) and open its web
// page in the person's browser, until Ctrl-C.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { Workspace, findEntryPage, onShutdown, startSiteServer, type Run } from '@orchez/core';
import { CliError, tildify } from './ui.ts';
import type { Ctx } from './live.ts';

/** The command that opens a folder or URL on this system, for hints and for opening. */
export const OPENER = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';

function openInBrowser(url: string): Promise<boolean> {
  if (process.env.ORCHEZ_NO_BROWSER) return Promise.resolve(false);
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [OPENER, [url]];
  return new Promise((res) => {
    const child = spawn(cmd, args as string[], { stdio: 'ignore', detached: true, windowsHide: false });
    child.once('error', () => res(false));
    child.once('spawn', () => {
      child.unref();
      res(true);
    });
  });
}

export async function openPage(ctx: Ctx, run: Run): Promise<number> {
  const { ui } = ctx;
  const ws = new Workspace(run.workspace);
  const page = existsSync(ws.repo) ? findEntryPage(ws.repo, ws.listResult().map((f) => f.path)) : null;
  if (!page) {
    throw new CliError(`${run.id} has no web page in its result`, {
      hints: [`Open the result folder instead: \`${OPENER} ${tildify(ws.repo)}\``],
    });
  }
  const site = await startSiteServer(ws.repo);
  const url = `${site.origin}${page.split('/').map(encodeURIComponent).join('/')}`;
  const p = ui.out;
  p.line(`${p.c.bold('Serving')} ${tildify(ws.repo)} ${p.c.dim('(read-only)')}`);
  p.line(`  ${p.c.cyan(url)}`);
  const opened = await openInBrowser(url);
  ui.err.line(p.c.dim(opened ? 'Opened it in your browser. Press Ctrl-C to stop.' : 'Open that address in your browser. Press Ctrl-C to stop.'));
  // Ctrl-C, SIGTERM, Ctrl-Break on Windows, or a `shutdown` message from a parent over IPC
  // (Windows has no Ctrl-C for another process).
  let off = () => {};
  await new Promise<void>((res) => {
    off = onShutdown(res);
  });
  off();
  await site.close();
  return 0;
}
