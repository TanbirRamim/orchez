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

/** A line without its indentation and a trailing comment (`# pragma: no cover`, `// eslint-disable-line`). */
const bare = (line: string) => line.replace(/\s+(#|\/\/).*$/, '').trim();

const extOf = (p: string) => /\.([A-Za-z0-9]+)$/.exec(p)?.[1].toLowerCase() ?? '';

/** Lines that are imports, in Python or JavaScript/TypeScript. */
const IMPORT_LINE = /^(?:from\s+[\w.]+\s+import\s+.+|import\s+[\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*|import\s+.+\s+from\s+['"][^'"]+['"];?|(?:const|let|var)\s+.+=\s*require\(['"][^'"]+['"]\);?)$/;

/** Finds imports bound but never used, and names imported twice, in each file given (Python's own parser; no code runs). */
const PY_SCRIPT = String.raw`
import ast, json, re, sys
out = {}
for path, src in json.load(sys.stdin).items():
    res = []
    try:
        tree = ast.parse(src)
    except (SyntaxError, ValueError):
        # Not Python this interpreter can read (newer syntax): unread, not clean.
        out[path] = None
        continue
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
    out[path] = res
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
  const env: NodeJS.ProcessEnv = { PYTHONDONTWRITEBYTECODE: '1' };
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
 * The newest Python 3.8 or newer that really runs (the script reads string constants as
 * ast.Constant, which 3.7 and older don't give). On POSIX a versioned python3.x comes before
 * python3, which on macOS is the Command Line Tools' 3.9 and can't parse newer syntax. On Windows
 * `python3` is often the Microsoft Store's placeholder, so the py launcher (which picks the newest)
 * and `python` come first. `which` and `run` are for tests.
 */
export async function findPython(platform: NodeJS.Platform = process.platform, deps: { which: (cmd: string) => string | null; run: (o: { cmd: string; args: string[]; timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<ProcessResult> } = { which, run: runProcess }): Promise<PythonCmd | null> {
  const candidates: PythonCmd[] =
    platform === 'win32'
      ? [{ cmd: 'py', args: ['-3'] }, { cmd: 'python', args: [] }, { cmd: 'python3', args: [] }]
      : [...[15, 14, 13, 12, 11, 10].map((m) => ({ cmd: `python3.${m}`, args: [] })), { cmd: 'python3', args: [] }];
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
 * A Python lookup that keeps only a hit: a daemon that started before Python was installed, or
 * whose first probe was too slow, looks again next time. `forget` drops a Python that stopped
 * working (uninstalled or upgraded away). Concurrent callers share one probe.
 */
export function pythonLookup(find: () => Promise<PythonCmd | null>): { get(): Promise<PythonCmd | null>; forget(): void } {
  let found: Promise<PythonCmd | null> | undefined;
  return {
    get() {
      if (found) return found;
      const look = find().catch(() => null);
      found = look;
      void look.then((py) => {
        if (!py && found === look) found = undefined;
      });
      return look;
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

/**
 * What Python found in each file (null for a file it couldn't parse), or null when the check
 * didn't run: no Python, a failure, a timeout, or an answer that isn't one.
 */
async function pythonFindings(files: Record<string, string>, python: PythonCmd | null): Promise<Record<string, PyFinding[] | null> | null> {
  if (!Object.keys(files).length) return {};
  if (!python) return null;
  const r = await runProcess({ cmd: python.cmd, args: [...python.args, '-I', '-S', '-c', PY_RUN], stdin: `${JSON.stringify(PY_SCRIPT)}\n${JSON.stringify(files)}`, timeoutMs: 60_000, env: pythonEnv() }).catch(() => null);
  if (r?.code !== 0 || r.aborted) return null;
  try {
    const out: unknown = JSON.parse(r.stdout);
    return out && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, PyFinding[] | null>) : null;
  } catch {
    return null;
  }
}

async function show(repo: string, ref: string, path: string): Promise<string | null> {
  const r = await git(repo, ['show', `${ref}:${path}`], { allowFail: true });
  return r.code === 0 && r.stdout.length < 1_000_000 ? r.stdout : null;
}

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
  } = {},
): Promise<HygieneFinding[]> {
  const skip = (p: string) => (opts.skip ?? ['.team/']).some((s) => p.startsWith(s));
  const names = await git(repo, ['diff', '--no-renames', '--name-status', '-z', base, head], { allowFail: true });
  if (names.code !== 0) return [];
  const parts = names.stdout.split('\0').filter(Boolean);
  const changed: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (!skip(parts[i + 1])) changed.push({ status: parts[i], path: parts[i + 1] });
  const findings: HygieneFinding[] = [];

  // Files the change adds that a tool made, or that are binary: the text diff a review reads shows
  // them as one line, if at all.
  const numstat = await git(repo, ['diff', '--no-renames', '--numstat', '-z', '--diff-filter=A', base, head], { allowFail: true });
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
    const was = c.status === 'A' ? null : await show(repo, base, c.path);
    if (was !== null) before[c.path] = was;
  }
  const python = opts.python === undefined ? await hygienePython() : typeof opts.python === 'string' ? { cmd: opts.python, args: [] } : opts.python;
  const [nowF, wasF] = await Promise.all([pythonFindings(after, python), pythonFindings(before, python)]);
  // The Python found earlier failed: it may be gone, so the next look finds one again.
  if (opts.python === undefined && python && (nowF === null || wasF === null)) pythons.forget();
  // Checked only when Python read both sides: without the starting code's findings, old ones would look new.
  const read = nowF !== null && wasF !== null;
  if (py.length) opts.onImports?.(read, read ? py.map((c) => c.path).filter((p) => !Array.isArray(nowF[p])) : []);
  for (const [path, list] of read ? Object.entries(nowF) : []) {
    if (!Array.isArray(list)) continue;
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

  // Lines the change removed as an old pattern (imports) that other files still have.
  // Capped by length, not count: Windows takes at most 32,767 characters on a command line.
  const paths: string[] = [];
  let length = 0;
  for (const c of changed) {
    if (c.status === 'A') continue;
    length += c.path.length + 3;
    if (paths.length >= 500 || length > 20_000) break;
    paths.push(c.path);
  }
  const diff = await git(repo, ['diff', '--no-renames', '-U0', base, head, '--', ...paths], { allowFail: true });
  const removed = new Map<string, Set<string>>();
  const added = new Set<string>();
  let file = '';
  for (const line of diff.stdout.split('\n')) {
    if (line.startsWith('--- ')) continue;
    if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '');
      continue;
    }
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
  for (const [text, from] of removed) {
    // Moved, not removed: the change wrote it again somewhere.
    if (added.has(text)) continue;
    // Only where the module is gone from a file is it an old pattern: `from typing import Optional`
    // folded into `from typing import Literal, Optional` is the same pattern, tidied.
    const mod = moduleOf(text);
    const gone: string[] = [];
    for (const f of from) if (!mod || !importsModule(await headOf(f), mod)) gone.push(f);
    if (!gone.length) continue;
    const grep = await git(repo, ['grep', '-n', '-F', '-I', '-e', text, head], { allowFail: true });
    const hits = grep.stdout
      .split('\n')
      .map((l) => /^[^:]+:([^:]+):(\d+):(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m && bare(m[3]) === text && !skip(m[1]))
      // Code in the same language; a README showing an example is not code on the old pattern.
      .filter((m) => gone.some((f) => extOf(f) === extOf(m[1])));
    for (const m of hits.slice(0, 3)) {
      const where = gone.slice(0, 2).join(', ');
      findings.push({ kind: 'leftover', file: m[1], line: Number(m[2]), text: `${m[1]}:${m[2]} still has \`${text}\`, which this change removed from ${where}${gone.length > 2 ? ` and ${gone.length - 2} more` : ''}.` });
    }
  }
  return findings.slice(0, MAX_FINDINGS);
}

/** The second look, for a review or a check of code: Orchez's findings, and what only reading can find. */
export function secondLookBriefing(findings: HygieneFinding[], role: 'review' | 'check', opts: { importsChecked?: boolean; importsUnread?: string[] } = {}): string {
  const lines = ['## A second look at maintainability'];
  const unread = opts.importsChecked === false ? [] : (opts.importsUnread ?? []);
  const unreadLine = unread.length
    ? `Orchez couldn’t read the imports in ${unread.length} changed Python file${unread.length === 1 ? '' : 's'} (${unread.slice(0, 5).join(', ')}${unread.length > 5 ? ` and ${unread.length - 5} more` : ''}): its Python can’t parse ${unread.length === 1 ? 'it' : 'them'}, or ${unread.length === 1 ? 'it is' : 'they are'} too large. Read ${unread.length === 1 ? 'it' : 'those'} for unused or doubled imports yourself.`
    : null;
  if (findings.length) {
    lines.push('Orchez compared the change with the starting code and found:', ...findings.map((f) => `- ${f.text}`));
    lines.push(
      role === 'review' ? 'Ask for each of these to be fixed, unless changing it would break something or the job rules it out (then say why in "concerns").' : 'Fix each of these, unless changing it would break something or the job rules it out (then say why in "concerns").',
      // S0-Q4-r1 kept an example on the removed import as "outside rich/"; the blind review counted it.
      'A file being an example, a test or outside the main package is not a reason to leave it on a pattern the change removes.',
    );
    if (opts.importsChecked === false) lines.push('Orchez couldn’t check Python imports here (no working Python 3.8 or newer), so read for unused or doubled imports yourself.');
    if (unreadLine) lines.push(unreadLine);
  } else if (opts.importsChecked === false) {
    lines.push('Orchez found no stray cache or binary file and no file still on a pattern the change removed. It couldn’t check Python imports here (no working Python 3.8 or newer), so read for unused or doubled imports yourself.');
  } else if (unreadLine) {
    lines.push('Orchez found no stray cache or binary file, no file still on a pattern the change removed, and no unused or doubled imports in the Python files it could read.', unreadLine);
  } else {
    lines.push('Orchez found no unused or doubled imports, no stray cache or binary file, and no file still on a pattern the change removed.');
  }
  lines.push(
    'Also read for what a tool can’t find, and treat it like a failing test:',
    '- a sentence in the docs, README, docstrings or comments that the change makes false (search them for the names it touches);',
    '- other places that still do things the old way, when the change replaces a pattern;',
    '- code the change duplicates instead of reusing, and tests that can’t fail when the change is undone.',
  );
  return lines.join('\n');
}
