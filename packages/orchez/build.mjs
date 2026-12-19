// Builds the `orchez` npm package from the workspace:
//   dist/orchez.js           the CLI, the daemon and the core engine in one ES module
//   web/                     the prebuilt web app, served by the daemon
//   LICENSE, THIRD-PARTY-NOTICES.md
// Run with `node build.mjs` (npm runs it before `npm pack` and `npm publish`).

import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PKG = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(PKG, '../..');
const WEB_SRC = join(ROOT, 'apps/web');
const DIST = join(PKG, 'dist');
const WEB = join(PKG, 'web');

const started = Date.now();
const log = (s) => process.stderr.write(`${s}\n`);

// 1. The web app, built fresh so the package never ships a stale build.
const fromWeb = createRequire(join(WEB_SRC, 'package.json'));
const vite = await import(pathToFileURL(fromWeb.resolve('vite')).href);
await vite.build({ root: WEB_SRC, logLevel: 'warn' });
rmSync(WEB, { recursive: true, force: true });
cpSync(join(WEB_SRC, 'dist'), WEB, { recursive: true });

// 2. CLI + daemon + core. Everything is bundled: the only runtime dependency is Node itself.
const { build } = await import('esbuild');
rmSync(DIST, { recursive: true, force: true });
const result = await build({
  entryPoints: [join(ROOT, 'apps/cli/src/main.ts')],
  outfile: join(DIST, 'orchez.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.13',
  // Some bundled CommonJS code calls require() for Node built-ins.
  banner: { js: "import { createRequire as __orchezRequire } from 'node:module';\nconst require = __orchezRequire(import.meta.url);" },
  legalComments: 'none',
  absWorkingDir: ROOT,
  metafile: true,
  logLevel: 'warning',
});

// 3. Licences: ours, and those of every package inside the bundle or the web app.
cpSync(join(ROOT, 'LICENSE'), join(PKG, 'LICENSE'));

/** The package.json that owns a file, skipping our own workspace packages. */
function owner(file) {
  let dir = dirname(file);
  while (dir !== dirname(dir)) {
    const pj = join(dir, 'package.json');
    if (existsSync(pj) && dir.includes(`${sep}node_modules${sep}`)) {
      const pkg = JSON.parse(readFileSync(pj, 'utf8'));
      if (pkg.name && pkg.version) return { dir, pkg };
    }
    if (!dir.includes(`${sep}node_modules${sep}`)) return null;
    dir = dirname(dir);
  }
  return null;
}

const packages = new Map();
const add = (o) => o && packages.set(`${o.pkg.name}@${o.pkg.version}`, o);
for (const input of Object.keys(result.metafile.inputs)) add(owner(resolve(ROOT, input)));
// The web bundle: React and what it pulls in.
const viaWeb = (name, from = fromWeb) => {
  const o = owner(from.resolve(`${name}/package.json`));
  add(o);
  return o;
};
const reactDom = viaWeb('react-dom');
viaWeb('react');
viaWeb('scheduler', createRequire(join(reactDom.dir, 'package.json')));

const licenceFile = (dir) => readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
const sections = [...packages.values()]
  .sort((a, b) => a.pkg.name.localeCompare(b.pkg.name))
  .map(({ dir, pkg }) => {
    const file = licenceFile(dir);
    const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
    const text = file
      ? readFileSync(join(dir, file), 'utf8').trim()
      : `The package ships no licence file. Its package.json says: ${pkg.license ?? 'no licence given'}${author ? `, author ${author}` : ''}.`;
    return `## ${pkg.name} ${pkg.version}\n\n${pkg.license ? `${pkg.license}\n\n` : ''}\`\`\`text\n${text}\n\`\`\``;
  });
writeFileSync(
  join(PKG, 'THIRD-PARTY-NOTICES.md'),
  `# Third-party notices\n\nThe orchez package bundles the following open source packages. Their licences are reproduced below.\n\n${sections.join('\n\n')}\n`,
);

// 4. Nothing from this machine may end up in the package.
// (`/` as a home folder, as in some containers, would match everything, so it is skipped.)
const needles = [ROOT, homedir()].filter((n) => n && n !== '/');
const leaks = [];
const scan = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) scan(p);
    else if (needles.some((n) => readFileSync(p, 'utf8').includes(n))) leaks.push(relative(PKG, p));
  }
};
scan(DIST);
scan(WEB);
if (leaks.length) {
  log(`error: build output contains a local path: ${leaks.join(', ')}`);
  process.exit(1);
}

const kb = (p) => `${Math.round(statSync(p).size / 1024)} kB`;
log(`Built orchez in ${((Date.now() - started) / 1000).toFixed(1)}s: dist/orchez.js ${kb(join(DIST, 'orchez.js'))}, ${packages.size} bundled packages`);
