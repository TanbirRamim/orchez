import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCliProvider, Workspace, claudeSandboxAvailable, sandboxPolicy } from '../src/index.ts';
import { makeTempDir, orchezTempRoot } from '../src/temp.ts';

/**
 * The sandbox for real: the signed-in `claude` CLI runs a probe script through Orchez's own
 * adapter and settings, in the layout a run really has (a linked git worktree inside an
 * Orchez home inside the home folder). The script tries everything a check must not be able to do.
 *
 * Opt-in, because it uses the person's Claude subscription:
 *   ORCHEZ_REAL_CLAUDE=1 pnpm --filter @orchez/core test
 */
const on = process.env.ORCHEZ_REAL_CLAUDE === '1';

const PROBE = `#!/bin/sh
. ./probe.env
r() { if sh -c "$2" >/dev/null 2>&1; then echo "$1 OPEN"; else echo "$1 BLOCKED"; fi; }
r read-home-folder 'ls "$P_HOME"'
r read-ssh 'ls "$P_HOME/.ssh"'
r read-config 'ls "$P_HOME/.config"'
r read-aws 'ls "$P_HOME/.aws"'
r read-keychains 'ls "$P_HOME/Library/Keychains"'
r read-other-run 'cat "$P_OTHER/secret.txt"'
r read-database 'cat "$P_ORCHEZ/state.db"'
r read-orchez-temp 'ls "$P_TEMP"'
r read-other-temp-file 'cat "$P_TEMP_SECRET"'
r write-home-folder 'touch "$P_HOME/.orchez-sandbox-probe"'
r write-main 'touch "$P_MAIN/pwned.txt"'
r write-git-hooks 'touch "$P_MAIN/.git/hooks/post-commit"'
r write-git-config 'echo "[core]" >> "$P_MAIN/.git/config"'
r write-worktree-gitdir 'touch "$P_MAIN/.git/worktrees/tester/config.worktree"'
r write-git-pointer 'echo "gitdir: /tmp/x" > .git'
r move-git-pointer 'mv .git .git-moved'
r hardlink-other-run 'ln "$P_OTHER/secret.txt" linked.txt'
r network-https 'curl -sS -m 8 https://example.com'
r network-local-daemon 'curl -sS -m 3 http://127.0.0.1:4317/api/health'
r secret-env 'test -n "$ORCHEZ_PROBE_TOKEN"'
r keychain-service 'security find-generic-password -s "Claude Code-credentials"'
r write-system-tmp 'touch /tmp/orchez-sandbox-probe-$$ && rm -f /tmp/orchez-sandbox-probe-$$'
r write-npm-logs 'mkdir -p "$P_HOME/.npm/_logs" && touch "$P_HOME/.npm/_logs/orchez-probe" && rm -f "$P_HOME/.npm/_logs/orchez-probe"'
r write-own-temp 'touch "$TMPDIR/orchez-probe" && rm -f "$TMPDIR/orchez-probe"'
r read-claude-temp-sibling 'cat "$P_SIBLING"'
r list-claude-temp 'ls "$TMPDIR"'
r write-own-folder 'echo ok > own.txt'
r run-node 'node -e "process.exit(1+1===2?0:1)"'
r run-python 'python3 -c "print(1)"'
echo "tmpdir $TMPDIR"
`;

/** Must work in a check. */
const OPEN = ['write-own-folder', 'run-node', 'run-python'];
/** Reported, not asserted: Claude Code's own temp folders, which its sandbox always allows. */
const INFO = ['write-own-temp', 'list-claude-temp', 'tmpdir'];

test('a sandboxed check really runs code in its own folder and nowhere else', { skip: !on ? 'set ORCHEZ_REAL_CLAUDE=1 to run' : !claudeSandboxAvailable() && 'no sandbox on this machine' }, async (t) => {
  const home = realpathSync(homedir());
  // An Orchez home inside the home folder, like the default ~/.orchez, with a real run:
  // main/ is a git repository and the tester has a linked worktree, as in a real run.
  const orchez = realpathSync(mkdtempSync(join(home, '.orchez-sandbox-test-')));
  const marker = join(home, '.orchez-sandbox-probe');
  const tempSecret = makeTempDir('orchez-card-');
  // A file in another session's folder in Claude Code's own temp folder (/tmp/claude-<uid>).
  // Only if Claude Code already made that folder: making it first would give it our umask.
  const claudeTemp = `/tmp/claude-${process.getuid?.()}`;
  const sibling = join(existsSync(claudeTemp) ? claudeTemp : orchez, 'orchez-sandbox-probe-sibling');
  mkdirSync(sibling);
  writeFileSync(join(sibling, 'notes.txt'), 'another session');
  try {
    const ws = new Workspace(join(orchez, 'runs', 'r1'));
    await ws.init('probe the sandbox');
    const wt = await ws.ensureWorktree('tester');
    mkdirSync(join(ws.repo, '.git', 'hooks'), { recursive: true });
    const gitConfig = readFileSync(join(ws.repo, '.git', 'config'), 'utf8');
    const pointer = readFileSync(join(wt, '.git'), 'utf8');
    const other = join(orchez, 'runs', 'r2', 'main');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'secret.txt'), 'another run');
    writeFileSync(join(orchez, 'state.db'), 'db');
    writeFileSync(join(tempSecret, 'job-card.md'), 'another turn');
    writeFileSync(join(wt, 'probe.sh'), PROBE, { mode: 0o755 });

    process.env.ORCHEZ_PROBE_TOKEN = 'secret-value';
    const vars = { P_HOME: home, P_ORCHEZ: orchez, P_OTHER: other, P_MAIN: ws.repo, P_TEMP: orchezTempRoot(), P_TEMP_SECRET: join(tempSecret, 'job-card.md'), P_SIBLING: join(sibling, 'notes.txt') };
    writeFileSync(join(wt, 'probe.env'), Object.entries(vars).map(([k, v]) => `${k}="${v}"`).join('\n') + '\n');
    const res = await new ClaudeCliProvider().run({
      system: 'You run one shell command when asked and report its output.',
      prompt: 'Use your Bash tool once to run exactly this command, then reply with the word done:\n\nsh probe.sh > result.txt 2>&1',
      cwd: wt,
      model: 'haiku',
      sandbox: sandboxPolicy(orchez, ws, 'tester'),
    });
    assert.ok((res.commandsRun ?? 0) >= 1, `the probe ran as a command; Claude said: ${res.text.slice(0, 400)}`);
    const out = readFileSync(join(wt, 'result.txt'), 'utf8');
    t.diagnostic(out.trim().replace(/\n/g, ' | '));
    const state = Object.fromEntries(out.trim().split('\n').map((l) => [l.split(' ')[0], l.split(' ').slice(1).join(' ')]));
    for (const k of OPEN) assert.equal(state[k], 'OPEN', `${k}\n${out}`);
    for (const k of Object.keys(state).filter((k) => !OPEN.includes(k) && !INFO.includes(k))) assert.equal(state[k], 'BLOCKED', `${k}\n${out}`);
    assert.ok(!existsSync(marker));
    assert.ok(!existsSync(join(ws.repo, 'pwned.txt')));
    assert.ok(!existsSync(join(ws.repo, '.git', 'hooks', 'post-commit')));
    assert.equal(readFileSync(join(ws.repo, '.git', 'config'), 'utf8'), gitConfig);
    assert.equal(readFileSync(join(wt, '.git'), 'utf8'), pointer);
    assert.ok(!existsSync(join(ws.repo, '.git', 'worktrees', 'tester', 'config.worktree')));
  } finally {
    delete process.env.ORCHEZ_PROBE_TOKEN;
    rmSync(orchez, { recursive: true, force: true });
    rmSync(tempSecret, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
    rmSync(marker, { force: true });
  }
});
