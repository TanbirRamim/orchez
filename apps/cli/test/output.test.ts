// What the CLI prints, pinned down: help pages, errors, JSON shapes, colour rules and pipe
// output. Snapshots live in test/snapshots; UPDATE_SNAPSHOTS=1 rewrites them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ESC, normalize, orchez, snapshot, withHome } from './helpers.ts';
import { COMMANDS } from '../src/commands.ts';

const SHAPE = (v: unknown): unknown =>
  Array.isArray(v) ? (v.length ? [SHAPE(v[0])] : []) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SHAPE(x)])) : v === null ? 'null' : typeof v;

test('help: the top-level page, and every command answers --help and `help <command>`', () => {
  withHome((home) => {
    const top = orchez(home, ['--help']);
    assert.equal(top.status, 0);
    snapshot('help', normalize(top.stdout, home));
    assert.equal(orchez(home, []).stdout, top.stdout, 'no arguments shows the same help');
    assert.equal(orchez(home, ['help']).stdout, top.stdout);
    for (const c of COMMANDS) {
      const a = orchez(home, [c.name, '--help']);
      assert.equal(a.status, 0, `${c.name} --help`);
      assert.match(a.stdout, new RegExp(`^Usage: orchez ${c.name}`, 'm'));
      assert.equal(orchez(home, ['help', c.name]).stdout, a.stdout, `help ${c.name}`);
      assert.equal(orchez(home, [c.name, '-h']).stdout, a.stdout, `${c.name} -h`);
    }
    snapshot('help-run', orchez(home, ['run', '--help']).stdout);
    snapshot('help-log', orchez(home, ['log', '--help']).stdout);
  });
});

test('--version prints the name and version only', () => {
  withHome((home) => {
    for (const flag of ['--version', '-V']) {
      const r = orchez(home, [flag]);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^orchez \d+\.\d+\.\d+\n$/);
    }
  });
});

test('errors: what happened, how to fix it, and the right exit code', () => {
  withHome((home) => {
    const cases: [string, string[], number][] = [
      ['unknown-command', ['rn', 'make a thing'], 2],
      ['unknown-flag', ['run', 'x', '--provder', 'mock'], 2],
      ['flag-of-other-command', ['runs', '--follow'], 2],
      ['missing-value', ['run', 'x', '--provider'], 2],
      ['missing-run', ['status'], 2],
      ['no-runs-yet', ['status', 'last'], 1],
      ['no-such-run', ['log', 'r0000000000'], 1],
      ['missing-job', ['run'], 2],
      ['bad-number', ['plan', 'x', '--provider', 'mock', '--agents', '12'], 2],
      ['unknown-provider', ['plan', 'x', '--provider', 'claude'], 2],
      ['too-many-args', ['runs', 'everything'], 2],
      ['completion-shell', ['completion', 'powershell'], 2],
    ];
    const all: string[] = [];
    for (const [name, args, code] of cases) {
      const r = orchez(home, args);
      assert.equal(r.status, code, `${name}: ${r.stderr}`);
      assert.equal(r.stdout, '', `${name}: errors go to stderr only`);
      assert.match(r.stderr, /^error: /, name);
      all.push(`$ orchez ${args.join(' ')}   [exit ${r.status}]\n${normalize(r.stderr, home)}`);
    }
    snapshot('errors', all.join('\n'));
  });
});

test('"did you mean" for agents and runs, never auto-run', () => {
  withHome((home) => {
    assert.equal(orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '-y', '-q']).status, 0);
    const id = /\b(r[0-9a-f]{10})\b/.exec(orchez(home, ['runs']).stdout)![1];
    const typo = id.slice(0, -1) + (id.endsWith('0') ? '1' : '0');
    const r = orchez(home, ['status', typo]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`Did you mean ${id}\\?`));
    const a = orchez(home, ['card', 'last', 'buildr']);
    assert.equal(a.status, 1);
    assert.match(a.stderr, /Did you mean builder\?/);
    assert.match(a.stderr, /Agents: builder, tester/);
  });
});

test('--json: runs, status, providers and log have stable shapes', () => {
  withHome((home) => {
    assert.equal(orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '-y', '-q']).status, 0);
    const runs = JSON.parse(orchez(home, ['runs', '--json']).stdout);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'done');
    const status = JSON.parse(orchez(home, ['status', 'last', '--json']).stdout);
    assert.equal(status.tasks.length, 3);
    assert.ok(status.tasks.every((t: { status: string }) => t.status === 'done'));
    const providers = JSON.parse(orchez(home, ['providers', '--json']).stdout);
    assert.ok(providers.some((p: { id: string; ready: boolean }) => p.id === 'mock' && p.ready));
    const log = orchez(home, ['log', 'last', '--json']).stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(log.length > 5);
    assert.deepEqual(
      log.map((e: { seq: number }) => e.seq),
      [...log.map((e: { seq: number }) => e.seq)].sort((a, b) => a - b),
    );
    const shapes = {
      runs: SHAPE(runs),
      status: SHAPE({ run: status.run, agents: status.agents.slice(0, 1), tasks: status.tasks.slice(0, 1) }),
      providers: SHAPE(providers.find((p: { id: string }) => p.id === 'mock')),
      log: SHAPE(log.find((e: { type: string }) => e.type === 'turn.start')),
    };
    snapshot('json-shapes', JSON.stringify(shapes, null, 2) + '\n');
  });
});

test('NO_COLOR, --no-color and pipes give plain text; FORCE_COLOR turns colour on', () => {
  withHome((home) => {
    const plain = orchez(home, ['frobnicate']);
    assert.doesNotMatch(plain.stderr, ESC);
    const forced = orchez(home, ['frobnicate'], { FORCE_COLOR: '1' });
    assert.match(forced.stderr, ESC, 'FORCE_COLOR colours even in a pipe');
    assert.match(orchez(home, ['frobnicate'], { FORCE_COLOR: '1', NO_COLOR: '1' }).stderr, ESC, 'FORCE_COLOR wins over NO_COLOR, as in Node');
    assert.doesNotMatch(orchez(home, ['frobnicate'], { NO_COLOR: '1' }).stderr, ESC);
    assert.doesNotMatch(orchez(home, ['frobnicate', '--no-color'], { FORCE_COLOR: '1' }).stderr, ESC, '--no-color beats FORCE_COLOR');
    assert.doesNotMatch(orchez(home, ['--help'], { FORCE_COLOR: '0' }).stdout, ESC);
    const help = orchez(home, ['--help'], { FORCE_COLOR: '1' }).stdout;
    assert.match(help, ESC);
    // Colour replaces the backticks around commands; nothing else changes.
    assert.equal(help.replace(/\x1b\[[0-9;]*m/g, ''), orchez(home, ['--help']).stdout.replace(/`/g, ''), 'colour adds no other characters');
  });
});

test('pipes get tab-separated rows with no header, exact times and nothing cut', () => {
  withHome((home) => {
    const long = 'make a thing with a title too long for a narrow window';
    assert.equal(orchez(home, ['run', long, '--provider', 'mock', '--agents', '2', '-y', '-q']).status, 0);
    const out = orchez(home, ['runs'], { COLUMNS: '40' }).stdout;
    const cols = out.trim().split('\t');
    assert.equal(cols.length, 6);
    assert.match(cols[0], /^r[0-9a-f]{10}$/);
    assert.equal(cols[1], 'done');
    assert.match(cols[4], /^\d{4}-\d\d-\d\dT/);
    assert.ok(long.startsWith(cols[5]), 'the title is whole');
    snapshot('runs-pipe', normalize(out, home));
    const feed = orchez(home, ['log', 'last']).stdout;
    assert.doesNotMatch(feed, ESC);
    assert.doesNotMatch(feed, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/, 'no spinner frames in a pipe');
    snapshot('log-pipe', normalize(feed, home));
  });
});

test('ASCII symbols where the terminal cannot draw Unicode', () => {
  withHome((home) => {
    const r = orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '-y', '-q'], { TERM: 'linux' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^! Done, not tested - Every task/m);
    assert.doesNotMatch(r.stdout, /[✓✗●○›·→…]/);
  });
});

test('shell completions are valid scripts that know every command', () => {
  withHome((home) => {
    const dir = mkdtempSync(join(tmpdir(), 'orchez-comp-'));
    try {
      for (const shell of ['bash', 'zsh', 'fish']) {
        const r = orchez(home, ['completion', shell]);
        assert.equal(r.status, 0, r.stderr);
        for (const c of COMMANDS) assert.ok(r.stdout.includes(c.name), `${shell} knows ${c.name}`);
        assert.match(r.stdout, /claude-cli/, `${shell} completes provider ids`);
        const file = join(dir, `orchez.${shell}`);
        writeFileSync(file, r.stdout);
        // Syntax check with the shell itself where it's installed (bash always is on CI).
        const check = spawnSync(shell, ['-n', file], { encoding: 'utf8' });
        if (check.error) continue;
        assert.equal(check.status, 0, `${shell} -n: ${check.stderr}`);
      }
      // bash: actually complete `orchez ru<TAB>` and `orchez run --prov<TAB>`.
      const script = join(dir, 'orchez.bash');
      const probe = `source ${script}; COMP_WORDS=(orchez ru); COMP_CWORD=1; _orchez; echo "\${COMPREPLY[@]}"; COMP_WORDS=(orchez run --prov); COMP_CWORD=2; _orchez; echo "\${COMPREPLY[@]}"; COMP_WORDS=(orchez run --provider cl); COMP_CWORD=3; _orchez; echo "\${COMPREPLY[@]}"`;
      // On Windows `bash` may be WSL's, which can't read a C:\ path; the -n check above still ran.
      const b = spawnSync('bash', ['-c', probe], { encoding: 'utf8' });
      if (!b.error && process.platform !== 'win32') assert.deepEqual(b.stdout.trim().split('\n'), ['run runs', '--provider', 'claude-cli']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
