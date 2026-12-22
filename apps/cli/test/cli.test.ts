import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
    assert.match(r.stdout, /› Open the result folder: `(open|xdg-open|start|explorer) .*[\\/]main`/);
    assert.match(r.stdout, /Tasks {2}3 of 3 done/);
    assert.match(r.stdout, /Turns {2}\d+ of 24/);
    assert.match(r.stdout, /Result {2}.*[\\/]main/);
    assert.match(r.stderr, /Planning a team with Demo \(no AI\)/);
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
    const r = orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '-y', '-q']);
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
    const r = orchez(home, ['run', 'make a thing', '--provider', 'mock', '--agents', '2', '--max-turns', '1', '-y']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /! Stopped/);
    assert.match(r.stdout, /› Continue with \d+ more turns: `orchez start r[0-9a-f]{10}` \(or `--more-turns <n>`\)/);
    assert.match(r.stdout, /This plan needs at least 5 turns, but the budget is 1/);
    // A draft started later runs to the end: exit 0.
    const plan = orchez(home, ['plan', 'make another thing', '--provider', 'mock', '--agents', '2']);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /› Edit a job card: `orchez edit r[0-9a-f]{10} <agent>`/);
    const start = orchez(home, ['start', 'last']);
    assert.equal(start.status, 0, start.stdout + start.stderr);
    assert.match(start.stdout, /! Done, not tested/);
  });
});

test('bad flag values are usage errors with the rule spelled out', () => {
  withHome((home) => {
    const r = orchez(home, ['run', 'x', '--provider', 'mock', '--max-turns', 'lots', '-y']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--max-turns must be a whole number from 1 to 1000, not "lots"/);
    const p = orchez(home, ['run', 'x', '--provider', 'claude', '-y']);
    assert.equal(p.status, 2);
    assert.match(p.stderr, /Unknown provider "claude"/);
    assert.match(p.stderr, /orchez providers/);
    assert.equal(orchez(home, ['runs']).stdout, '', 'nothing was planned');
  });
});

test('orchez open serves the result page read-only on 127.0.0.1 until Ctrl-C', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  let child: ChildProcess | undefined;
  try {
    assert.equal(orchez(home, ['run', 'make a page', '--provider', 'mock', '--agents', '2', '-y', '-q']).status, 0);
    const none = orchez(home, ['open', 'last']);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /has no web page in its result/);
    assert.match(none.stderr, /Open the result folder instead/);
    const main = join(home, 'runs', readdirSync(join(home, 'runs'))[0], 'main');
    writeFileSync(join(main, 'index.html'), '<h1>hi</h1>');
    // Windows has no Ctrl-C for another process: stop it over IPC there, as the desktop app does.
    const win = process.platform === 'win32';
    child = spawn(process.execPath, [BIN, 'open', 'last'], {
      env: cleanEnv(home, { ORCHEZ_NO_BROWSER: '1' }),
      stdio: ['ignore', 'pipe', 'pipe', ...(win ? (['ipc'] as const) : [])],
    });
    let out = '';
    child.stdout!.on('data', (b: Buffer) => (out += b.toString()));
    const url = await new Promise<string>((res, rej) => {
      const t = setTimeout(() => rej(new Error(`no address in: ${out}`)), 20_000);
      child!.stdout!.on('data', () => {
        const m = /http:\/\/127\.0\.0\.1:\d+\/index\.html/.exec(out);
        if (m) {
          clearTimeout(t);
          res(m[0]);
        }
      });
    });
    assert.match(out, /Serving .*[\\/]main \(read-only\)/);
    assert.equal(await (await fetch(url)).text(), '<h1>hi</h1>');
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    const running = child;
    const code = await new Promise<number | null>((res, rej) => {
      const t = setTimeout(() => rej(new Error('orchez open did not stop within 20s')), 20_000);
      running.once('exit', (c) => {
        clearTimeout(t);
        res(c);
      });
      if (win) running.send({ type: 'shutdown' });
      else running.kill('SIGINT');
    });
    assert.equal(code, 0);
    await assert.rejects(fetch(url));
  } finally {
    // A failed check must not leave the server running: it holds the database open (EBUSY on
    // Windows) and keeps the test file from ending.
    if (child && child.exitCode === null && child.signalCode === null) {
      const c = child;
      await new Promise((r) => {
        c.once('exit', r);
        c.kill('SIGKILL');
      });
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('without --provider, a run uses the AI that is set up, never the demo', () => {
  withHome((home) => {
    // nothing set up: a clear error, and the demo is offered by name only
    const none = orchez(home, ['run', 'make a page', '-y', '-q']);
    assert.equal(none.status, 1, none.stdout + none.stderr);
    assert.match(none.stderr, /No AI is set up on this computer/);
    assert.match(none.stderr, /--provider mock/);
    // a signed-in Claude Code (a fake one here) is picked, like the web app picks it
    const fake = fileURLToPath(new URL('../../../packages/core/test/fixtures/fake-claude.mjs', import.meta.url));
    const plan = orchez(home, ['plan', 'make a page'], { ORCHEZ_CLAUDE_BIN: fake });
    assert.match(plan.stderr, /Planning a team with Claude Code \(your subscription\)/);
    // only an experimental, pay-per-token AI set up: never picked silently, named in the hint
    const exp = orchez(home, ['run', 'make a page', '-y', '-q'], { ANTHROPIC_API_KEY: 'sk-ant-test-not-real' });
    assert.equal(exp.status, 1, exp.stdout + exp.stderr);
    assert.match(exp.stderr, /No AI that Orchez has tested is set up/);
    assert.match(exp.stderr, /--provider anthropic/);
    assert.equal(exp.stdout, '');
    // the demo says it is one
    const demo = orchez(home, ['run', 'make a page', '--provider', 'mock', '--agents', '2', '-y', '-q']);
    assert.equal(demo.status, 0, demo.stderr);
    assert.match(demo.stdout, /! Demo run: no AI was used, and the files are stand-ins\./);
  });
});

test('--more-turns: checked first, adds exactly that many, and is refused on a run with no team', () => {
  withHome((home) => {
    const first = orchez(home, ['run', 'write a readme', '--provider', 'mock', '--agents', '2', '--max-turns', '2', '-y', '-q']);
    assert.equal(first.status, 1, first.stderr); // stopped by its budget
    const id = /orchez start (r[0-9a-f]+)/.exec(first.stdout)![1];
    for (const bad of ['abc', '0', '1001', '2.5']) {
      const r = orchez(home, ['start', id, '--more-turns', bad, '-q']);
      assert.equal(r.status, 2, `${bad}: ${r.stderr}`);
      assert.match(r.stderr, /--more-turns/);
    }
    const more = orchez(home, ['start', id, '--more-turns', '3', '-q']);
    assert.doesNotMatch(more.stderr, /^error/m, more.stderr);
    assert.match(more.stdout, /Turns  \d of 5/);
    assert.equal(JSON.parse(orchez(home, ['status', id, '--json']).stdout).run.settings.maxTurns, 5);
    // a run whose planning failed has no team: say so before planning again (an AI call)
    const api = { ANTHROPIC_API_KEY: 'sk-ant-test-not-real', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' };
    const failed = orchez(home, ['plan', 'x', '--provider', 'anthropic'], api);
    assert.match(failed.stderr, /Could not reach Anthropic API/);
    assert.doesNotMatch(failed.stderr, /looks like a bug/, 'an unreachable AI is not a bug in Orchez');
    const fid = /^(r[0-9a-f]{10})\tfailed/m.exec(orchez(home, ['runs']).stdout)?.[1];
    assert.ok(fid, 'a run whose planning failed');
    const r = orchez(home, ['start', fid, '--more-turns', '3'], api);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--more-turns needs a team/);
    assert.doesNotMatch(r.stderr, /Planning again/);
  });
});

test('--allow-shell without -y off a terminal fails before looking for an AI', () => {
  withHome((home) => {
    const r = orchez(home, ['run', 'x', '--allow-shell']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--allow-shell/);
    assert.doesNotMatch(r.stderr, /No AI is set up/);
  });
});

test('on a Node older than 22.13, the reason comes before anything loads node:sqlite', () => withHome((home) => {
  // a Node without node:sqlite: loading it fails, as it does on Node 20
  const hook = `data:text/javascript,export async function resolve(s,c,n){if(s==="node:sqlite")throw new Error("ERR_UNKNOWN_BUILTIN_MODULE node:sqlite");return n(s,c)}`;
  const setup = `data:text/javascript,import{register}from"node:module";register(${JSON.stringify(hook)});Object.defineProperty(process.versions,"node",{value:"20.11.1"})`;
  const r = spawnSync(process.execPath, ['--import', setup, BIN, 'runs'], { cwd: home, env: cleanEnv(home), encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.split('\n')[0], 'error: Orchez needs Node 22.13 or newer (you have 20.11.1)');
  assert.doesNotMatch(r.stderr, /ERR_UNKNOWN_BUILTIN_MODULE/);
  // and the hook does break node:sqlite, so the test would catch a check that came too late
  const broken = spawnSync(process.execPath, ['--import', `data:text/javascript,import{register}from"node:module";register(${JSON.stringify(hook)})`, '-e', 'await import("node:sqlite")', '--input-type=module'], { encoding: 'utf8', timeout: 30_000 });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /ERR_UNKNOWN_BUILTIN_MODULE node:sqlite/);
}));

test('on a Node older than 22.13, a reason instead of a stack trace', () => {
  for (const [version, ok] of [['20.11.1', false], ['22.12.0', false], ['22.13.0', true], ['24.1.0', true]] as const) {
    const fake = `data:text/javascript,Object.defineProperty(process.versions,"node",{value:"${version}"})`;
    const r = spawnSync(process.execPath, ['--import', fake, BIN, '--version'], { encoding: 'utf8', timeout: 30_000 });
    if (ok) {
      assert.equal(r.status, 0, `${version}: ${r.stderr}`);
    } else {
      assert.equal(r.status, 1, version);
      assert.equal(r.stderr.split('\n')[0], `error: Orchez needs Node 22.13 or newer (you have ${version})`);
      assert.match(r.stderr, /^hint: install the current LTS/m);
      assert.doesNotMatch(r.stderr, /ERR_UNKNOWN_BUILTIN_MODULE|at /);
    }
  }
});

test('orchez run --project works in a git repository and hands the work back as a branch', async () => {
  const { git } = await import('@orchez/core');
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  const proj = mkdtempSync(join(tmpdir(), 'orchez-cli-proj-'));
  const env = { ORCHEZ_PROJECT_ROOTS: tmpdir() };
  try {
    writeFileSync(join(proj, 'README.md'), '# P\n');
    await git(proj, ['init', '-q', '-b', 'main']);
    await git(proj, ['add', '-A']);
    await git(proj, ['-c', 'user.name=P', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'first']);
    const r = orchez(home, ['run', 'Add notes to the project', '--project', proj, '--provider', 'mock', '--agents', '2', '-y'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /Working in .* from [0-9a-f]{7} \(main\), 1 files/);
    assert.match(r.stdout, /Branch {2}orchez\/add-notes-to-the-project \(\d+ changed files?; your checked-out branch wasn't touched\)/);
    // Windows names the folder in each git command (git -C '<path>') instead of a cd line first.
    const steps = process.platform === 'win32'
      ? /^Review it and merge it yourself\n {2}`git -C '.+' diff [0-9a-f]{7} orchez\/add-notes-to-the-project {3}# see every change`/m
      : /^Review it and merge it yourself\n {2}`cd .*`\n {2}`git diff [0-9a-f]{7} orchez\/add-notes-to-the-project {3}# see every change`/m;
    assert.match(r.stdout, steps);
    assert.match((await git(proj, ['branch', '--list', 'orchez/*'])).stdout, /orchez\/add-notes-to-the-project/);
    assert.equal((await git(proj, ['status', '--porcelain'])).stdout, '');
    const json = JSON.parse(orchez(home, ['status', 'last', '--json']).stdout);
    assert.equal(json.run?.project?.handback?.branch ?? json.project?.handback?.branch, 'orchez/add-notes-to-the-project');

    const again = orchez(home, ['handback', 'last'], env);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /Branch orchez\/add-notes-to-the-project in .*: \d+ changed files?\. Your checked-out branch wasn't touched\./);

    // A dirty project is refused before anything runs.
    writeFileSync(join(proj, 'README.md'), '# changed\n');
    const dirty = orchez(home, ['run', 'job', '--project', proj, '--provider', 'mock', '-y'], env);
    assert.equal(dirty.status, 1);
    assert.match(dirty.stderr, /uncommitted changes \(README\.md\)/);
    assert.doesNotMatch(dirty.stderr, /looks like a bug/, 'a project Orchez refuses is not a bug');
    // Outside the allowed folders (no ORCHEZ_PROJECT_ROOTS): refused too. The home folder is
    // another temp folder here, since the temp folder is inside the real one on Windows.
    const outside = orchez(home, ['plan', 'job', '--project', proj, '--provider', 'mock'], { HOME: home, USERPROFILE: home });
    assert.equal(outside.status, 1);
    assert.match(outside.stderr, /only opens projects inside your home folder/);
    // A run without a project has nothing to hand back.
    orchez(home, ['plan', 'job', '--provider', 'mock']);
    assert.match(orchez(home, ['handback', 'last']).stderr, /doesn’t work in a project of yours/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});
