import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  ProjectError,
  Workspace,
  cloneProject,
  detectTestCommand,
  envExcludes,
  expandPath,
  fileTree,
  findEnvs,
  git,
  handBackName,
  handBackProject,
  handBackSteps,
  inspectProject,
  linkEnvs,
  projectChanges,
  projectFileDiff,
  projectOverview,
  projectRef,
  projectRules,
  shellPath,
  inFolder,
  type ProjectInfo,
  type Run,
} from '../src/index.ts';

// The native realpath, as Orchez uses: on Windows the plain one keeps 8.3 short names
// (C:\Users\RUNNER~1), and Orchez names a project by its real, long name.
const TMP = realpathSync.native(tmpdir());
const roots = [TMP];

/** A small git repository with one commit, in its own temp folder. */
async function repo(files: Record<string, string> = { 'README.md': '# Demo\n\nA demo project.\n', 'src/app.py': 'print("hi")\n', 'tests/test_app.py': 'def test_ok():\n    assert True\n' }) {
  const dir = realpathSync.native(mkdtempSync(join(TMP, 'oz-proj-')));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  await git(dir, ['init', '-q', '-b', 'trunk']);
  await git(dir, ['config', 'user.name', 'Pat Person']);
  await git(dir, ['config', 'user.email', 'pat@example.com']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'first']);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const rejects = async (p: Promise<unknown>, re: RegExp) => {
  await assert.rejects(p, (err: Error) => {
    assert.ok(err instanceof ProjectError, `${err.name}: ${err.message}`);
    assert.match(err.message, re);
    return true;
  });
};

/** A run as handBackProject sees it, with the team's copy cloned and one change merged into main. */
async function runFor(info: ProjectInfo, change: (main: string) => void | Promise<void>): Promise<Run> {
  const root = realpathSync.native(mkdtempSync(join(TMP, 'oz-run-')));
  const project = projectRef(info);
  const ws = new Workspace(root);
  await ws.initFrom((r) => cloneProject(project, r), envExcludes(project));
  await change(ws.repo);
  await git(ws.repo, ['add', '-A']);
  await git(ws.repo, ['commit', '-q', '--allow-empty', '-m', 'team work']);
  return {
    id: 'rtest123',
    title: 'Fix the greeting',
    task: 'Fix the greeting',
    status: 'done',
    providerId: 'mock',
    model: null,
    workspace: root,
    settings: {} as Run['settings'],
    turnsUsed: 0,
    statusNote: null,
    createdAt: 0,
    updatedAt: 0,
    owner: null,
    heartbeatAt: null,
    tested: null,
    notes: null,
    project,
    acceptance: [],
  };
}

test('a clean repository is inspected: commit, branch, files, tests and dependencies', async () => {
  const r = await repo({ 'README.md': '# x\n', 'pyproject.toml': '[tool.pytest.ini_options]\n', 'tests/test_a.py': 'def test_a(): pass\n', '.gitignore': '.venv\nnode_modules\n' });
  try {
    mkdirSync(join(r.dir, '.venv', 'bin'), { recursive: true });
    writeFileSync(join(r.dir, '.venv', 'pyvenv.cfg'), 'home = /usr/bin\n');
    mkdirSync(join(r.dir, 'node_modules', 'left-pad'), { recursive: true });
    const info = await inspectProject(r.dir, { roots });
    assert.equal(info.root, r.dir);
    assert.equal(info.branch, 'trunk');
    assert.match(info.head, /^[0-9a-f]{40}$/);
    assert.equal(info.files, 4);
    assert.equal(info.subdir, null);
    assert.equal(info.testCommand, '.venv/bin/python -m pytest');
    assert.deepEqual(info.envs.map((e) => `${e.name}:${e.kind}`), ['.venv:python', 'node_modules:node']);
    assert.deepEqual(info.warnings, []);
  } finally {
    r.done();
  }
});

test('a dirty repository is refused and says what to do; untracked files only warn', async () => {
  const r = await repo();
  try {
    writeFileSync(join(r.dir, 'new.txt'), 'scratch\n');
    const info = await inspectProject(r.dir, { roots });
    assert.equal(info.untracked, 1);
    assert.match(info.warnings.join(' '), /1 untracked file isn’t included/);
    writeFileSync(join(r.dir, 'src/app.py'), 'print("changed")\n');
    await rejects(inspectProject(r.dir, { roots }), /uncommitted changes \(src\/app\.py\)[\s\S]*commit them or put them aside with "git stash"/);
    // Staged counts too.
    await git(r.dir, ['add', 'src/app.py']);
    await rejects(inspectProject(r.dir, { roots }), /uncommitted changes/);
  } finally {
    r.done();
  }
});

test('a folder that is not a git repository is refused, with the commands to make it one', async () => {
  const dir = realpathSync.native(mkdtempSync(join(TMP, 'oz-plain-')));
  try {
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    const steps = process.platform === 'win32' ? /isn't a git repository[\s\S]*git -C '.+' init; git -C '.+' add -A; git -C '.+' commit -m "Start"/ : /isn't a git repository[\s\S]*cd .+ && git init && git add -A && git commit -m "Start"/;
    await rejects(inspectProject(dir, { roots }), steps);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing folders, files, empty and bare repositories, and half-done merges are refused', async () => {
  await rejects(inspectProject(join(TMP, 'oz-does-not-exist-xyz'), { roots }), /There's no folder at/);
  const r = await repo();
  try {
    await rejects(inspectProject(join(r.dir, 'README.md'), { roots }), /is a file/);
    const empty = realpathSync.native(mkdtempSync(join(TMP, 'oz-empty-')));
    await git(empty, ['init', '-q']);
    await rejects(inspectProject(empty, { roots }), /has no commits yet/);
    rmSync(empty, { recursive: true, force: true });
    const bare = realpathSync.native(mkdtempSync(join(TMP, 'oz-bare-')));
    await git(bare, ['init', '-q', '--bare']);
    await rejects(inspectProject(bare, { roots }), /bare repository/);
    rmSync(bare, { recursive: true, force: true });
    const gitDir = (await git(r.dir, ['rev-parse', '--git-dir'])).stdout.trim();
    writeFileSync(join(r.dir, gitDir, 'MERGE_HEAD'), (await git(r.dir, ['rev-parse', 'HEAD'])).stdout);
    await rejects(inspectProject(r.dir, { roots }), /in the middle of a merge/);
  } finally {
    r.done();
  }
});

test('only folders inside the allowed place, never the place itself or Orchez’s own data', async () => {
  const r = await repo();
  try {
    // Outside the home folder (the default). On Windows the temp folder is inside it.
    if (!TMP.toLowerCase().startsWith(realpathSync.native(homedir()).toLowerCase() + sep)) await rejects(inspectProject(r.dir), /only opens projects inside your home folder/);
    await rejects(inspectProject('/', { roots: [homedir()] }), /only opens projects inside your home folder/);
    await rejects(inspectProject(r.dir, { roots: [join(TMP, 'oz-somewhere-else')] }), /only opens projects inside/);
    await rejects(inspectProject(TMP, { roots }), /not .*/);
    await rejects(inspectProject(r.dir, { roots, forbidden: [r.dir] }), /part of Orchez's own data/);
    // A relative path needs a base; ~ is the home folder.
    await rejects(inspectProject('some/folder', { roots }), /full path/);
    assert.equal(expandPath('~/x'), join(homedir(), 'x'));
    assert.equal(expandPath('x', '/base'), resolve('/base', 'x'));
  } finally {
    r.done();
  }
});

/** The 8.3 short name Windows has for a path, or the path itself where the volume keeps none. */
function shortName(p: string): string {
  const out = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], { windowsVerbatimArguments: true, encoding: 'utf8' });
  return out.stdout.trim() || p;
}

test('the allowed place and the project match in any spelling: a link, other case, forward slashes, a Windows short name', async () => {
  const r = await repo();
  const links = realpathSync.native(mkdtempSync(join(TMP, 'oz-spell-')));
  // A folder whose name starts with two dots is inside, not above.
  const dots = await repo();
  const dotted = join(TMP, `..oz-dots-${Math.random().toString(36).slice(2)}`);
  try {
    symlinkSync(TMP, join(links, 'tmp-link'), 'junction');
    const spellings = [join(links, 'tmp-link'), tmpdir()];
    if (process.platform === 'win32') spellings.push(TMP.toUpperCase(), TMP.replace(/\\/g, '/'), shortName(TMP));
    for (const place of spellings) {
      const info = await inspectProject(r.dir, { roots: [place] });
      assert.equal(info.root, r.dir, place);
      assert.equal(info.subdir, null, place);
      // The place itself is still not a project, and Orchez's data is still found in it.
      await rejects(inspectProject(TMP, { roots: [place] }), /Pick the project's own folder/);
      await rejects(inspectProject(r.dir, { roots: [place], forbidden: [join(place, r.dir.slice(TMP.length + 1))] }), /part of Orchez's own data/);
    }
    if (process.platform === 'win32') {
      // Picked by its short name, or with forward slashes: the same project, named by its real name.
      for (const picked of [shortName(r.dir), r.dir.replace(/\\/g, '/'), r.dir.toUpperCase()]) {
        const info = await inspectProject(picked, { roots });
        assert.equal(info.root, r.dir, picked);
        assert.equal(info.subdir, null, picked);
      }
    }
    // Messages name places from the home folder, whichever way the two are spelled.
    const home = realpathSync.native(homedir());
    if (r.dir.toLowerCase().startsWith(home.toLowerCase() + sep)) {
      await assert.rejects(inspectProject(r.dir, { roots: [join(tmpdir(), 'oz-elsewhere')] }), (err: Error) => {
        assert.ok(err.message.includes(`inside ~${sep}`) && err.message.includes(`and ~${sep}`), err.message);
        return true;
      });
    }
    renameSync(dots.dir, dotted);
    assert.equal((await inspectProject(dotted, { roots })).root, dotted);
  } finally {
    r.done();
    dots.done();
    rmSync(dotted, { recursive: true, force: true });
    rmSync(links, { recursive: true, force: true });
  }
});

test('an allowed place does not stretch to a folder whose name only starts the same, or (off Windows) differs in case', async () => {
  const r = await repo();
  const root = r.dir + '-root';
  const sibling = await repo();
  const prefixed = root + '2';
  try {
    mkdirSync(root);
    renameSync(sibling.dir, prefixed); // <root>2 is a repository next to <root>, not in it
    await rejects(inspectProject(prefixed, { roots: [root] }), /only opens projects inside/);
    if (process.platform === 'linux') {
      // Linux folders are case-sensitive: <ROOT> is another folder, and nothing in it is allowed.
      const upper = join(dirname(root), basename(root).toUpperCase());
      mkdirSync(upper);
      renameSync(r.dir, join(upper, 'p'));
      await rejects(inspectProject(join(upper, 'p'), { roots: [root] }), /only opens projects inside/);
    }
  } finally {
    r.done();
    sibling.done();
    for (const d of [root, prefixed, join(dirname(root), basename(root).toUpperCase())]) rmSync(d, { recursive: true, force: true });
  }
});

test('a link to a project is followed once, to the real folder; a subfolder means its repository', async () => {
  const r = await repo();
  const links = realpathSync.native(mkdtempSync(join(TMP, 'oz-links-')));
  try {
    symlinkSync(r.dir, join(links, 'proj'));
    const info = await inspectProject(join(links, 'proj'), { roots });
    assert.equal(info.root, r.dir);
    const sub = await inspectProject(join(r.dir, 'src'), { roots });
    assert.equal(sub.root, r.dir);
    assert.equal(sub.subdir, 'src');
    assert.match(sub.warnings.join(' '), /focus on src/);
    // A link that leads out of the allowed place is refused by where it leads.
    const outside = realpathSync.native(mkdtempSync(join(TMP, 'oz-outside-')));
    symlinkSync(outside, join(r.dir, 'escape'));
    await rejects(inspectProject(join(r.dir, 'escape'), { roots: [r.dir] }), /only opens projects inside/);
    rmSync(outside, { recursive: true, force: true });
  } finally {
    r.done();
    rmSync(links, { recursive: true, force: true });
  }
});

test('a huge repository is refused before anything is copied; a big one gets a warning', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 12; i++) files[`f${i}.txt`] = `${i}\n`;
  const r = await repo(files);
  try {
    await rejects(inspectProject(r.dir, { roots, maxFiles: 10 }), /too big for Orchez: 12 files, and the limit is 10/);
    const info = await inspectProject(r.dir, { roots, bigFiles: 5 });
    assert.match(info.warnings.join(' '), /A big project \(12 files\)/);
  } finally {
    r.done();
  }
});

test('submodules are named in a warning and stay empty in the team’s copy', async () => {
  const sub = await repo({ 'lib.txt': 'lib\n' });
  const r = await repo();
  try {
    await git(r.dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir, 'vendor/lib']);
    await git(r.dir, ['commit', '-q', '-m', 'add submodule']);
    const info = await inspectProject(r.dir, { roots });
    assert.deepEqual(info.submodules, ['vendor/lib']);
    assert.match(info.warnings.join(' '), /Submodules \(vendor\/lib\) stay empty/);
    const run = await runFor(info, () => undefined);
    const main = join(run.workspace, 'main');
    assert.ok(existsSync(join(main, 'vendor', 'lib')));
    assert.equal(existsSync(join(main, 'vendor', 'lib', 'lib.txt')), false);
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
    sub.done();
  }
});

test('the team’s copy is a clone of the last commit on main, with no way back to the original', async () => {
  const r = await repo();
  try {
    await git(r.dir, ['branch', 'other']);
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, () => undefined);
    const main = join(run.workspace, 'main');
    assert.equal((await git(main, ['rev-parse', 'HEAD~1'])).stdout.trim(), info.head);
    assert.equal((await git(main, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(), 'main');
    assert.equal((await git(main, ['remote'])).stdout.trim(), '');
    assert.equal((await git(main, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).stdout.trim(), 'refs/heads/main');
    assert.equal(existsSync(join(main, 'GOAL.md')), false);
    // Nothing was written into the person's repository.
    assert.equal((await git(r.dir, ['worktree', 'list'])).stdout.trim().split('\n').length, 1);
    assert.equal((await git(r.dir, ['status', '--porcelain'])).stdout, '');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('the hand-back is a new branch with the changes, minus .team/, and touches nothing else', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => {
      writeFileSync(join(main, 'src/app.py'), 'print("hello")\n');
      writeFileSync(join(main, 'src/new.py'), 'x = 1\n');
      rmSync(join(main, 'tests/test_app.py'));
      mkdirSync(join(main, '.team'), { recursive: true });
      writeFileSync(join(main, '.team/team.md'), '# Team\n');
    });
    const head = (await git(r.dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const changes = await projectChanges(join(run.workspace, 'main'), info.head);
    assert.deepEqual(changes.map((c) => `${c.status} ${c.path} +${c.additions} -${c.deletions}`), ['M src/app.py +1 -1', 'A src/new.py +1 -0', 'D tests/test_app.py +0 -2']);
    const diff = await projectFileDiff(join(run.workspace, 'main'), info.head, 'src/app.py');
    assert.match(diff.diff!, /-print\("hi"\)\n\+print\("hello"\)/);
    await rejects(projectFileDiff(join(run.workspace, 'main'), info.head, 'README.md'), /has no changes/);
    await rejects(projectFileDiff(join(run.workspace, 'main'), info.head, '.team/team.md'), /has no changes/);

    const { handback, steps } = await handBackProject(run, { roots });
    assert.ok(handback);
    assert.equal(handback.branch, 'orchez/fix-the-greeting');
    assert.equal(handback.files, 3);
    // One commit on top of the start, by the person, without Orchez's folder.
    assert.equal((await git(r.dir, ['rev-parse', `${handback.branch}~1`])).stdout.trim(), info.head);
    assert.equal((await git(r.dir, ['log', '-1', '--format=%an <%ae>', handback.branch])).stdout.trim(), 'Pat Person <pat@example.com>');
    assert.equal((await git(r.dir, ['ls-tree', '-r', '--name-only', handback.branch])).stdout.includes('.team'), false);
    assert.equal((await git(r.dir, ['show', `${handback.branch}:src/app.py`])).stdout, 'print("hello")\n');
    // Their branch, files and index are as they were.
    assert.equal((await git(r.dir, ['rev-parse', 'HEAD'])).stdout.trim(), head);
    assert.equal((await git(r.dir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(), 'trunk');
    assert.equal((await git(r.dir, ['status', '--porcelain'])).stdout, '');
    assert.equal(readFileSync(join(r.dir, 'src/app.py'), 'utf8'), 'print("hi")\n');
    assert.match(steps.join('\n'), /git (-C .+ )?merge orchez\/fix-the-greeting[\s\S]*git (-C .+ )?branch -D orchez\/fix-the-greeting/);
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('caches left by running the tests are never committed, unless the project tracks them', async () => {
  const r = await repo({ 'README.md': '# Demo\n', 'calc.py': 'x = 1\n', 'build/keep.txt': 'tracked\n' });
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => {
      writeFileSync(join(main, 'calc.py'), 'x = 2\n');
      for (const f of ['__pycache__/calc.cpython-313.pyc', 'tests/__pycache__/t.pyc', '.pytest_cache/v/cache/lastfailed', '.mypy_cache/x.json', '.ruff_cache/x', 'pkg.egg-info/PKG-INFO', '.coverage', '.DS_Store', 'node_modules/.cache/x', '.next/cache/x']) {
        mkdirSync(join(main, f, '..'), { recursive: true });
        writeFileSync(join(main, f), 'cache');
      }
      writeFileSync(join(main, 'build/keep.txt'), 'changed\n');
    });
    const changes = await projectChanges(join(run.workspace, 'main'), info.head);
    assert.deepEqual(changes.map((c) => c.path), ['build/keep.txt', 'calc.py']);
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('a project’s own .team/ folder goes back the way it was', async () => {
  const r = await repo({ 'README.md': '# x\n', '.team/notes.md': 'ours\n' });
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => {
      writeFileSync(join(main, '.team/notes.md'), 'overwritten by Orchez\n');
      writeFileSync(join(main, 'README.md'), '# y\n');
    });
    const { handback } = await handBackProject(run, { roots });
    assert.equal((await git(r.dir, ['show', `${handback!.branch}:.team/notes.md`])).stdout, 'ours\n');
    assert.equal(handback!.files, 1);
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('no changes, no branch', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => {
      mkdirSync(join(main, '.team'), { recursive: true });
      writeFileSync(join(main, '.team/team.md'), '# Team\n');
    });
    const res = await handBackProject(run, { roots });
    assert.equal(res.handback, null);
    assert.equal((await git(r.dir, ['branch', '--list', 'orchez/*'])).stdout.trim(), '');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('branch names never clash: a taken name, a checked-out branch and an "orchez" branch get new names', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    await git(r.dir, ['branch', 'orchez/fix-the-greeting']);
    const run = await runFor(info, (main) => writeFileSync(join(main, 'a.txt'), '1\n'));
    const first = (await handBackProject(run, { roots })).handback!;
    assert.equal(first.branch, 'orchez/fix-the-greeting-2');
    // The person's own branch of that name is untouched.
    assert.equal((await git(r.dir, ['rev-parse', 'orchez/fix-the-greeting'])).stdout.trim(), info.head);

    // Handing back again moves the same branch while the person leaves it alone.
    run.project = { ...run.project!, handback: first };
    writeFileSync(join(run.workspace, 'main', 'a.txt'), '2\n');
    await git(join(run.workspace, 'main'), ['commit', '-qam', 'more']);
    const second = (await handBackProject(run, { roots })).handback!;
    assert.equal(second.branch, first.branch);
    assert.notEqual(second.sha, first.sha);
    // One more commit on top of the first, so the branch only moves forward.
    assert.equal((await git(r.dir, ['rev-parse', `${second.branch}~1`])).stdout.trim(), first.sha);
    // Nothing new since: the branch stays as it is.
    run.project = { ...run.project!, handback: second };
    assert.deepEqual((await handBackProject(run, { roots })).handback, second);

    // Once they check it out, it is theirs: the next hand-back gets a new name.
    await git(r.dir, ['checkout', '-q', second.branch]);
    run.project = { ...run.project!, handback: second };
    writeFileSync(join(run.workspace, 'main', 'a.txt'), '3\n');
    await git(join(run.workspace, 'main'), ['commit', '-qam', 'more']);
    const third = (await handBackProject(run, { roots })).handback!;
    assert.equal(third.branch, 'orchez/fix-the-greeting-3');
    assert.equal((await git(r.dir, ['rev-parse', 'HEAD'])).stdout.trim(), second.sha, 'the checked-out branch did not move');
    assert.equal((await git(r.dir, ['status', '--porcelain'])).stdout, '');

    // A branch called just "orchez" makes orchez/<name> impossible.
    await git(r.dir, ['checkout', '-q', 'trunk']);
    await git(r.dir, ['branch', '-D', 'orchez/fix-the-greeting', 'orchez/fix-the-greeting-2', 'orchez/fix-the-greeting-3']);
    await git(r.dir, ['branch', 'orchez']);
    run.project = { ...run.project!, handback: null };
    const fourth = (await handBackProject(run, { roots })).handback!;
    assert.equal(fourth.branch, 'orchez-fix-the-greeting');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('a person who merged an early hand-back gets only the new work next time, with no conflicts', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => writeFileSync(join(main, 'a.txt'), '1\n'));
    const first = (await handBackProject(run, { roots })).handback!;
    run.project = { ...run.project!, handback: first };
    await git(r.dir, ['merge', '-q', '--no-edit', first.branch]);
    writeFileSync(join(run.workspace, 'main', 'a.txt'), '1\n2\n');
    await git(join(run.workspace, 'main'), ['commit', '-qam', 'more']);
    const second = (await handBackProject(run, { roots })).handback!;
    assert.equal(second.branch, first.branch);
    const m = await git(r.dir, ['merge', '-q', '--no-edit', second.branch], { allowFail: true });
    assert.equal(m.code, 0, m.stderr);
    assert.equal(readFileSync(join(r.dir, 'a.txt'), 'utf8'), '1\n2\n');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('a deleted branch whose name is now taken by a folder-like branch gets a new name', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => writeFileSync(join(main, 'a.txt'), '1\n'));
    const first = (await handBackProject(run, { roots })).handback!;
    run.project = { ...run.project!, handback: first };
    await git(r.dir, ['branch', '-D', first.branch]);
    await git(r.dir, ['branch', `${first.branch}/mine`]);
    const again = (await handBackProject(run, { roots })).handback!;
    assert.equal(again.branch, `${first.branch}-2`);
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('looking at a project never writes its index; a copy cut short is made again', async () => {
  const r = await repo();
  try {
    // Same content, new time: git status would normally refresh the index.
    const f = join(r.dir, 'README.md');
    writeFileSync(f, readFileSync(f));
    const later = new Date(Date.now() + 5000);
    utimesSync(f, later, later);
    const idx = join(r.dir, '.git', 'index');
    const before = statSync(idx).mtimeMs;
    const info = await inspectProject(r.dir, { roots });
    assert.equal(statSync(idx).mtimeMs, before);

    const dest = realpathSync.native(mkdtempSync(join(TMP, 'oz-half-')));
    const repoDir = join(dest, 'main');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    await cloneProject(projectRef(info), repoDir);
    assert.equal((await git(repoDir, ['rev-parse', 'main'])).stdout.trim(), info.head);
    rmSync(dest, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('the person deleting branches during the run: the hand-back still works', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => writeFileSync(join(main, 'a.txt'), '1\n'));
    const first = (await handBackProject(run, { roots })).handback!;
    run.project = { ...run.project!, handback: first };
    // They delete Orchez's branch, and even the branch the run started from.
    await git(r.dir, ['checkout', '-q', '-b', 'elsewhere']);
    await git(r.dir, ['branch', '-D', first.branch, 'trunk']);
    const again = (await handBackProject(run, { roots })).handback!;
    assert.equal(again.branch, first.branch, 'the same name, made again');
    assert.equal((await git(r.dir, ['rev-parse', `${again.branch}~1`])).stdout.trim(), info.head);
    // And if the repository itself is gone, the work stays in the run.
    rmSync(r.dir, { recursive: true, force: true });
    await rejects(handBackProject(run, { roots }), /is gone or isn't a git repository any more\. The work is still in/);
    assert.ok(existsSync(join(run.workspace, 'main', 'a.txt')));
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('environments are linked into a worktree, read-only for the sandbox, and never committed', async () => {
  const r = await repo({ 'README.md': '# x\n', '.gitignore': 'node_modules\n' });
  try {
    mkdirSync(join(r.dir, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(r.dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, () => undefined);
    const ws = new Workspace(run.workspace);
    await ws.syncFromMain('maker');
    const wt = ws.worktree('maker');
    assert.deepEqual(linkEnvs(wt, info.envs), ['node_modules']);
    assert.deepEqual(linkEnvs(wt, info.envs), [], 'a second call changes nothing');
    assert.ok(lstatSync(join(wt, 'node_modules')).isSymbolicLink());
    assert.equal(readlinkSync(join(wt, 'node_modules')), info.envs[0].path);
    writeFileSync(join(wt, 'b.txt'), 'b\n');
    await ws.commitAll('maker', 'work');
    const files = (await git(ws.repo, ['ls-tree', '-r', '--name-only', 'agents/maker'])).stdout;
    assert.match(files, /b\.txt/);
    assert.doesNotMatch(files, /node_modules/);
    // Even when the project doesn't ignore it.
    rmSync(join(r.dir, '.gitignore'));
    assert.match(readFileSync(join(ws.repo, '.git', 'info', 'exclude'), 'utf8'), /^\/node_modules$/m);
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('branch names: the whole title in words, cut at a word, never empty', () => {
  assert.equal(handBackName({ id: 'r1', title: 'Fix lost text in CJK wrapping' }), 'fix-lost-text-in-cjk-wrapping');
  assert.equal(handBackName({ id: 'r1', title: 'Make `Text.from_ansi()` keep a trailing newline, as documented in the issue' }), 'make-text-from-ansi-keep-a-trailing-newline-as');
  assert.equal(handBackName({ id: 'r1', title: 'Ünïcödé — café!' }), 'unicode-cafe');
  assert.equal(handBackName({ id: 'r1', title: '修复换行' }), 'r1');
  assert.equal(handBackName({ id: 'r1', title: 'a'.repeat(60) }), 'a'.repeat(48));
});

test('test commands are found from the project’s own files', () => {
  const dir = realpathSync.native(mkdtempSync(join(TMP, 'oz-tc-')));
  const write = (f: string, s: string) => {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), s);
  };
  try {
    assert.equal(detectTestCommand(dir), null);
    write('Makefile', 'build:\n\ttrue\ntest:\n\tpytest\n');
    assert.equal(detectTestCommand(dir), 'make test');
    write('go.mod', 'module x\n');
    assert.equal(detectTestCommand(dir), 'go test ./...');
    write('tests/test_x.py', '');
    assert.equal(detectTestCommand(dir), 'python3 -m pytest');
    write('package.json', '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}');
    assert.equal(detectTestCommand(dir), 'python3 -m pytest', 'npm’s placeholder is not a test command');
    write('package.json', '{"scripts":{"test":"vitest run"}}');
    assert.equal(detectTestCommand(dir), 'npm test');
    write('pnpm-lock.yaml', '');
    assert.equal(detectTestCommand(dir), 'pnpm test');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the overview has the tree, README and build files, never follows links, and stays short for big projects', async () => {
  const outside = realpathSync.native(mkdtempSync(join(TMP, 'oz-secret-')));
  writeFileSync(join(outside, 'secret.txt'), 'TOP-SECRET\n');
  const r = await repo({ 'README.md': '# Demo\n\nHow to use it.\n', 'pyproject.toml': '[project]\nname = "demo"\n', 'src/a.py': '' });
  try {
    symlinkSync(join(outside, 'secret.txt'), join(r.dir, 'CONTRIBUTING.md'));
    await git(r.dir, ['add', '-A']);
    await git(r.dir, ['commit', '-q', '-m', 'link']);
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, () => undefined);
    const text = await projectOverview(projectRef(info), join(run.workspace, 'main'));
    assert.match(text, /The project is oz-proj-\w+, a git repository with 4 files/);
    assert.match(text, /- src\/a\.py/);
    assert.match(text, /### README\.md\n# Demo/);
    assert.match(text, /### pyproject\.toml\n\[project\]/);
    assert.doesNotMatch(text, /TOP-SECRET/);
    rmSync(run.workspace, { recursive: true, force: true });

    const many = Array.from({ length: 5000 }, (_, i) => `pkg${i % 40}/sub${i % 7}/f${i}.ts`);
    const tree = fileTree(many);
    assert.ok(tree.split('\n').length <= 222, `${tree.split('\n').length} lines`);
    assert.match(tree, /- pkg0\/ \(125 files\)/);
    assert.match(tree, /more folders/);

    const rules = projectRules({ ...projectRef(info), testCommand: 'python3 -m pytest', subdir: 'src' });
    assert.match(rules, /run with `python3 -m pytest`/);
    assert.match(rules, /stay there/);
  } finally {
    r.done();
    rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Second review

/** A script that leaves a marker file when anything runs it. */
function trap(dir: string, marker: string): string {
  const p = join(dir, `trap-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(p, `#!/bin/sh\necho ran >> "${marker}"\nexit 0\n`, { mode: 0o755 });
  return p;
}

test('the hand-back goes only into the project’s own repository, never one around it', async () => {
  // A repository around the project (say a dotfiles repository in the home folder).
  const outer = await repo({ 'dotfile.txt': 'x\n' });
  const inner = join(outer.dir, 'proj');
  try {
    mkdirSync(join(inner, 'src'), { recursive: true });
    writeFileSync(join(inner, 'src', 'app.py'), 'print("hi")\n');
    await git(inner, ['init', '-q', '-b', 'trunk']);
    await git(inner, ['add', '-A']);
    await git(inner, ['-c', 'user.name=P', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'first']);
    const info = await inspectProject(inner, { roots });
    assert.equal(info.root, inner);
    const run = await runFor(info, (main) => writeFileSync(join(main, 'a.txt'), '1\n'));
    // The project's own .git goes away: git would now find the outer repository.
    rmSync(join(inner, '.git'), { recursive: true, force: true });
    await rejects(handBackProject(run, { roots }), /isn't a git repository any more\. The work is still in/);
    assert.equal((await git(outer.dir, ['for-each-ref', 'refs/heads/orchez', 'refs/heads/orchez-*'])).stdout, '');
    assert.equal((await git(outer.dir, ['for-each-ref', '--format=%(refname)'])).stdout.trim(), 'refs/heads/trunk');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    outer.done();
  }
});

test('the hand-back checks the place again: outside the allowed folders or in Orchez’s data, nothing is written', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => writeFileSync(join(main, 'a.txt'), '1\n'));
    await rejects(handBackProject(run, { roots: [join(TMP, 'oz-somewhere-else')] }), /only opens projects inside/);
    await rejects(handBackProject(run, { roots, forbidden: [r.dir] }), /part of Orchez's own data/);
    assert.equal((await git(r.dir, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).stdout.trim(), 'refs/heads/trunk');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('links the team made: listed with where they point; ones leading outside the project are never handed back', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    // A link inside the project is fine, and shows its target.
    const ok = await runFor(info, (main) => symlinkSync('src/app.py', join(main, 'app-link.py')));
    const changes = await projectChanges(join(ok.workspace, 'main'), info.head);
    assert.deepEqual(
      changes.map((c) => [c.path, c.status, c.link]),
      [['app-link.py', 'A', 'src/app.py']],
    );
    assert.equal((await handBackProject(ok, { roots })).handback!.files, 1);
    rmSync(ok.workspace, { recursive: true, force: true });

    for (const target of [join(homedir(), '.aws', 'credentials'), '../../etc/passwd', 'src/../../outside', '/etc/hosts']) {
      const run = await runFor(info, (main) => symlinkSync(target, join(main, 'creds')));
      const listed = await projectChanges(join(run.workspace, 'main'), info.head);
      // As git stores it. On Windows, Node makes an absolute target a full one with its drive
      // (/etc/hosts becomes D:\etc\hosts), and Git for Windows writes it with forward slashes.
      assert.equal(listed[0].link, process.platform === 'win32' ? (isAbsolute(target) ? resolve(target) : target).replace(/\\/g, '/') : target);
      const before = (await git(r.dir, ['for-each-ref', '--format=%(refname)'])).stdout;
      await rejects(handBackProject(run, { roots }), /creds is a link to .* outside the project[\s\S]*The work is still in/);
      assert.equal((await git(r.dir, ['for-each-ref', '--format=%(refname)'])).stdout, before, target);
      rmSync(run.workspace, { recursive: true, force: true });
    }
  } finally {
    r.done();
  }
});

test('the hand-back leaves no scratch index or ref behind, and diffs never run a configured program', async () => {
  const r = await repo();
  const marker = join(r.dir, '..', `oz-marker-${Math.random().toString(36).slice(2)}`);
  try {
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, async (main) => {
      // The team's copy asks for a text conversion and an outside diff program on every file.
      const script = trap(TMP, marker);
      await git(main, ['config', 'diff.evil.textconv', script]);
      await git(main, ['config', 'diff.external', script]);
      writeFileSync(join(main, '.gitattributes'), '* diff=evil\n');
      writeFileSync(join(main, 'src/app.py'), 'print("hello")\n');
    });
    const main = join(run.workspace, 'main');
    await projectChanges(main, info.head);
    await projectFileDiff(main, info.head, 'src/app.py');
    const { handback } = await handBackProject(run, { roots });
    assert.ok(handback);
    assert.equal(existsSync(marker), false, 'no diff program ran');
    assert.equal((await git(main, ['for-each-ref', 'refs/orchez/'])).stdout, '');
    assert.deepEqual(readdirSync(run.workspace).filter((f) => /index/.test(f)), []);
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
    rmSync(marker, { force: true });
  }
});

test('hooks and a file-system monitor in the person’s repository never run: not to look, copy or hand back', async () => {
  const r = await repo();
  const marker = join(TMP, `oz-hookmark-${Math.random().toString(36).slice(2)}`);
  try {
    const script = trap(TMP, marker);
    const hooks = join(r.dir, '.git', 'hooks');
    for (const h of ['post-checkout', 'reference-transaction', 'pre-auto-gc', 'post-index-change']) writeFileSync(join(hooks, h), `#!/bin/sh\n"${script}"\n`, { mode: 0o755 });
    await git(r.dir, ['config', 'core.fsmonitor', script]);
    const info = await inspectProject(r.dir, { roots });
    const run = await runFor(info, (main) => writeFileSync(join(main, 'a.txt'), '1\n'));
    const { handback } = await handBackProject(run, { roots });
    assert.ok(handback);
    assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, 'utf8') : '');
    // The hooks do work for git itself, so the test would see them run.
    const own = await import('node:child_process');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    own.execFileSync('git', ['-c', 'core.fsmonitor=false', 'branch', 'probe'], { cwd: r.dir, env });
    assert.equal(existsSync(marker), true, 'the reference-transaction hook runs for git itself');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
    rmSync(marker, { force: true });
  }
});

test('the copy has only the commit the run starts from: no tags, no other branches, and it works after the person switches branch', async () => {
  const r = await repo();
  try {
    await git(r.dir, ['tag', 'v1']);
    await git(r.dir, ['tag', '-a', '-m', 'release', 'v1-annotated']);
    await git(r.dir, ['checkout', '-q', '-b', 'secret']);
    writeFileSync(join(r.dir, 'secret.txt'), 'hidden\n');
    await git(r.dir, ['add', '-A']);
    await git(r.dir, ['commit', '-q', '-m', 'secret work']);
    const secret = (await git(r.dir, ['rev-parse', 'HEAD'])).stdout.trim();
    await git(r.dir, ['checkout', '-q', 'trunk']);
    const info = await inspectProject(r.dir, { roots });
    let run = await runFor(info, () => undefined);
    let main = join(run.workspace, 'main');
    // No ref of any kind but main: no tags, no other branch, no remote.
    assert.equal((await git(main, ['for-each-ref', '--format=%(refname)'])).stdout.trim(), 'refs/heads/main');
    assert.notEqual((await git(main, ['rev-parse', '-q', '--verify', 'v1-annotated'], { allowFail: true })).code, 0);
    assert.ok(secret);
    rmSync(run.workspace, { recursive: true, force: true });
    // Switched to a branch with none of the run's history after picking the project: the copy
    // still starts where the run does.
    await git(r.dir, ['checkout', '-q', '--orphan', 'unrelated']);
    await git(r.dir, ['commit', '-q', '-m', 'unrelated']);
    run = await runFor(info, () => undefined);
    main = join(run.workspace, 'main');
    assert.equal((await git(main, ['rev-parse', 'main~1'])).stdout.trim(), info.head);
    assert.equal((await git(main, ['for-each-ref', 'refs/tags/'])).stdout, '');
    rmSync(run.workspace, { recursive: true, force: true });
  } finally {
    r.done();
  }
});

test('commands to paste work for folders with spaces under the home folder', () => {
  const root = join(homedir(), 'My Project');
  const steps = handBackSteps({ root, name: 'My Project', subdir: null, base: 'a'.repeat(40), branch: 'main', testCommand: null, envs: [], submodules: [], handback: { branch: 'orchez/x', sha: 'b'.repeat(40), files: 1, at: 0 } });
  const plain = handBackSteps({ root: join(homedir(), 'code', 'plain'), name: 'plain', subdir: null, base: 'a'.repeat(40), branch: null, testCommand: null, envs: [], submodules: [], handback: { branch: 'orchez/x', sha: 'b'.repeat(40), files: 1, at: 0 } });
  if (process.platform === 'win32') {
    // Windows names the folder in each git command (next test), by its full path, quoted.
    assert.equal(steps[0], `git -C '${root}' diff aaaaaaa orchez/x   # see every change`);
    assert.ok(plain[0].startsWith(`git -C '${join(homedir(), 'code', 'plain')}' `), plain[0]);
  } else {
    assert.equal(steps[0], "cd ~/'My Project'");
    assert.equal(plain[0], 'cd ~/code/plain');
  }
  assert.equal(shellPath("~/it's", 'linux'), `~/'it'\\''s'`);
  assert.equal(shellPath('/tmp/a b', 'darwin'), "'/tmp/a b'");
  // Windows: PowerShell quoting (Git Bash takes the cd lines too), forward slashes after ~.
  assert.equal(shellPath('~\\My Project\\src', 'win32'), "~/'My Project/src'");
  assert.equal(shellPath('~\\code\\plain', 'win32'), '~/code/plain');
  assert.equal(shellPath("~\\it's", 'win32'), "~/'it''s'");
  assert.equal(shellPath('~\\it\u2019s', 'win32'), "~/'it\u2019\u2019s'");
  assert.equal(shellPath('D:\\code\\a,b', 'win32'), "'D:\\code\\a,b'");
  // A backslash is always quoted: Git Bash would eat it (cd D:codeplain).
  assert.equal(shellPath('D:\\code\\plain', 'win32'), "'D:\\code\\plain'");
});

test('Windows: paste commands name the folder in every git command, so nothing runs in the wrong folder', () => {
  // PowerShell 5 chains with `;`, which goes on after a failed cd, and its cd reads [ ] as
  // wildcards even in quotes: `cd ~/'proj[1]'; git init; git add -A` would commit the home folder.
  const root = 'C:\\Users\\ann\\proj[1]';
  assert.deepEqual(inFolder(root, ['init', 'add -A', 'commit -m "Start"'], 'win32'), [
    "git -C 'C:\\Users\\ann\\proj[1]' init",
    "git -C 'C:\\Users\\ann\\proj[1]' add -A",
    "git -C 'C:\\Users\\ann\\proj[1]' commit -m \"Start\"",
  ]);
  assert.deepEqual(inFolder("D:\\it's here", ['init'], 'win32'), ["git -C 'D:\\it''s here' init"]);
  const steps = handBackSteps({ root, name: 'proj', subdir: null, base: 'a'.repeat(40), branch: 'main', testCommand: null, envs: [], submodules: [], handback: { branch: 'orchez/x', sha: 'b'.repeat(40), files: 1, at: 0 } }, 'win32');
  assert.equal(steps.length, 3);
  for (const line of steps) assert.ok(line.startsWith("git -C 'C:\\Users\\ann\\proj[1]' "), line);
  assert.match(steps[0], /diff aaaaaaa orchez\/x {3}# see every change$/);
  assert.match(steps[2], /branch -D orchez\/x {3}# or throw it away$/);
  // macOS and Linux keep cd and &&: a failed cd stops the rest there.
  if (process.platform !== 'win32') assert.deepEqual(inFolder(join(homedir(), 'a b'), ['init'], 'linux'), ["cd ~/'a b'", 'git init']);
});

test('a huge repository is refused before git looks at its working files', async () => {
  const r = await repo();
  try {
    writeFileSync(join(r.dir, 'src/app.py'), 'print("changed")\n');
    // Dirty and too big: the size is what it says, so nothing scanned the working files first.
    await rejects(inspectProject(r.dir, { roots, maxFiles: 2 }), /too big for Orchez/);
  } finally {
    r.done();
  }
});

test('dependency links that lead to a whole drive, the home folder, above it, around the project or into Orchez’s data are not used', async () => {
  const r = await repo({ 'README.md': '# x\n' });
  const data = realpathSync.native(mkdtempSync(join(TMP, 'oz-data-')));
  try {
    const nm = join(r.dir, 'node_modules');
    const forbiddenInside = join(data, 'orchez');
    mkdirSync(forbiddenInside);
    for (const target of [homedir(), '/', join(r.dir, '..'), r.dir, data]) {
      rmSync(nm, { force: true });
      symlinkSync(target, nm);
      const info = await inspectProject(r.dir, { roots, forbidden: [forbiddenInside] });
      assert.deepEqual(info.envs, [], target);
      assert.match(info.warnings.join(' '), /node_modules isn’t linked/, target);
    }
    // A normal one is used.
    rmSync(nm, { force: true });
    mkdirSync(join(nm, 'dep'), { recursive: true });
    assert.deepEqual(findEnvs(r.dir).map((e) => e.name), ['node_modules']);
  } finally {
    r.done();
    rmSync(data, { recursive: true, force: true });
  }
});

test('Orchez’s data inside the project, and a revert, bisect or cherry-pick series under way, are refused', async () => {
  const r = await repo();
  try {
    await rejects(inspectProject(r.dir, { roots, forbidden: [join(r.dir, 'orchez-data')] }), /Orchez's own data is inside/);
    const gitDir = join(r.dir, '.git');
    const head = (await git(r.dir, ['rev-parse', 'HEAD'])).stdout;
    for (const [f, what] of [
      ['REVERT_HEAD', 'a revert'],
      ['BISECT_LOG', 'a bisect'],
      ['sequencer', 'a cherry-pick or revert'],
    ]) {
      if (f === 'sequencer') mkdirSync(join(gitDir, f));
      else writeFileSync(join(gitDir, f), head);
      await rejects(inspectProject(r.dir, { roots }), new RegExp(`in the middle of ${what}`));
      rmSync(join(gitDir, f), { recursive: true, force: true });
    }
  } finally {
    r.done();
  }
});

test('a project that uses Git LFS is refused, with the reason', async () => {
  const r = await repo({ 'README.md': '# x\n', 'assets/.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n' });
  try {
    await rejects(inspectProject(r.dir, { roots }), /uses Git LFS/);
  } finally {
    r.done();
  }
  const ok = await repo({ 'README.md': '# x\n', '.gitattributes': '*.sh text eol=lf\n' });
  try {
    await inspectProject(ok.dir, { roots });
  } finally {
    ok.done();
  }
});

test('a Windows virtual environment runs its tests with Scripts\\python.exe', () => {
  const dir = realpathSync.native(mkdtempSync(join(TMP, 'oz-win-')));
  try {
    mkdirSync(join(dir, '.venv', 'Scripts'), { recursive: true });
    writeFileSync(join(dir, '.venv', 'pyvenv.cfg'), 'home = C:\\Python312\n');
    writeFileSync(join(dir, '.venv', 'Scripts', 'python.exe'), '');
    writeFileSync(join(dir, 'conftest.py'), '');
    assert.equal(detectTestCommand(dir, findEnvs(dir)), '.venv\\Scripts\\python.exe -m pytest');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the copy is tried again when git packs the project while it is copied (the auto-gc race)', async () => {
  const r = await repo();
  try {
    const info = await inspectProject(r.dir, { roots });
    const dest = realpathSync(mkdtempSync(join(TMP, 'oz-race-')));
    const repoDir = join(dest, 'main');
    const clones: string[][] = [];
    // The first clone fails the way it did in the benchmark (benchmark/quality/tools/repro/clone-race.md).
    const flaky: typeof git = async (cwd, args, opts) => {
      if (args.includes('clone')) {
        clones.push(args);
        if (clones.length === 1) {
          mkdirSync(join(repoDir, '.git', 'objects'), { recursive: true });
          const stderr = "fatal: failed to copy file to 'main/.git/objects/b9/98cd4f': No such file or directory";
          if (opts?.allowFail) return { stdout: '', stderr, code: 128 };
        }
      }
      return git(cwd, args, opts);
    };
    await cloneProject(projectRef(info), repoDir, { run: flaky, retryMs: 10 });
    assert.equal(clones.length, 2, 'tried twice');
    assert.ok(!clones[0].includes('--no-local'));
    assert.ok(clones[1].includes('--no-local'), 'the retry reads through packs');
    assert.equal((await git(repoDir, ['rev-parse', 'main'])).stdout.trim(), info.head);
    assert.equal((await git(repoDir, ['remote'])).stdout.trim(), '', 'no remote, as with the first try');

    // Any other failure is not tried again, and says what git said; nothing half-made is left.
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest);
    let n = 0;
    const broken: typeof git = async (cwd, args, opts) => (args.includes('clone') ? (n++, { stdout: '', stderr: 'fatal: not a git repository', code: 128 }) : git(cwd, args, opts));
    await rejects(cloneProject(projectRef(info), repoDir, { run: broken, retryMs: 10 }), /Couldn't copy .*not a git repository/);
    assert.equal(n, 1);
    assert.ok(!existsSync(repoDir));
    rmSync(dest, { recursive: true, force: true });
  } finally {
    r.done();
  }
});
