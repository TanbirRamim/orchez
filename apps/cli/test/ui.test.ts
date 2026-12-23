import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProjectError } from '@orchez/core';
import { closest, colorEnabled, createUi, editDistance, formatDuration, printError, StatusLine, table, unicodeSupported, wrap, type OutStream } from '../src/ui.ts';

class Sink implements OutStream {
  data = '';
  constructor(
    public isTTY: boolean,
    public columns = 60,
  ) {}
  write(s: string) {
    this.data += s;
    return true;
  }
}

test('colour: TTY only, NO_COLOR / TERM=dumb / --no-color turn it off, FORCE_COLOR turns it on', () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };
  assert.equal(colorEnabled(tty, {}), true);
  assert.equal(colorEnabled(pipe, {}), false);
  assert.equal(colorEnabled(tty, { NO_COLOR: '1' }), false);
  assert.equal(colorEnabled(tty, { NO_COLOR: '' }), true, 'an empty NO_COLOR does nothing (no-color.org)');
  assert.equal(colorEnabled(tty, { TERM: 'dumb' }), false);
  assert.equal(colorEnabled(tty, {}, true), false);
  assert.equal(colorEnabled(pipe, { FORCE_COLOR: '1' }), true);
  assert.equal(colorEnabled(tty, { FORCE_COLOR: '0' }), false);
  assert.equal(colorEnabled(pipe, { FORCE_COLOR: '1' }, true), false, '--no-color wins');
});

test('stdout and stderr decide colour separately', () => {
  const ui = createUi({ stdout: new Sink(false), stderr: new Sink(true), env: {} });
  assert.equal(ui.out.color, false);
  assert.equal(ui.err.color, true);
});

test('Unicode symbols with ASCII fallbacks', () => {
  assert.equal(unicodeSupported({ TERM: 'xterm-256color' }, 'darwin'), true);
  assert.equal(unicodeSupported({ TERM: 'linux' }, 'linux'), false);
  assert.equal(unicodeSupported({}, 'win32'), false);
  assert.equal(unicodeSupported({ WT_SESSION: 'x' }, 'win32'), true);
  assert.equal(createUi({ env: { TERM: 'linux' }, platform: 'linux' }).sym.ok, 'v');
  assert.equal(createUi({ env: {}, platform: 'darwin' }).sym.ok, '✓');
});

test('hints name the command the person typed', () => {
  const pnpm = 'pnpm/10.34.10 npm/? node/v22.14.0 darwin arm64';
  // `pnpm orchez` in a clone runs the bin as a script; `pnpm dlx orchez` sets no npm_command
  assert.equal(createUi({ env: { npm_config_user_agent: pnpm, npm_command: 'run-script' } }).bin, 'pnpm orchez');
  assert.equal(createUi({ env: { npm_config_user_agent: pnpm, npm_command: 'exec' } }).bin, 'pnpm orchez');
  assert.equal(createUi({ env: { npm_config_user_agent: pnpm } }).bin, 'pnpm dlx orchez');
  assert.equal(createUi({ env: {} }).bin, 'orchez');
  const npm = 'npm/10.9.2 node/v22.14.0 darwin arm64 workspaces/false';
  // npx orchez … (npm exec): `orchez` alone isn't on the PATH.
  assert.equal(createUi({ env: { npm_config_user_agent: npm, npm_command: 'exec' } }).bin, 'npx orchez');
  // An npm script in a project that depends on orchez: the bin is on the script's PATH.
  assert.equal(createUi({ env: { npm_config_user_agent: npm, npm_command: 'run-script' } }).bin, 'orchez');
});

test('tables: aligned with a header on a terminal, cut to fit; TSV without header in a pipe', () => {
  const rows = [
    ['r1', 'done', 'a short title'],
    ['r2', 'running', 'a title that is far too long to fit in a sixty column terminal window'],
  ];
  const tty = new Sink(true, 60);
  table(createUi({ stdout: tty, env: { NO_COLOR: '1' }, platform: 'linux' }).out, ['id', 'status', 'title'], rows);
  assert.equal(
    tty.data,
    ['ID  STATUS   TITLE', 'r1  done     a short title', 'r2  running  a title that is far too long to fit in a sixt…', ''].join('\n'),
  );
  assert.ok(tty.data.split('\n').every((l) => [...l].length <= 59));
  const pipe = new Sink(false, 60);
  table(createUi({ stdout: pipe, env: {} }).out, ['id', 'status', 'title'], rows);
  assert.equal(pipe.data, rows.map((r) => r.join('\t')).join('\n') + '\n');
});

test('wrap keeps a hanging indent', () => {
  const w = wrap('alpha beta gamma delta epsilon zeta eta theta iota kappa', 30, 6);
  for (const [i, l] of w.split('\n').entries()) {
    assert.ok(l.length <= 30, l);
    if (i) assert.ok(l.startsWith('      ') && !l.startsWith('       '));
  }
});

test('did you mean: close matches only', () => {
  assert.equal(editDistance('kitten', 'sitting'), 3);
  const cmds = ['run', 'runs', 'plan', 'start', 'status', 'log', 'providers'];
  assert.equal(closest('rn', cmds), 'run');
  assert.equal(closest('stauts', cmds), 'status');
  assert.equal(closest('provider', cmds), 'providers');
  assert.equal(closest('xyz', cmds), null);
  assert.equal(closest('claude', ['claude-cli', 'codex-cli']), 'claude-cli', 'a unique prefix counts');
});

test('the status line only draws on a terminal and leaves no trace when it stops', () => {
  const pipe = new Sink(false);
  const s1 = new StatusLine(createUi({ stderr: pipe, env: {} }).err).start('Working');
  s1.stop();
  assert.equal(pipe.data, '');
  const tty = new Sink(true);
  const s2 = new StatusLine(createUi({ stderr: tty, env: {} }).err).start('Working');
  s2.around(() => tty.write('line\n'));
  s2.stop();
  assert.match(tty.data, /Working/);
  assert.ok(tty.data.endsWith('\r\x1b[2K\x1b[?25h'), 'clears its line and shows the cursor again');
});

test('durations', () => {
  assert.equal(formatDuration(420), '420ms');
  assert.equal(formatDuration(4_260), '4.2s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(72_000), '1m 12s');
  assert.equal(formatDuration(3_725_000), '1h 02m');
});

test('a project Orchez cannot copy is the person’s to fix, not a bug in Orchez; a TypeError is', () => {
  const err = new Sink(false);
  const ui = createUi({ stdout: new Sink(false), stderr: err, env: {} });
  printError(ui, new ProjectError("Couldn't copy ~/p: fatal: failed to copy file"));
  assert.doesNotMatch(err.data, /looks like a bug/);
  printError(ui, new TypeError('x is undefined'));
  assert.match(err.data, /looks like a bug/);
});
