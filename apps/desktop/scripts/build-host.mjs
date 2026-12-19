// Bundles the daemon host into one CommonJS file for a Node single executable, and copies
// the built web app next to it as an app resource:
//   build/sea/host.cjs, build/sea/sea-config.json   input for make-sidecar.mjs
//   build/resources/web/                             the web UI the daemon serves
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '..');
const ROOT = resolve(APP, '../..');
const OUT = join(APP, 'build');
const WEB = join(ROOT, 'apps/web');

// build/ui (the app's own pages) is vite's; only replace what this script makes.
rmSync(join(OUT, 'sea'), { recursive: true, force: true });
rmSync(join(OUT, 'resources'), { recursive: true, force: true });
mkdirSync(join(OUT, 'sea'), { recursive: true });

if (!existsSync(join(WEB, 'dist/index.html')) || process.argv.includes('--web')) {
  execFileSync(process.execPath, [join(WEB, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'warn'], { cwd: WEB, stdio: 'inherit' });
}
cpSync(join(WEB, 'dist'), join(OUT, 'resources/web'), { recursive: true });

await build({
  entryPoints: [join(APP, 'host/src/sea-entry.ts')],
  outfile: join(OUT, 'sea/host.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node22.13',
  format: 'cjs',
  legalComments: 'none',
  minify: true,
  // The daemon only falls back to import.meta.url when no web folder is passed; the app always passes one.
  logOverride: { 'empty-import-meta': 'silent' },
  absWorkingDir: ROOT,
  logLevel: 'warning',
});

writeFileSync(
  join(OUT, 'sea/sea-config.json'),
  JSON.stringify({ main: join(OUT, 'sea/host.cjs'), output: join(OUT, 'sea/host.blob'), disableExperimentalSEAWarning: true, useCodeCache: false }, null, 2),
);
process.stderr.write(`built ${join(OUT, 'sea/host.cjs')} and ${join(OUT, 'resources/web')}\n`);
