import { git } from './git.ts';
import { type ProcessResult, runProcess, which } from './providers/util.ts';

/**
 * A maintainability look at a change, done by Orchez itself, so a review can't wave it through:
 * - imports the change made unused, or imported twice (Python, by parsing; nothing is run);
 * - files that still have a line the change removed elsewhere, such as an import it replaced
 *   (`from typing_extensions import Self` gone from nine modules, still in an example);
 * - files the change adds that a tool wrote (a cache) or that are binary, which a review of the
 *   text diff easily misses;
 * Findings go into the briefing of reviews and checks, and what is still there when the run ends
 * is a note. Stale sentences in docs need reading, so reviews and checks are asked to look for them.
 */

export interface HygieneFinding {
  kind: 'unused-import' | 'duplicate-import' | 'leftover' | 'stray-file' | 'binary-file';
  file: string;
  line: number | null;
  text: string;
}

const MAX_FINDINGS = 12;

/** Caches tools write into the folder they run in, by file name, and whose they are. */
const CACHE_FILES: [RegExp, string][] = [
  [/(^|\/)(Pattern)?Grammar\d[\w.]*\.pickle$/, 'Black’s grammar cache'],
  [/^cache\.[^/]*\.pickle$/, 'Black’s file cache'],
  [/(^|\/)__pycache__\/|\.py[co]$/, 'Python’s bytecode cache'],
  [/(^|\/)\.(mypy|pytest|ruff)_cache\//, 'a checker’s cache'],
  [/(^|\/)\.hypothesis\//, 'Hypothesis’s example database'],
];

/** The module an import line imports from. */
function moduleOf(line: string): string | null {
  return /^from\s+([\w.]+)\s+import\b/.exec(line)?.[1] ?? /from\s+['"]([^'"]+)['"]/.exec(line)?.[1] ?? /require\(['"]([^'"]+)['"]\)/.exec(line)?.[1] ?? null;
}

/** Does this file still import anything from `mod`? */
function importsModule(text: string, mod: string): boolean {
  const m = mod.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(`^\\s*(from\\s+${m}\\s+import\\b|import\\s+${m}\\b)|from\\s+['"]${m}['"]|require\\(['"]${m}['"]\\)`, 'm').test(text);
}

/** The names an import line binds: `from m import a, b as c` gives a and c; `import x.y` gives x. */
export function importedNames(line: string): string[] {
  const py = /^from\s+[\w.]+\s+import\s+\(?([^)]*)\)?$/.exec(line)?.[1] ?? (/['"]/.test(line) ? null : /^import\s+(.+)$/.exec(line)?.[1]);
  // `import type T` and `import type { T }` bind T (a default import called type is `import type from`).
  const js = /^import\s+(?:type\s+)?(.+?)\s+from\s+['"]/.exec(line)?.[1] ?? /^(?:const|let|var)\s+(.+?)\s*=\s*require\(/.exec(line)?.[1];
  const clause = py ?? js;
  if (!clause) return [];
  return clause
    .replace(/[{}]/g, ',')
    .split(',')
    // `{ type T, U }`: T is the name, not "type".
    .map((p) => p.trim().replace(/^type\s+(?=[A-Za-z_$])/, '').split(/\s+as\s+|\s*:\s*/).pop()!.trim().split('.')[0])
    .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
}

/** A line without its indentation and a trailing comment (`# pragma: no cover`, `// eslint-disable-line`). */
const bare = (line: string) => line.replace(/\s+(#|\/\/).*$/, '').trim();

const extOf = (p: string) => /\.([A-Za-z0-9]+)$/.exec(p)?.[1].toLowerCase() ?? '';

/**
 * A Python import over several lines (`from x import (` up to `)`) as one statement, read from
 * the file it was in, so all its names count; any other line as it is.
 */
function wholeImport(text: string, src: string | null): string {
  if (!src || !/^from\s+[\w.]+\s+import\s+\([^)]*$/.test(text)) return text;
  const lines = src.split('\n');
  const at = lines.findIndex((l) => bare(l) === text);
  if (at < 0) return text;
  const parts: string[] = [];
  for (const l of lines.slice(at)) {
    parts.push(bare(l));
    if (l.includes(')')) break;
  }
  return parts.join(' ');
}

/** A file without its whole-line comments: a name only mentioned there isn't used. */
function withoutComments(path: string, src: string): string {
  const comment = extOf(path) === 'py' ? /^\s*#/ : /^\s*(\/\/|\/\*|\*)/;
  return src
    .split('\n')
    .filter((l) => !comment.test(l))
    .join('\n');
}

/**
 * `git grep -z -n` output, one hit per record: `<tree>:<path>` NUL `<line>` NUL `<text>` and a
 * line break. The path may itself hold a line break; the text can't.
 */
function grepHits(out: string, tree: string): { file: string; line: number; text: string }[] {
  const hits: { file: string; line: number; text: string }[] = [];
  for (let i = 0; i < out.length; ) {
    const a = out.indexOf('\0', i);
    const b = a < 0 ? -1 : out.indexOf('\0', a + 1);
    if (b < 0) break;
    const end = out.indexOf('\n', b + 1);
    const c = end < 0 ? out.length : end;
    const path = out.slice(i, a);
    if (path.startsWith(`${tree}:`)) hits.push({ file: path.slice(tree.length + 1), line: Number(out.slice(a + 1, b)), text: out.slice(b + 1, c) });
    i = c + 1;
  }
  return hits;
}

/** Lines that are imports, in Python or JavaScript/TypeScript. */
const IMPORT_LINE = /^(?:from\s+[\w.]+\s+import\s+.+|import\s+[\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*|import\s+.+\s+from\s+['"][^'"]+['"];?|(?:const|let|var)\s+.+=\s*require\(['"][^'"]+['"]\);?)$/;

/** Finds imports bound but never used, and names imported twice, in each file given (Python's own parser; no code runs). */
const PY_SCRIPT = String.raw`
import ast, json, re, sys
def analyse(path, src):
    res = []
    tree = ast.parse(src)
    lines = src.splitlines()
    exported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "__all__" for t in node.targets):
            for elt in getattr(node.value, "elts", []):
                if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                    exported.add(elt.value)
    used = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            used.add(node.id)
        elif isinstance(node, ast.Attribute):
            base = node
            while isinstance(base, ast.Attribute):
                base = base.value
            if isinstance(base, ast.Name):
                used.add(base.id)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            used.update(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", node.value))
    seen = {}
    def scope_imports(body, top):
        for node in body:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                if isinstance(node, ast.ImportFrom) and node.module == "__future__":
                    continue
                line = lines[node.lineno - 1] if node.lineno - 1 < len(lines) else ""
                if "noqa" in line:
                    continue
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    bound = alias.asname or alias.name.split(".")[0]
                    source = (node.module if isinstance(node, ast.ImportFrom) else None, alias.name, alias.asname)
                    key = (top, bound)
                    if key in seen and seen[key] == source:
                        res.append({"kind": "duplicate-import", "line": node.lineno, "name": bound})
                    seen[key] = source
                    explicit_reexport = alias.asname is not None and alias.asname == alias.name
                    if bound not in used and bound not in exported and not explicit_reexport and not path.endswith("__init__.py"):
                        res.append({"kind": "unused-import", "line": node.lineno, "name": bound})
            elif isinstance(node, (ast.If, ast.Try)):
                for part in ("body", "orelse", "finalbody"):
                    scope_imports(getattr(node, part, []), top)
                for h in getattr(node, "handlers", []):
                    scope_imports(h.body, top)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                scope_imports(node.body, node)
    scope_imports(tree.body, None)
    # An import that a later module-level import of the same name replaces before any use (the
    # first one is dead): \`import sys\` at the top, used only under \`if __name__ == "__main__": import sys\`.
    deferred = set()
    def loads(node, in_fn, out):
        for child in ast.iter_child_nodes(node):
            fn = in_fn or isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))
            if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load):
                out.append((child.id, child.lineno, fn))
            loads(child, fn, out)
    found = []
    loads(tree, False, found)
    for name, _, fn in found:
        if fn:
            deferred.add(name)
    binds = []
    def module_binds(body):
        for node in body:
            if isinstance(node, (ast.Import, ast.ImportFrom)) and not (isinstance(node, ast.ImportFrom) and node.module == "__future__"):
                for alias in node.names:
                    if alias.name != "*":
                        binds.append((alias.asname or alias.name.split(".")[0], node.lineno))
            elif isinstance(node, (ast.If, ast.Try)):
                for part in ("body", "orelse", "finalbody"):
                    module_binds(getattr(node, part, []))
                for h in getattr(node, "handlers", []):
                    module_binds(h.body)
    module_binds(tree.body)
    for i, (name, line) in enumerate(binds):
        if name in deferred or name in exported:
            continue
        later = [l for n, l in binds[i + 1:] if n == name and l > line]
        if not later:
            continue
        if not any(n == name and line < l <= later[0] for n, l, fn in found if not fn):
            src = lines[line - 1] if line - 1 < len(lines) else ""
            if "noqa" not in src:
                res.append({"kind": "unused-import", "line": line, "name": name, "replacedAt": later[0]})
    first = {}
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module and node.module != "__future__" and node.level == 0:
            if node.module in first:
                res.append({"kind": "duplicate-import", "line": node.lineno, "name": "from " + node.module, "first": first[node.module]})
            else:
                first[node.module] = node.lineno
    return res
out = {}
for path, src in json.load(sys.stdin).items():
    try:
        out[path] = analyse(path, src)
    except Exception:
        # Not Python this interpreter can read (newer syntax), or too deep for it (a generated
        # 3000-term sum): this file is unread, not clean, and the others are still read.
        out[path] = None
json.dump(out, sys.stdout)
`;

/** A Python 3 to read imports with: the command and the arguments that come before the script's. */
export interface PythonCmd {
  cmd: string;
  args: string[];
}

/** What Python and its launchers need to start, and nothing else (no tokens or keys). */
const PY_ENV_POSIX = ['PATH', 'HOME', 'PYENV_ROOT'];
/**
 * On Windows Python needs SYSTEMROOT, cmd.exe (for a `.bat` shim) ComSpec and PATHEXT, and the py
 * launcher, the Python install manager and pyenv-win's shims look in the user's folders.
 */
const PY_ENV_WIN32 = ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'PYENV', 'PYENV_ROOT', 'PYENV_HOME'];

/** The environment Python runs in for the second look. Windows' names are matched in any case, and kept as spelled. */
export function pythonEnv(platform: NodeJS.Platform = process.platform, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // No PYTHONDONTWRITEBYTECODE: -I ignores PYTHON* variables, so the script runs with -B.
  const env: NodeJS.ProcessEnv = {};
  if (platform === 'win32') {
    for (const [k, v] of Object.entries(from)) if (v && PY_ENV_WIN32.includes(k.toUpperCase()) && !Object.keys(env).some((e) => e.toUpperCase() === k.toUpperCase())) env[k] = v;
  } else {
    for (const k of PY_ENV_POSIX) if (from[k]) env[k] = from[k];
  }
  if (!Object.keys(env).some((k) => k.toUpperCase() === 'PATH')) env.PATH = '';
  return env;
}

/** Prints the version as "3.12". */
const PY_PROBE = 'import sys; print("%d.%d" % sys.version_info[:2])';

/**
 * A recent Python 3.8 or newer that really runs (the script reads string constants as
 * ast.Constant, which 3.7 and older don't give). On POSIX the versioned python3.20 to python3.8
 * come first, newest first, then python3, which on macOS is the Command Line Tools' 3.9 and can't
 * parse newer syntax. On Windows `python3` is often the Microsoft Store's placeholder, so the py
 * launcher (which picks the newest) and `python` come first. `which` and `run` are for tests.
 */
export async function findPython(platform: NodeJS.Platform = process.platform, deps: { which: (cmd: string) => string | null; run: (o: { cmd: string; args: string[]; timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<ProcessResult> } = { which, run: runProcess }): Promise<PythonCmd | null> {
  const candidates: PythonCmd[] =
    platform === 'win32'
      ? [{ cmd: 'py', args: ['-3'] }, { cmd: 'python', args: [] }, { cmd: 'python3', args: [] }]
      : [...Array.from({ length: 13 }, (_, i) => ({ cmd: `python3.${20 - i}`, args: [] })), { cmd: 'python3', args: [] }];
  for (const c of candidates) {
    const bin = deps.which(c.cmd);
    if (!bin) continue;
    const r = await deps.run({ cmd: bin, args: [...c.args, '-I', '-S', '-c', PY_PROBE], timeoutMs: 15_000, env: pythonEnv(platform) }).catch(() => null);
    const minor = r?.code === 0 ? /^3\.(\d+)$/.exec(r.stdout.trim())?.[1] : undefined;
    if (minor !== undefined && Number(minor) >= 8) return { cmd: bin, args: c.args };
  }
  return null;
}

/**
 * A Python lookup. A hit is kept. A miss is kept for `missMs` (five minutes) while PATH stays the
 * same, so a machine without Python isn't probed on every turn, but a daemon that started before
 * Python was installed, or whose first probe was too slow, finds it later. `forget` drops a Python
 * that stopped working (uninstalled or upgraded away). Concurrent callers share one probe.
 */
export function pythonLookup(
  find: () => Promise<PythonCmd | null>,
  opts: { missMs?: number; now?: () => number; key?: () => string } = {},
): { get(): Promise<PythonCmd | null>; forget(): void } {
  const missMs = opts.missMs ?? 5 * 60_000;
  const now = opts.now ?? Date.now;
  const key = opts.key ?? (() => process.env.PATH ?? '');
  let found: { look: Promise<PythonCmd | null>; at: number; key: string; miss: boolean } | undefined;
  return {
    get() {
      if (found && !(found.miss && (now() - found.at > missMs || found.key !== key()))) return found.look;
      const entry = { look: find().catch(() => null), at: now(), key: key(), miss: false };
      found = entry;
      void entry.look.then((py) => {
        if (!py) {
          entry.miss = true;
          entry.at = now();
        }
      });
      return entry.look;
    },
    forget() {
      found = undefined;
    },
  };
}

const pythons = pythonLookup(() => findPython());

/** The Python the second look reads imports with, found once per process (see findPython). */
export function hygienePython(): Promise<PythonCmd | null> {
  return pythons.get();
}

/**
 * Runs PY_SCRIPT, which comes as stdin's first line, so no argument has a line break: a `.bat` or
 * `.cmd` launcher (pyenv-win's) goes through cmd.exe, which can't pass one on.
 */
const PY_RUN = 'import sys, json; exec(json.loads(sys.stdin.readline()))';

type PyFinding = { kind: 'unused-import' | 'duplicate-import'; line: number; name: string; first?: number; replacedAt?: number };

/** JSON with every character past ASCII escaped: Windows decodes a pipe with its ANSI code page (-I ignores PYTHONIOENCODING). */
const asciiJson = (v: unknown) => JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * What Python found in each file (null for a file it couldn't read), or `files: null` when the
 * check didn't run: no Python, a failure, a timeout, or an answer that isn't one. `broken`:
 * the Python couldn't be started at all (it may be gone).
 */
async function pythonFindings(files: Record<string, string>, python: PythonCmd | null): Promise<{ files: Record<string, PyFinding[] | null> | null; broken: boolean }> {
  if (!Object.keys(files).length) return { files: {}, broken: false };
  if (!python) return { files: null, broken: false };
  let startFailed = false;
  const r = await runProcess({ cmd: python.cmd, args: [...python.args, '-I', '-S', '-B', '-c', PY_RUN], stdin: `${asciiJson(PY_SCRIPT)}\n${asciiJson(files)}`, timeoutMs: 60_000, env: pythonEnv() }).catch(() => {
    startFailed = true;
    return null;
  });
  // A Python that starts but fails (a pyenv shim for a version since removed exits 127) is as gone
  // as one that can't start. A timeout on a large change is not: that Python works.
  if (!r || r.aborted || r.code !== 0) return { files: null, broken: startFailed || (!!r && !r.aborted && r.code !== 0) };
  try {
    const out: unknown = JSON.parse(r.stdout);
    return { files: out && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, PyFinding[] | null>) : null, broken: false };
  } catch {
    return { files: null, broken: false };
  }
}

/** A path from a diff's `--- a/...` or `+++ b/...` line: git quotes unusual names C-style and ends one with a space with a tab. */
function diffPath(raw: string): string {
  let p = raw.replace(/\t$/, '');
  if (p.startsWith('"') && p.endsWith('"')) {
    const bytes: number[] = [];
    const body = p.slice(1, -1);
    const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c !== '\\') {
        bytes.push(...Buffer.from(c, 'utf8'));
        continue;
      }
      const oct = /^[0-7]{3}/.exec(body.slice(i + 1))?.[0];
      if (oct) {
        bytes.push(parseInt(oct, 8));
        i += 3;
      } else {
        bytes.push(esc[body[i + 1]] ?? body.charCodeAt(i + 1));
        i += 1;
      }
    }
    p = Buffer.from(bytes).toString('utf8');
  }
  return p.replace(/^[ab]\//, '');
}

async function show(repo: string, ref: string, path: string): Promise<string | null> {
  const r = await git(repo, ['show', `${ref}:${path}`], { allowFail: true });
  return r.code === 0 && r.stdout.length < 1_000_000 ? r.stdout : null;
}

/**
 * Files git compares to find renames (`-l`). Inexact rename detection grows with the square of
 * the files involved: about 1 s at 1000 moved files, a minute at 8000.
 */
const RENAME_LIMIT = 1000;

/**
 * What the change from `base` to `head` (commits in `repo`) leaves behind. Only findings the change
 * brought in: an import that was already unused before it is not one. `skip` leaves out paths
 * Orchez itself writes (`.team/`).
 */
export async function diffHygiene(
  repo: string,
  base: string,
  head: string,
  opts: {
    python?: string | PythonCmd | null;
    skip?: string[];
    /**
     * When the change has Python files: whether Python really read their imports, and the files
     * it couldn't (syntax newer than that Python, or too large to read).
     */
    onImports?: (checked: boolean, unread: string[]) => void;
    /** Whether the look for files still on a pattern the change removed really ran (git's diff can fail or be too large). */
    onPatterns?: (checked: boolean) => void;
    /** Whether the look for new caches and binary files ran (git's lists of the change can fail). */
    onStray?: (checked: boolean) => void;
    /** Where the Python comes from when `python` isn't given (for tests; the process-wide lookup otherwise). */
    pythons?: { get(): Promise<PythonCmd | null>; forget(): void };
  } = {},
): Promise<HygieneFinding[]> {
  const skip = (p: string) => (opts.skip ?? ['.team/']).some((s) => p.startsWith(s));
  // Renames are found the same way everywhere: a file only moved (`git mv`) is neither a new
  // binary file nor new code, and its imports are compared with where it came from. Past
  // RENAME_LIMIT files git skips the inexact renames and says so; the pattern look then says it
  // couldn't run rather than "none found".
  const renames = ['-M', `-l${RENAME_LIMIT}`];
  const names = await git(repo, ['diff', ...renames, '--name-status', '-z', base, head], { allowFail: true });
  if (names.code !== 0) {
    // Nothing could be looked at: never "none found".
    opts.onStray?.(false);
    opts.onPatterns?.(false);
    return [];
  }
  const parts = names.stdout.split('\0').filter(Boolean);
  // `-z` name-status: a status, then one path, or two (from, to) for a rename or copy.
  const changed: { status: string; path: string; from?: string }[] = [];
  for (let i = 0; i < parts.length; ) {
    const st = parts[i];
    if (/^[RC]/.test(st)) {
      if (i + 2 < parts.length && !skip(parts[i + 2])) changed.push({ status: st[0], path: parts[i + 2], from: parts[i + 1] });
      i += 3;
    } else {
      if (i + 1 < parts.length && !skip(parts[i + 1])) changed.push({ status: st, path: parts[i + 1] });
      i += 2;
    }
  }
  const findings: HygieneFinding[] = [];

  // Files the change adds that a tool made, or that are binary: the text diff a review reads shows
  // them as one line, if at all.
  const numstat = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', '--diff-filter=A', base, head], { allowFail: true });
  // Without it, a new binary file can't be told apart: the caches (known by name) are still found.
  opts.onStray?.(numstat.code === 0);
  const binary = new Set(
    numstat.stdout
      .split('\0')
      .map((l) => /^-\t-\t([\s\S]+)$/.exec(l)?.[1])
      .filter((p): p is string => !!p),
  );
  const caches: HygieneFinding[] = [];
  const binaries: HygieneFinding[] = [];
  for (const c of changed) {
    if (c.status !== 'A') continue;
    const cache = CACHE_FILES.find(([re]) => re.test(c.path))?.[1];
    if (cache) caches.push({ kind: 'stray-file', file: c.path, line: null, text: `\`${c.path}\` is a cache a tool wrote (${cache}), not part of the work: delete it from the change.` });
    // Binary to git: an image or font the job needs, or a file the project marks `-diff`, is too.
    else if (binary.has(c.path)) binaries.push({ kind: 'binary-file', file: c.path, line: null, text: `\`${c.path}\` is a new binary file in the change. If a command made it (a cache or build output), delete it; if the job needs it, say why in "concerns".` });
  }
  // Caches first: they are never the work. A long list ends with how many more there are.
  const stray = [...caches, ...binaries];
  const shown = stray.slice(0, 4);
  if (stray.length > 4) shown[3] = { ...shown[3], text: `${shown[3].text} (And ${stray.length - 4} more new cache or binary file${stray.length - 4 === 1 ? '' : 's'}.)` };
  findings.push(...shown);

  // Python imports: compare each changed file with how it was.
  const py = changed.filter((c) => c.status !== 'D' && c.path.endsWith('.py'));
  const after: Record<string, string> = {};
  const before: Record<string, string> = {};
  for (const c of py.slice(0, 200)) {
    const now = await show(repo, head, c.path);
    if (now === null) continue;
    after[c.path] = now;
    const was = c.status === 'A' ? null : await show(repo, base, c.from ?? c.path);
    if (was !== null) before[c.path] = was;
  }
  const lookup = opts.pythons ?? pythons;
  const python = opts.python === undefined ? await lookup.get() : typeof opts.python === 'string' ? { cmd: opts.python, args: [] } : opts.python;
  const [now, was] = await Promise.all([pythonFindings(after, python), pythonFindings(before, python)]);
  // The Python found earlier couldn't start: it may be gone, so the next look finds one again.
  if (opts.python === undefined && (now.broken || was.broken)) lookup.forget();
  // Checked only when Python read both sides. A file is unread when its new version wasn't read,
  // or its starting version wasn't (then old findings would look new): past the first 200 files,
  // too large, or Python couldn't parse it.
  const nowF = now.files;
  const wasF = was.files;
  const read = nowF !== null && wasF !== null;
  const status = new Map(py.map((c) => [c.path, c.status]));
  const readable = (p: string) => !!nowF && Array.isArray(nowF[p]) && (status.get(p) === 'A' || (!!wasF && Array.isArray(wasF[p])));
  if (py.length) opts.onImports?.(read, read ? py.map((c) => c.path).filter((p) => !readable(p)) : []);
  for (const [path, list] of read ? Object.entries(nowF) : []) {
    if (!Array.isArray(list) || !readable(path)) continue;
    const old = new Set((wasF?.[path] ?? []).map((f) => `${f.kind}:${f.name}`));
    for (const f of list) {
      if (old.has(`${f.kind}:${f.name}`)) continue;
      findings.push({
        kind: f.kind,
        file: path,
        line: f.line,
        text:
          f.kind === 'unused-import'
            ? f.replacedAt
              ? `${path}:${f.line} imports \`${f.name}\`, but line ${f.replacedAt} imports it again before it is used, so the first import is dead.`
              : `${path}:${f.line} imports \`${f.name}\` but never uses it.`
            : f.name.startsWith('from ')
              ? `${path}:${f.line} imports \`${f.name}\` again; line ${f.first} already does, so they can be one import.`
              : `${path}:${f.line} imports \`${f.name}\` a second time.`,
      });
    }
  }

  // Lines the change removed as an old pattern (imports) that other files still have. No path
  // list: every modified or renamed file is read, however many there are (`MR`, with renames found:
  // a file moved and edited keeps its removals; added and deleted files, and type changes, have no
  // pattern to compare, and a deleted vendored file could make the diff huge). The person's diff
  // settings (an external tool, colour, other prefixes, textconv) are turned off, and the paths
  // Orchez writes are left out here.
  // The same rename detection as above, with its own limit instead of the person's
  // diff.renameLimit: past it git shows renames as deleted and added and says so on stderr,
  // and the look counts as one that didn't run.
  const diff = await git(repo, ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-color', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', ...renames, '-U0', '--diff-filter=MR', base, head], { allowFail: true });
  // The files the change really adds, with the same rename detection: a file only moved
  // (`git mv`) is not new, and must not count as one that took up the old pattern.
  const fresh = await git(repo, ['diff', ...renames, '--name-only', '-z', '--diff-filter=A', base, head], { allowFail: true });
  // A failed diff or list, one cut short at git()'s limit, or renames git gave up on: didn't
  // look, so say so instead of "none found".
  let patternsChecked = diff.code === 0 && fresh.code === 0 && !/rename detection was skipped/.test(diff.stderr + fresh.stderr);
  const removed = new Map<string, Set<string>>();
  const added = new Set<string>();
  // Where a renamed file was, to read how it started.
  const source = new Map<string, string>();
  let file = '';
  let from = '';
  let header = false;
  for (const line of patternsChecked ? diff.stdout.split('\n') : []) {
    // `---`/`+++` are headers only between `diff --git` and the first hunk: an added line "++ x" shows as "+++ x".
    if (line.startsWith('diff --git ')) {
      header = true;
      file = '';
      from = '';
      continue;
    }
    if (header) {
      // A side that isn't there (/dev/null) has no lines of a file to compare.
      if (line.startsWith('--- ')) from = line === '--- /dev/null' ? '' : diffPath(line.slice(4));
      else if (line.startsWith('+++ ')) {
        file = line === '+++ /dev/null' ? '' : diffPath(line.slice(4));
        if (file && from) source.set(file, from);
      } else if (line.startsWith('@@')) header = false;
      continue;
    }
    if (line.startsWith('@@') || !file || skip(file)) continue;
    if (line.startsWith('+')) added.add(bare(line.slice(1)));
    else if (line.startsWith('-')) {
      const text = bare(line.slice(1));
      // A plain `import sys` that went is tidying up; `from x import y` replaced by something else is a pattern.
      if (text.length >= 10 && IMPORT_LINE.test(text) && !/^import\s+[\w.]+(\s+as\s+\w+)?$/.test(text)) {
        if (!removed.has(text)) removed.set(text, new Set());
        removed.get(text)!.add(file);
      }
    }
  }
  const heads = new Map<string, string>();
  const headOf = async (f: string) => {
    if (!heads.has(f)) heads.set(f, (await show(repo, head, f)) ?? '');
    return heads.get(f)!;
  };
  const addedFiles = new Set(patternsChecked ? fresh.stdout.split('\0').filter(Boolean) : []);
  const bases = new Map<string, string | null>();
  const baseOf = async (f: string) => {
    if (!bases.has(f)) bases.set(f, await show(repo, base, source.get(f) ?? f));
    return bases.get(f)!;
  };
  for (const [text, from] of removed) {
    // Only where the module is gone from a file is it an old pattern: `from typing import Optional`
    // folded into `from typing import Literal, Optional` is the same pattern, tidied.
    const mod = moduleOf(text);
    const gone: string[] = [];
    for (const f of from) if (!mod || !importsModule(await headOf(f), mod)) gone.push(f);
    if (!gone.length) continue;
    // `-z`: path, line and text split by NUL, whatever the path holds; --no-column whatever grep.column says.
    const grep = await git(repo, ['-c', 'core.quotePath=false', 'grep', '--no-color', '--no-column', '-n', '-z', '-F', '-I', '-e', text, head], { allowFail: true });
    // 1 is no hits; anything else, or output cut short at git()'s limit, is a look that didn't run.
    if (grep.code !== 0 && (grep.code !== 1 || grep.stdout || grep.stderr.trim())) {
      patternsChecked = false;
      continue;
    }
    const all = grepHits(grep.stdout, head).filter((h) => bare(h.text) === text && !skip(h.file));
    // Moved, not removed: the change wrote it again (in a file it changed or adds, as a refactor
    // that splits a module does) and the files it came from no longer use what it imports. When
    // they still do, the import was replaced, and every file on the old one is a leftover,
    // a file the change adds included.
    // A Python import over several lines counts with all its names, from the file it was in.
    let statement = text;
    for (const f of gone) if (statement === text) statement = wholeImport(text, await baseOf(f));
    const names = importedNames(statement);
    const movedOut = async () => {
      for (const f of gone) {
        const now = withoutComments(f, await headOf(f));
        if (names.some((n) => new RegExp(`(^|[^\\w$])${n.replace(/\$/g, '\\$')}([^\\w$]|$)`, 'm').test(now))) return false;
      }
      return true;
    };
    if ((added.has(text) || all.some((h) => addedFiles.has(h.file))) && (!names.length || (await movedOut()))) continue;
    // Code in the same language; a README showing an example is not code on the old pattern.
    const hits = all.filter((h) => gone.some((f) => extOf(f) === extOf(h.file)));
    for (const h of hits.slice(0, 3)) {
      const where = gone.slice(0, 2).join(', ');
      findings.push({ kind: 'leftover', file: h.file, line: h.line, text: `${h.file}:${h.line} still has \`${text}\`, which this change removed from ${where}${gone.length > 2 ? ` and ${gone.length - 2} more` : ''}.` });
    }
  }
  opts.onPatterns?.(patternsChecked);
  return findings.slice(0, MAX_FINDINGS);
}

/** What the second look found, and what it really looked at (for secondLookBriefing and the report). */
export interface SecondLook {
  findings: HygieneFinding[];
  /** Undefined when the change has no Python files, or the look failed before it got to them. */
  importsChecked?: boolean;
  importsUnread: string[];
  patternsChecked: boolean;
  strayChecked: boolean;
}

/**
 * diffHygiene with what it looked at. A look that throws part way counts for nothing, so
 * nothing it said before is taken as checked.
 */
export async function runSecondLook(repo: string, base: string, head: string, opts: Omit<Parameters<typeof diffHygiene>[3], 'onImports' | 'onPatterns' | 'onStray'> = {}): Promise<SecondLook> {
  const look: SecondLook = { findings: [], importsUnread: [], patternsChecked: true, strayChecked: true };
  try {
    look.findings = await diffHygiene(repo, base, head, {
      ...opts,
      onImports: (ok, unread) => {
        look.importsChecked = ok;
        look.importsUnread = unread;
      },
      onPatterns: (ok) => (look.patternsChecked = ok),
      onStray: (ok) => (look.strayChecked = ok),
    });
    return look;
  } catch {
    return { findings: [], importsUnread: [], patternsChecked: false, strayChecked: false };
  }
}

/** The second look, for a review or a check of code: Orchez's findings, and what only reading can find. */
export function secondLookBriefing(
  findings: HygieneFinding[],
  role: 'review' | 'check',
  opts: {
    /** Python imports: true when read, false when Python was missing or failed, undefined when the change has no Python files. */
    importsChecked?: boolean;
    importsUnread?: string[];
    /** False when the look for files still on a removed pattern couldn't run. */
    patternsChecked?: boolean;
    /** False when the look for new caches and binary files couldn't run (with patterns false too: nothing ran). */
    strayChecked?: boolean;
  } = {},
): string {
  const lines = ['## A second look at maintainability'];
  // Git couldn't even list the change (or the look failed): nothing was looked at.
  const nothing = opts.strayChecked === false && opts.patternsChecked === false && opts.importsChecked !== true;
  const unread = opts.importsChecked === true ? (opts.importsUnread ?? []) : [];
  const n = unread.length;
  // What Orchez couldn't look at, so a quiet second look never reads as "all clear".
  const gaps: string[] = [];
  if (nothing) gaps.push('Orchez couldn’t run its second look here, so read the change yourself for unused or doubled imports, files still on a pattern it removed, and caches or binary files it adds.');
  else if (opts.importsChecked === false) gaps.push('Orchez couldn’t check Python imports here (Python 3.8 or newer is missing here, or it failed), so read for unused or doubled imports yourself.');
  else if (opts.importsChecked === undefined) gaps.push('Orchez reads imports in Python files only, so check the imports in the files this change touches yourself.');
  if (n && !nothing) gaps.push(`Orchez couldn’t read the imports in ${n} changed Python file${n === 1 ? '' : 's'} (${unread.slice(0, 5).join(', ')}${n > 5 ? ` and ${n - 5} more` : ''}), so read ${n === 1 ? 'it' : 'those'} for unused or doubled imports yourself.`);
  if (!nothing && opts.strayChecked === false) gaps.push('Orchez couldn’t tell whether the change adds binary files (git’s list of them failed), so look at the new files yourself.');
  if (!nothing && opts.patternsChecked === false) gaps.push('Orchez couldn’t look for files still on a pattern the change removed (git failed, or its output was too large), so look for them yourself.');
  if (findings.length) {
    lines.push('Orchez compared the change with the starting code and found:', ...findings.map((f) => `- ${f.text}`));
    lines.push(
      role === 'review' ? 'Ask for each of these to be fixed, unless changing it would break something or the job rules it out (then say why in "concerns").' : 'Fix each of these, unless changing it would break something or the job rules it out (then say why in "concerns").',
      // S0-Q4-r1 kept an example on the removed import as "outside rich/"; the blind review counted it.
      'A file being an example, a test or outside the main package is not a reason to leave it on a pattern the change removes.',
    );
  } else if (!nothing) {
    // Only what was really looked at is "none found". The leftover check is never on that list:
    // it is a guess from the diff (a moved import, a pattern spread over lines), and its silence
    // is no guarantee.
    const none = [
      ...(opts.importsChecked === true && !n ? ['no unused or doubled imports'] : []),
      opts.strayChecked === false ? 'no stray cache' : 'no stray cache or binary file',
      ...(opts.importsChecked === true && n ? ['no unused or doubled imports in the Python files it could read'] : []),
    ];
    lines.push(`Orchez found ${none.length === 1 ? none[0] : `${none.slice(0, -1).join(', ')}${none.length > 2 ? ',' : ''} and ${none.at(-1)}`}.`);
    if (opts.patternsChecked !== false) lines.push('Orchez’s leftover check flagged nothing; it can miss cases, so look for code still on the old pattern yourself.');
  }
  lines.push(...gaps);
  lines.push(
    'Also read for what a tool can’t find, and treat it like a failing test:',
    '- a sentence in the docs, README, docstrings or comments that the change makes false (search them for the names it touches);',
    '- other places that still do things the old way, when the change replaces a pattern;',
    '- code the change duplicates instead of reusing, and tests that can’t fail when the change is undone.',
  );
  return lines.join('\n');
}
