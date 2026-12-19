// `orchez serve`, which is what `pnpm start` runs: build the web app if needed, start the
// daemon, and print one calm block saying where it is and what's ready.

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGit, onShutdown } from '@orchez/core';
import { CliError, formatDuration, StatusLine, tildify, warn, type Ui } from './ui.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const WEB = join(REPO, 'apps/web');
/** In a clone the web app is built from source; the npm package ships it prebuilt. */
const FROM_SOURCE = import.meta.url.endsWith('.ts');

function newestMtime(path: string): number {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const name of readdirSync(path)) {
    if (name === 'node_modules' || name === 'dist') continue;
    max = Math.max(max, newestMtime(join(path, name)));
  }
  return max;
}

/** The built app is older than any file it's built from (its own sources, or the core code it imports). */
export function webIsStale(web = WEB, repo = REPO): boolean {
  const built = join(web, 'dist/index.html');
  if (!existsSync(built)) return true;
  const sources = ['src', 'public', 'index.html', 'vite.config.ts', 'package.json'].map((f) => join(web, f));
  sources.push(join(repo, 'packages/core/src'));
  const newest = Math.max(...sources.map(newestMtime));
  return newest > statSync(built).mtimeMs;
}

async function buildWeb(ui: Ui): Promise<number> {
  const require = createRequire(join(WEB, 'package.json'));
  const vitePkg = require.resolve('vite/package.json');
  const bin = (JSON.parse(readFileSync(vitePkg, 'utf8')) as { bin: Record<string, string> }).bin.vite;
  const started = Date.now();
  const spinner = new StatusLine(ui.err).start('Building the web app…');
  if (!spinner.enabled) ui.err.line('Building the web app…');
  const output: string[] = [];
  const code = await new Promise<number>((res) => {
    const child = spawn(process.execPath, [join(dirname(vitePkg), bin), 'build', '--logLevel', 'warn'], {
      cwd: WEB,
      env: { ...process.env, FORCE_COLOR: ui.err.color ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.on('data', (b: Buffer) => output.push(b.toString()));
    child.stderr.on('data', (b: Buffer) => output.push(b.toString()));
    child.on('close', (c) => res(c ?? 1));
    child.on('error', (e) => {
      output.push(e.message);
      res(1);
    });
  });
  spinner.stop();
  if (code !== 0) {
    ui.err.write(output.join(''));
    throw new CliError('The web app did not build', { hints: ['the build output is above', 'to serve only the API, run with `--no-build`'] });
  }
  return Date.now() - started;
}

export async function serve(ui: Ui, opts: { port?: number; allowShell: boolean; build: boolean; version: string }): Promise<number> {
  let builtIn: number | null = null;
  if (opts.build && FROM_SOURCE && existsSync(join(WEB, 'package.json')) && webIsStale()) builtIn = await buildWeb(ui);

  const { startDaemon } = await import('@orchez/daemon');
  const daemon = await startDaemon({ quiet: true, port: opts.port, allowShell: opts.allowShell, version: opts.version }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      const port = opts.port ?? Number(process.env.ORCHEZ_PORT ?? 4317);
      throw new CliError(`Port ${port} is already in use`, {
        hints: [`Orchez may already be running: open http://localhost:${port}`, `or use another port: \`${ui.bin} serve --port ${port + 1}\``],
      });
    }
    throw err;
  });

  // What's ready, without the demo (it is always there).
  const providers = (await daemon.engine.providers.describe()).filter((p) => p.billing !== 'none');
  const ready = providers.filter((p) => p.availability.ok).map((p) => p.id);
  const notReady = providers.length - ready.length;
  // Every run is a git repository: say now if git can't run, instead of when planning fails.
  const gitCheck = await checkGit();

  const p = ui.out;
  const url = `http://localhost:${daemon.port}`;
  const label = (s: string) => p.c.dim(s.padEnd(10));
  // pnpm and npm already printed a blank line after echoing the script; npx prints nothing.
  const lifecycle = process.env.npm_lifecycle_event;
  if (!lifecycle || lifecycle === 'npx') p.line();
  p.line(`  ${p.c.bold('Orchez')} ${p.c.dim(opts.version)}${builtIn !== null ? p.c.dim(`  web app built in ${formatDuration(builtIn)}`) : ''}`);
  p.line();
  p.line(`  ${label('Local')} ${p.c.cyan(url)}`);
  p.line(`  ${label('Runs')} ${tildify(daemon.home)}`);
  const summary = ready.length
    ? `${p.c.green(p.sym.ok)} ${ready.join(', ')}${notReady ? p.c.dim(` ${p.sym.dot} ${notReady} more can be set up: ${ui.bin} providers`) : ''}`
    : `${p.c.yellow(p.sym.warn)} no AI set up yet. See ${p.cmd(`\`${ui.bin} providers\``)}`;
  p.line(`  ${label('Providers')} ${summary}`);
  p.line();
  if (!gitCheck.ok) warn(ui, gitCheck.detail);
  if (!daemon.hasWeb) warn(ui, `The web app isn't built, so only the API is served. Run \`${ui.bin} serve\` without --no-build.`);
  if (opts.allowShell) warn(ui, 'Shell access is allowed (--allow-shell): agents in runs that turn it on can run any command on your computer, with your permissions.');
  if (daemon.resumed.length) warn(ui, `Picked up ${daemon.resumed.length} run(s) that were running before: ${daemon.resumed.join(', ')}`);
  p.line(`  ${p.c.dim('Press Ctrl-C to stop.')}`);

  return new Promise<number>((res) => {
    let closing = false;
    const shutdown = async () => {
      if (closing) return res(1);
      closing = true;
      p.line();
      p.line(`  Stopping. Running teams resume the next time Orchez starts.`);
      await daemon.close();
      res(0);
    };
    onShutdown(shutdown);
  });
}
