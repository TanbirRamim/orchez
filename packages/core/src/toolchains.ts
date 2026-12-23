import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runProcess, which } from './providers/util.ts';

/**
 * Interpreters and tools for checks that need more than the one Python on the person's PATH.
 *
 * The project says which Python versions it supports and which checkers it uses (pyproject.toml).
 * Orchez prepares them once, into a cache, and puts them on every agent's PATH: `python3.8` …
 * `python3.13` with pytest and the project's dependencies, the same interpreters bare, and the
 * project's checkers (mypy, ruff…).
 *
 * Only for turns that run in the sandbox (Claude Code with checks on and shell access off). There,
 * agents never get the network and can't write the cache. Unconfined turns (`--allow-shell`) get
 * none of this: they could change a cache other runs trust.
 *
 * Network policy: Orchez itself, outside the sandbox and before any agent runs, downloads exactly
 * this and nothing else:
 * - CPython builds through `uv python install` (python-build-standalone);
 * - wheels from the package index for the project's declared dependencies, pytest and the declared
 *   checkers, with `--only-binary :all:`, so no package's build code and nothing of the project runs.
 * The cache is readable to sandboxed commands and never writable by them, so a run can't change
 * what the next one gets. `ORCHEZ_TOOLCHAINS=off` turns all of it off; without `uv`, or offline,
 * the team works with what is there and the run says what was missing.
 */

/** Python minor versions Orchez can prepare. */
export const KNOWN_PYTHONS = ['3.8', '3.9', '3.10', '3.11', '3.12', '3.13', '3.14'];

/** Checkers Orchez installs when the project declares them (pyright needs Node at run time, so not that). */
const TOOLS = ['mypy', 'ruff', 'flake8', 'black', 'isort', 'pylint'];

/** Development packages that never help a test run (release, docs, hooks, benchmarks, task runners). */
const NOT_FOR_TESTS = /^(pre-commit.*|pyright|basedpyright|asv|tox.*|nox|sphinx.*|myst-.*|furo|pallets-sphinx-themes|twine|build|gha-update|ipython|jupyter.*|ipywidgets|coverage-badge|bump.*|setuptools-scm|wheel|pip-tools|codecov|mkdocs.*|types-.*)$/i;

export interface ToolchainSpec {
  /** Python minor versions the project supports, oldest first. */
  pythons: string[];
  /** Requirements every environment gets: the project's dependencies, its test dependencies and pytest. */
  packages: string[];
  /** The same without the test dependencies, for when those have no ready-made build. */
  minimal: string[];
  /** Checkers, as requirements, installed with the oldest Python. */
  tools: string[];
  /** The code is under src/, so tests need `PYTHONPATH=src`. */
  srcLayout: boolean;
}

/** One Python version as prepared. */
export interface PreparedPython {
  version: string;
  /** `python3.X` runs with the packages installed. False when they had no ready-made build. */
  packages: boolean;
}

/** What Orchez prepared for a run, recorded as the `toolchain.ready` event. */
export interface Toolchain {
  /** The folder that goes first on the agents' PATH. Null when nothing could be prepared. */
  bin: string | null;
  /** Folders sandboxed commands must be able to read (never write) for these to run. */
  readPaths: string[];
  pythons: PreparedPython[];
  /** Checkers ready to run, by name. */
  tools: string[];
  srcLayout: boolean;
  /** What could not be prepared, and why, one sentence each. */
  notes: string[];
  ms: number;
}

// ---------------------------------------------------------------------------
// Reading what the project declares

/** The sections of a TOML file Orchez needs: `section -> key -> raw value text`. Arrays and inline tables keep their text. */
export function tomlSections(text: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  let section = '';
  out.set(section, new Map());
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim();
    if (!line) continue;
    const head = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(line);
    if (head) {
      section = head[1].replace(/\s*\.\s*/g, '.').replace(/"/g, '');
      if (!out.has(section)) out.set(section, new Map());
      continue;
    }
    const kv = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    let value = kv[2];
    // A value that opens a bracket or brace runs until they balance.
    while (depthOf(value) > 0 && i + 1 < lines.length) value += `\n${stripComment(lines[++i])}`;
    out.get(section)!.set(kv[1].replace(/^["']|["']$/g, ''), value.trim());
  }
  return out;
}

function stripComment(line: string): string {
  let inStr: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inStr) {
      if (c === '\\' && inStr === '"') i++;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'") inStr = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}

function depthOf(value: string): number {
  let d = 0;
  let inStr: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (inStr) {
      if (c === '\\' && inStr === '"') i++;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'") inStr = c;
    else if (c === '[' || c === '{') d++;
    else if (c === ']' || c === '}') d--;
  }
  return d;
}

/** The quoted strings in a TOML value: an array's items, or a single string. */
export function tomlStrings(value: string | undefined): string[] {
  if (!value) return [];
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2]).trim()).filter(Boolean);
}

const toNum = (v: string) => v.split('.').map(Number) as [number, number, number?];
const cmp = (a: string, b: string) => {
  const [a1, a2, a3 = 0] = toNum(a);
  const [b1, b2, b3 = 0] = toNum(b);
  return a1 - b1 || a2 - b2 || a3 - b3;
};

/** Does Python `version` (3.X) satisfy a requires-python specifier (">=3.8", "^3.8", "~=3.8", ">=3.8,<4")? */
export function allowsPython(spec: string, version: string): boolean {
  const clauses = spec.split(',').map((c) => c.trim()).filter(Boolean);
  return clauses.every((c) => {
    const m = /^(\^|~=|~|>=|<=|==|!=|>|<)?\s*([0-9]+(?:\.[0-9*]+){0,2})$/.exec(c);
    if (!m) return true; // a clause Orchez doesn't understand rules nothing out
    const op = m[1] ?? '==';
    const v = m[2].replace(/\.\*$/, '');
    const [vMaj, vMin = 0] = toNum(v);
    // Compare minor versions only: "3.8.1" is still 3.8, and ">=3.8.0" includes 3.8.
    const x = `${vMaj}.${vMin}`;
    switch (op) {
      case '>=':
        return cmp(version, x) >= 0;
      case '>':
        return v.split('.').length > 2 ? cmp(version, x) >= 0 : cmp(version, x) > 0;
      case '<=':
        return cmp(version, x) <= 0;
      case '<':
        return v.split('.').length > 2 && toNum(v)[2]! > 0 ? cmp(version, x) <= 0 : cmp(version, x) < 0;
      case '==':
        return v.split('.').length === 1 ? toNum(version)[0] === vMaj : cmp(version, x) === 0;
      case '!=':
        return v.split('.').length === 1 ? toNum(version)[0] !== vMaj : cmp(version, x) !== 0;
      case '^':
        return toNum(version)[0] === vMaj && cmp(version, x) >= 0;
      case '~=':
        return toNum(version)[0] === vMaj && cmp(version, x) >= 0;
      case '~':
        // Poetry: ~3.8 is >=3.8,<3.9; ~3 is >=3,<4.
        return toNum(version)[0] === vMaj && (v.split('.').length < 2 || toNum(version)[1] === toNum(v)[1]) && cmp(version, x) >= 0;
      default:
        return true;
    }
  });
}

/** A Poetry version constraint as a PEP 440 one: "^2.13.0" -> ">=2.13.0,<3", "~1.2" -> ">=1.2,<1.3". */
export function poetryConstraint(c: string): string {
  const t = c.trim();
  if (!t || t === '*') return '';
  return t
    .split(',')
    .map((part) => {
      const p = part.trim();
      const caret = /^\^\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(p);
      if (caret) {
        const [maj, min = '0', pat = '0'] = caret.slice(1).map((x) => x ?? undefined) as string[];
        const upper = Number(maj) > 0 ? `${Number(maj) + 1}` : Number(min ?? 0) > 0 ? `0.${Number(min) + 1}` : `0.0.${Number(pat ?? 0) + 1}`;
        return `>=${[maj, min ?? '0', pat ?? '0'].join('.')},<${upper}`;
      }
      const tilde = /^~\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(p);
      if (tilde) {
        const [maj, min] = tilde.slice(1);
        return min !== undefined ? `>=${p.slice(1).trim()},<${maj}.${Number(min) + 1}` : `>=${maj},<${Number(maj) + 1}`;
      }
      return /^\d/.test(p) ? `==${p}` : p;
    })
    .join(',');
}

/**
 * A requirement Orchez will hand to the installer: a package name from the index, with versions,
 * extras and markers. Never a URL, a path or anything that reads as an option.
 */
export function safeRequirement(req: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._ -]*\])?\s*([<>=!~;(].*)?$/.test(req.trim()) && !/@|:\/\/|\\/.test(req);
}

const pkgName = (req: string) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(req)?.[1].toLowerCase().replace(/_/g, '-') ?? '';

/** A Poetry dependency table (`name = "^1.0"` or `name = { version = "...", python = "<3.11", optional = true }`) as requirements. */
function poetryRequirements(table: Map<string, string> | undefined): string[] {
  const out: string[] = [];
  for (const [name, raw] of table ?? []) {
    if (name.toLowerCase() === 'python') continue;
    let version = '';
    let marker = '';
    if (raw.startsWith('{')) {
      if (/\boptional\s*=\s*true\b/.test(raw) || /\b(path|git|url)\s*=/.test(raw)) continue;
      version = /\bversion\s*=\s*"([^"]*)"/.exec(raw)?.[1] ?? '';
      const py = /\bpython\s*=\s*"([^"]*)"/.exec(raw)?.[1];
      if (py) marker = py.split(',').map((c) => /^\s*(>=|<=|==|!=|>|<)\s*([\d.]+)\s*$/.exec(c)).filter((m): m is RegExpExecArray => !!m).map((m) => `python_version ${m[1]} "${m[2]}"`).join(' and ');
    } else {
      version = tomlStrings(raw)[0] ?? '';
    }
    const spec = poetryConstraint(version);
    out.push(`${name}${spec}${marker ? ` ; ${marker}` : ''}`);
  }
  return out;
}

/**
 * What a Python project declares: its versions (requires-python, narrowed by its "Programming
 * Language :: Python :: 3.X" classifiers when it lists them), its dependencies, its test
 * dependencies and its checkers. Null for a project that isn't Python or doesn't say.
 */
export function toolchainSpec(root: string, opts: { ceilings?: Record<string, string> } = {}): ToolchainSpec | null {
  const read = (f: string) => {
    try {
      const p = join(root, f);
      return statSync(p).isFile() && statSync(p).size < 512_000 ? readFileSync(p, 'utf8') : '';
    } catch {
      return '';
    }
  };
  const text = read('pyproject.toml');
  if (!text) return null;
  const toml = tomlSections(text);
  const project = toml.get('project');
  const poetry = toml.get('tool.poetry');
  const poetryDeps = toml.get('tool.poetry.dependencies');
  const requires = tomlStrings(project?.get('requires-python'))[0] ?? tomlStrings(poetryDeps?.get('python'))[0] ?? '';
  const classifiers = [...tomlStrings(project?.get('classifiers')), ...tomlStrings(poetry?.get('classifiers'))];
  const listed = classifiers.map((c) => /^Programming Language :: Python :: (3\.\d+)$/.exec(c)?.[1]).filter((v): v is string => !!v);
  if (!requires && !listed.length) return null;
  let pythons = KNOWN_PYTHONS.filter((v) => !requires || allowsPython(requires, v));
  if (listed.length) pythons = pythons.filter((v) => listed.includes(v));
  if (!pythons.length) return null;

  const runtime = [...tomlStrings(project?.get('dependencies')), ...poetryRequirements(poetryDeps)];
  const devTables = [...toml.keys()].filter((k) => /^tool\.poetry\.(dev-dependencies|group\.[^.]+\.dependencies)$/.test(k));
  const dev = [
    ...devTables.flatMap((k) => poetryRequirements(toml.get(k))),
    // `{include-group = "test"}` names another group, not a package: only the group's own strings count.
    ...[...(toml.get('dependency-groups') ?? new Map()).entries()].flatMap(([, v]) => tomlStrings(v.replace(/\{[^}]*\}/g, ''))),
    ...[...(toml.get('project.optional-dependencies') ?? new Map()).entries()].filter(([k]) => /^(tests?|testing|dev)$/i.test(k)).flatMap(([, v]) => tomlStrings(v)),
  ].filter((r) => !/^\{/.test(r));
  const declared = (tool: string) => toml.has(`tool.${tool}`) || dev.some((r) => pkgName(r) === tool) || (tool === 'ruff' && !!read('ruff.toml')) || (tool === 'mypy' && !!read('mypy.ini')) || (tool === 'flake8' && !!read('.flake8'));
  const tools = TOOLS.filter(declared).map((tool) => dev.find((r) => pkgName(r) === tool && safeRequirement(r)) ?? tool);
  const toolsCapped = (tools: string[]) => tools.map((t) => (t === pkgName(t) ? capped(t) : t));
  const testDeps = dev.filter((r) => {
    const n = pkgName(r);
    return n && !TOOLS.includes(n) && !NOT_FOR_TESTS.test(n);
  });
  // pytest and the checkers the project names without a version: no newer than the ones in its own
  // environment, so a new release's deprecations don't fail a suite that passes for the person.
  const capped = (r: string) => {
    const n = pkgName(r);
    const max = opts.ceilings?.[n];
    return max && /^\s*[A-Za-z0-9._-]+\s*$/.test(r) && /^\d+(\.\d+)*$/.test(max) ? `${n}<=${max}` : r;
  };
  const pytest = [...runtime, ...testDeps].some((r) => pkgName(r) === 'pytest') ? [] : [capped('pytest')];
  const dedupe = (list: string[]) => [...new Map(list.filter(safeRequirement).map((r) => [pkgName(r), r.trim()])).values()];
  const minimal = dedupe([...runtime, ...pytest, ...testDeps.filter((r) => pkgName(r) === 'pytest').map(capped)]);
  let srcLayout = false;
  try {
    srcLayout = readdirSync(join(root, 'src')).some((d) => existsSync(join(root, 'src', d, '__init__.py')));
  } catch {
    // no src folder
  }
  return { pythons, packages: dedupe([...runtime, ...testDeps.map(capped), ...pytest]), minimal, tools: toolsCapped(tools), srcLayout };
}

/** Where prepared toolchains live: outside Orchez's home, which sandboxed commands can't read. */
export function toolchainCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (env.ORCHEZ_TOOLCHAIN_CACHE) return env.ORCHEZ_TOOLCHAIN_CACHE;
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'orchez', 'toolchains');
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'orchez', 'toolchains');
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'orchez', 'toolchains');
}

export function toolchainsEnabled(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  // The launchers are shell scripts, and only macOS and Linux sandbox the agents' commands.
  return platform !== 'win32' && !/^(0|off|false|no)$/i.test(env.ORCHEZ_TOOLCHAINS ?? '');
}

// ---------------------------------------------------------------------------
// Preparing them

export interface ProvisionOptions {
  /** The cache folder. Default: `toolchainCacheDir()`. */
  cacheDir?: string;
  /** The uv binary. Default: `uv` on PATH. */
  uv?: string | null;
  signal?: AbortSignal;
  /** Progress, one sentence at a time. */
  onStatus?: (summary: string) => void;
  /** How long one uv command may take. */
  stepTimeoutMs?: number;
}

/** Folder names and keys stay short and stable: the same declarations reuse the same environments. */
function keyOf(spec: ToolchainSpec, version: string, withTools: boolean, minimal: boolean): string {
  const h = createHash('sha256').update(JSON.stringify({ v: 1, version, packages: minimal ? spec.minimal : spec.packages, tools: withTools ? spec.tools : [] })).digest('hex');
  return `py${version}-${h.slice(0, 12)}`;
}

/**
 * Prepare (or reuse) everything `spec` declares. Never throws: whatever could not be prepared is
 * in `notes`, and the rest is still usable.
 */
export async function provisionToolchain(spec: ToolchainSpec, opts: ProvisionOptions = {}): Promise<Toolchain> {
  const started = Date.now();
  const notes: string[] = [];
  const empty = (why: string): Toolchain => ({ bin: null, readPaths: [], pythons: [], tools: [], srcLayout: spec.srcLayout, notes: [why], ms: Date.now() - started });
  const uv = opts.uv === undefined ? which('uv') : opts.uv;
  if (!uv) return empty(`Orchez couldn't prepare Python ${range(spec.pythons)}: uv isn't installed (https://docs.astral.sh/uv/), so checks used the Python on your PATH.`);
  const cache = opts.cacheDir ?? toolchainCacheDir();
  try {
    mkdirSync(cache, { recursive: true, mode: 0o755 });
  } catch (err) {
    return empty(`Orchez couldn't make its toolchain cache at ${cache}: ${(err as Error).message}`);
  }
  const root = realpathSync(cache);
  const pythonsDir = join(root, 'python');
  const envsDir = join(root, 'envs');
  mkdirSync(envsDir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, UV_PYTHON_INSTALL_DIR: pythonsDir, UV_PYTHON_PREFERENCE: 'only-managed', UV_NO_PROGRESS: '1', UV_NO_CONFIG: '1' };
  delete env.VIRTUAL_ENV;
  // A uv that can't even be started is a failed step with its reason, like any other: this never throws.
  const uvRun = (args: string[]) =>
    runProcess({ cmd: uv, args, env, signal: opts.signal, timeoutMs: opts.stepTimeoutMs ?? 10 * 60_000, cwd: root }).catch((err: Error) => ({ code: null, stdout: '', stderr: `uv couldn't be started: ${err.message}`, aborted: false, ended: false }));
  const said = (r: { stderr: string; stdout: string }) => (r.stderr || r.stdout).trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 200) ?? 'no reason given';

  opts.onStatus?.(`Preparing Python ${range(spec.pythons)}`);
  const inst = await uvRun(['python', 'install', '--install-dir', pythonsDir, ...spec.pythons]);
  if (opts.signal?.aborted) return empty('Stopped before the toolchains were ready.');
  // One version uv can't get fails the whole command; try them one by one then.
  const have = new Set<string>(inst.code === 0 ? spec.pythons : []);
  if (inst.code !== 0) {
    for (const v of spec.pythons) {
      const one = await uvRun(['python', 'install', '--install-dir', pythonsDir, v]);
      if (one.code === 0) have.add(v);
      else notes.push(`Python ${v} couldn't be installed: ${said(one)}`);
    }
  }
  const versions = spec.pythons.filter((v) => have.has(v));
  if (!versions.length) return { ...empty(notes[0] ?? 'No Python version could be installed.'), notes };

  const bin = join(envsDir, `bin-${createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 12)}`);
  // Shared with any other run of a project that declares the same: launchers are only ever
  // (re)written in place, never removed, so a run using them is never left without.
  mkdirSync(bin, { recursive: true });
  const pythons: PreparedPython[] = [];
  // The checkers run on the oldest version: a newer mypy can't even target it any more (mypy 1.16
  // dropped 3.8), and what breaks on old Pythons is what a check most often misses.
  const oldest = versions[0];
  let tools: string[] = [];
  for (const v of versions) {
    const withTools = v === oldest && spec.tools.length > 0;
    const bare = await uvRun(['python', 'find', v]);
    const barePath = bare.code === 0 ? bare.stdout.trim().split('\n').pop()! : null;
    let ready: string | null = null;
    let fullFailed = '';
    for (const minimal of spec.minimal.length < spec.packages.length ? [false, true] : [false]) {
      const dir = join(envsDir, keyOf(spec, v, withTools, minimal));
      // Another run may be making this same environment right now: wait for it, then use it.
      const unlock = await lockDir(`${dir}.lock`, opts.signal);
      if (!unlock) {
        if (opts.signal?.aborted) return { ...empty('Stopped before the toolchains were ready.'), notes };
        notes.push(`Python ${v}: couldn't lock its environment in the cache.`);
        break;
      }
      if (existsSync(join(dir, 'orchez-ready.json'))) {
        unlock();
        ready = dir;
        break;
      }
      try {
        opts.onStatus?.(`Preparing Python ${v}${minimal ? ' with fewer packages' : ''}`);
        rmSync(dir, { recursive: true, force: true });
        const mk = await uvRun(['venv', '-q', '--python', v, dir]);
        if (mk.code !== 0) {
          notes.push(`Python ${v}: couldn't make an environment: ${said(mk)}`);
          break;
        }
        const reqs = [...(minimal ? spec.minimal : spec.packages), ...(withTools ? spec.tools : [])];
        const pip = reqs.length ? await uvRun(['pip', 'install', '-q', '--python', join(dir, 'bin', 'python'), '--only-binary', ':all:', '--compile-bytecode', ...reqs]) : { code: 0, stdout: '', stderr: '' };
        if (opts.signal?.aborted) return { ...empty('Stopped before the toolchains were ready.'), notes };
        if (pip.code === 0) {
          writeFileSync(join(dir, 'orchez-ready.json'), JSON.stringify({ version: v, requirements: reqs, at: Date.now() }));
          ready = dir;
          if (minimal) notes.push(`Python ${v} has the project's dependencies and pytest, but not all of its test dependencies: ${fullFailed}`);
          break;
        }
        rmSync(dir, { recursive: true, force: true });
        if (!minimal) fullFailed = said(pip);
        if (minimal || spec.minimal.length >= spec.packages.length) notes.push(`Python ${v} is there bare only: its packages have no ready-made build for it (${said(pip)}).`);
      } finally {
        unlock();
      }
    }
    if (ready) {
      script(join(bin, `python${v}`), join(ready, 'bin', 'python'));
      if (withTools) tools = spec.tools.map(pkgName).filter((t) => existsSync(join(ready!, 'bin', t)));
      for (const t of tools) if (withTools) script(join(bin, t), join(ready, 'bin', t));
    }
    if (barePath) script(join(bin, `python${v}-bare`), barePath);
    if (ready || barePath) pythons.push({ version: v, packages: !!ready });
  }
  if (spec.tools.length && tools.length < spec.tools.length) {
    const missing = spec.tools.map(pkgName).filter((t) => !tools.includes(t));
    notes.push(`${missing.join(', ')} couldn't be prepared, so ${missing.length === 1 ? 'it was' : 'they were'} not available to the checks.`);
  }
  return { bin, readPaths: [root], pythons, tools, srcLayout: spec.srcLayout, notes, ms: Date.now() - started };
}

/**
 * Hold a lock folder, with the holder's pid in it; wait while another live process holds it. One
 * whose holder is gone (Orchez was killed mid-install), or older than 30 minutes, is stale.
 * Null when it can't be had: stopped meanwhile, or the folder can't be made.
 */
export async function lockDir(path: string, signal?: AbortSignal): Promise<(() => void) | null> {
  for (;;) {
    try {
      mkdirSync(path);
      writeFileSync(join(path, 'pid'), String(process.pid));
      return () => rmSync(path, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      try {
        const pid = Number(readFileSync(join(path, 'pid'), 'utf8'));
        const old = Date.now() - statSync(path).mtimeMs > 30 * 60_000;
        if (old || (pid > 0 && !alive(pid))) rmSync(path, { recursive: true, force: true });
      } catch {
        // gone meanwhile, or its pid not written yet
      }
      if (signal?.aborted) return null;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The venv the project's test command runs in when it isn't inside the project: the one whose
 * `python3` is first on PATH (or `VIRTUAL_ENV`). Null when that Python isn't a venv.
 */
export function pathVenv(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.VIRTUAL_ENV, ...[which('python3')].filter((p): p is string => !!p).map((p) => join(p, '..', '..'))];
  for (const c of candidates) if (c && existsSync(join(c, 'pyvenv.cfg'))) return c;
  return null;
}

/** The versions of the packages in a project's venv, by normalised name. */
export function installedVersions(venv: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const lib of readdirSync(join(venv, 'lib')).filter((d) => /^python3\.\d+$/.test(d))) {
      for (const d of readdirSync(join(venv, 'lib', lib, 'site-packages'))) {
        const m = /^([A-Za-z0-9._]+?)-(\d[\w.]*)\.dist-info$/.exec(d);
        if (m) out[m[1].toLowerCase().replace(/[_.]/g, '-')] = m[2];
      }
    }
  } catch {
    // not a venv we can read
  }
  return out;
}

/** A tiny launcher: a venv's python has to be started by its own path to find its packages. */
function script(at: string, target: string) {
  // Written aside and renamed into place: another run may be starting this launcher right now.
  const tmp = `${at}.${process.pid}.tmp`;
  writeFileSync(tmp, `#!/bin/sh\nexec '${target.replace(/'/g, `'\\''`)}' "$@"\n`, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, at);
}

/** "3.8–3.13", or "3.8, 3.11" when there are gaps. */
export function range(versions: string[]): string {
  if (!versions.length) return '';
  const idx = versions.map((v) => KNOWN_PYTHONS.indexOf(v));
  const contiguous = idx.every((x, i) => i === 0 || x === idx[i - 1] + 1);
  return versions.length > 2 && contiguous ? `${versions[0]}–${versions[versions.length - 1]}` : versions.join(', ');
}

/** One line for the Result screen and the CLI. */
export function toolchainSummary(tc: Toolchain): string {
  if (!tc.pythons.length) return 'none prepared';
  const full = tc.pythons.filter((p) => p.packages).map((p) => p.version);
  const bare = tc.pythons.filter((p) => !p.packages).map((p) => p.version);
  return [
    full.length ? `Python ${range(full)} with the project's dependencies and pytest` : '',
    bare.length ? `Python ${range(bare)} bare` : '',
    tc.tools.length ? tc.tools.join(', ') : '',
  ]
    .filter(Boolean)
    .join('; ');
}

/** The part of an agent's system prompt that says what Orchez prepared. */
export function toolchainRules(tc: Toolchain): string | null {
  if (!tc.bin || !tc.pythons.length) return null;
  const full = tc.pythons.filter((p) => p.packages).map((p) => p.version);
  const all = tc.pythons.map((p) => p.version);
  const lines = ['## Python versions and checkers Orchez prepared', 'The project supports more Python versions than the one on PATH. These are on your PATH, ready (nothing else can be installed):'];
  if (full.length) lines.push(`- ${full.map((v) => `\`python${v}\``).join(', ')}: with pytest and the project's dependencies.`);
  lines.push(`- ${all.map((v) => `\`python${v}-bare\``).join(', ')}: the same interpreters with nothing installed, to check that the code imports without third-party packages.`);
  if (tc.tools.length) lines.push(`- ${tc.tools.map((t) => `\`${t}\``).join(', ')}: the project's own checkers, running on Python ${all[0]}, the oldest it supports${tc.tools.includes('mypy') ? `, so mypy checks for ${all[0]} by default; add \`--python-version ${all[all.length - 1]}\` for the newest` : ''}. Run them on the files you change; problems in lines you didn’t touch aren’t yours to fix.`);
  lines.push(
    `The project itself isn't installed in them: run from your folder${tc.srcLayout ? ' with `PYTHONPATH=src`' : ''}. When a change could behave differently across versions (syntax, imports, typing), run the tests that cover it on the oldest and the newest, and say which you ran.`,
  );
  return lines.join('\n');
}
