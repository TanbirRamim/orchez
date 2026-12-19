import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BIN, cleanEnv, ESC, orchez, withHome } from './helpers.ts';

test('orchez run with the mock provider plans, runs and reports the result', () => {
  withHome((home) => {
    const r = orchez(home, ['run', 'make a tic-tac-toe', '--provider', 'mock', '--agents', '2', '-y']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Builder +builder · rev 1/);
    assert.match(r.stdout, /Every task is done/);
    // the mock only reads the work, so the run is not called tested
    assert.match(r.stdout, /! Done, not tested · Every task is done, but nobody ran the work or opened the page\./);
    assert.match(r.stdout, /^Not run or opened\n {2}○ T1 {2}Build the first version · read only, by \w+: Read work\/T1\.md\./m);
    assert.match(r.stdout, /› Open the result folder: `(open|xdg-open|start) .*\/main`/);
    assert.match(r.stdout, /Tasks {2}3 of 3 done/);
    assert.match(r.stdout, /Turns {2}\d+ of 24/);
    assert.match(r.stdout, /Result {2}.*\/main/);
    assert.match(r.stderr, /Planning a team with Mock/);
    assert.doesNotMatch(r.stdout + r.stderr, ESC, 'no escape codes when nothing is a terminal');
    const runs = orchez(home, ['runs']);
    assert.match(runs.stdout, /\tdone\t/);
    const card = orchez(home, ['card', 'last', 'builder']);
    assert.match(card.stdout, /Done when/);
    const full = orchez(home, ['card', 'last', 'builder', '--full']);
    assert.match(full.stdout, /^You are \*\*Builder\*\*/);
  });
});

test('quiet run prints only the summary', () => {
  withHome((home) => {
    const r = orchez(home, ['run', 'make a thing', '--agents', '2', '-y', '-q']);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /Working on T1/);
    assert.doesNotMatch(r.stdout, /^Team$/m);
    assert.match(r.stdout, /! Done, not tested/);
  });
});

test('helpful errors for unknown runs and commands', () => {
  withHome((home) => {
    const status = orchez(home, ['status', 'nope']);
    assert.equal(status.status, 1);
    assert.match(status.stderr, /^error: No run "nope"$/m);
    assert.match(status.stderr, /^hint: List runs: `orchez runs`$/m);
    const unknown = orchez(home, ['frobnicate']);
    assert.equal(unknown.status, 2, 'usage errors exit with 2');
    assert.match(unknown.stderr, /Unknown command "frobnicate"/);
    assert.match(orchez(home, ['--help']).stdout, /Run a team:/);
  });
});

test('--allow-shell needs an explicit yes, and says agents can run any command', () => {
  withHome((home) => {
    const r = orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '--allow-shell']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /any command on your computer/);
    assert.match(r.stderr, /Add -y to confirm/);
    assert.equal(orchez(home, ['runs']).stdout, '', 'no run was created');
    const help = orchez(home, ['run', '--help']).stdout;
    assert.doesNotMatch(help, /in their worktree/);
    assert.match(help, /any\s+command/);
    const ok = orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '--allow-shell', '-y']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /Shell access is ON/);
  });
});

test('orchez delete removes a run and its folder after a yes', () => {
  withHome((home) => {
    assert.equal(orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '-y']).status, 0);
    const id = /\b(r[0-9a-f]{10})\b/.exec(orchez(home, ['runs']).stdout)![1];
    const no = orchez(home, ['delete', id]);
    assert.equal(no.status, 2, 'asks first; without a terminal it needs -y');
    assert.match(no.stderr, /Add -y to confirm/);
    assert.match(orchez(home, ['runs']).stdout, new RegExp(id));
    const yes = orchez(home, ['delete', id, '-y']);
    assert.equal(yes.status, 0, yes.stderr);
    assert.match(yes.stdout, /✓ Deleted r[0-9a-f]{10} and its folder\./);
    assert.doesNotMatch(orchez(home, ['runs']).stdout, new RegExp(id));
    assert.ok(!existsSync(join(home, 'runs', id)));
  });
});

test('orchez providers lists the API-key providers and --test explains a missing key', () => {
  withHome((home) => {
    const r = spawnSync(process.execPath, [BIN, 'providers', '--test'], { env: cleanEnv(home), encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    for (const id of ['anthropic', 'openai', 'google', 'openrouter', 'nebius', 'openai-compatible']) assert.match(r.stdout, new RegExp(`^not-ready\\t${id}\\t`, 'm'));
    assert.match(r.stdout, /No API key\. Set ANTHROPIC_API_KEY/);
    assert.match(r.stdout, /^ready\tmock\tnone\t/m);
  });
});

test('run and start exit codes say how the run ended', () => {
  withHome((home) => {
    // A turn budget of 1 can't finish three tasks: the run stops itself and the exit code is 1.
    const r = orchez(home, ['run', 'make a thing', '--agents', '2', '--max-turns', '1', '-y']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /! Stopped/);
    assert.match(r.stdout, /› Continue: `orchez start r[0-9a-f]{10}`/);
    // A draft started later runs to the end: exit 0.
    const plan = orchez(home, ['plan', 'make another thing', '--agents', '2']);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /› Edit a job card: `orchez edit r[0-9a-f]{10} <agent>`/);
    const start = orchez(home, ['start', 'last']);
    assert.equal(start.status, 0, start.stdout + start.stderr);
    assert.match(start.stdout, /! Done, not tested/);
  });
});

test('bad flag values are usage errors with the rule spelled out', () => {
  withHome((home) => {
    const r = orchez(home, ['run', 'x', '--max-turns', 'lots', '-y']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--max-turns must be a whole number from 1 to 10000, not "lots"/);
    const p = orchez(home, ['run', 'x', '--provider', 'claude', '-y']);
    assert.equal(p.status, 2);
    assert.match(p.stderr, /Unknown provider "claude"/);
    assert.match(p.stderr, /orchez providers/);
    assert.equal(orchez(home, ['runs']).stdout, '', 'nothing was planned');
  });
});

test('orchez open serves the result page read-only on 127.0.0.1 until Ctrl-C', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  try {
    assert.equal(orchez(home, ['run', 'make a page', '--agents', '2', '-y', '-q']).status, 0);
    const none = orchez(home, ['open', 'last']);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /has no web page in its result/);
    assert.match(none.stderr, /Open the result folder instead/);
    const main = join(home, 'runs', readdirSync(join(home, 'runs'))[0], 'main');
    writeFileSync(join(main, 'index.html'), '<h1>hi</h1>');
    const child = spawn(process.execPath, [BIN, 'open', 'last'], { env: cleanEnv(home, { ORCHEZ_NO_BROWSER: '1' }) });
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    const url = await new Promise<string>((res, rej) => {
      const t = setTimeout(() => rej(new Error(`no address in: ${out}`)), 20_000);
      child.stdout.on('data', () => {
        const m = /http:\/\/127\.0\.0\.1:\d+\/index\.html/.exec(out);
        if (m) {
          clearTimeout(t);
          res(m[0]);
        }
      });
    });
    assert.match(out, /Serving .*\/main \(read-only\)/);
    assert.equal(await (await fetch(url)).text(), '<h1>hi</h1>');
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    const code = await new Promise<number | null>((res) => {
      child.once('exit', (c) => res(c));
      child.kill('SIGINT');
    });
    assert.equal(code, 0);
    await assert.rejects(fetch(url));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
