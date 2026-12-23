> **Archived (December 2026).** Orchez is no longer developed. I tested whether a team of agents writes better code than one well-prompted Claude Code session: on held-out bug fixes, on a 10-issue backlog, and on two large multi-file changes. It didn't. One good session matched or beat it at about half the cost. v0.3.0 stays on npm and still works, but for most work I'd use your agent CLI directly.

# Orchez

Describe the job, meet your team. Orchez is a local app that plans a small team of AI agents for it and runs them on one shared board, where a teammate reviews the work (and with Claude Code, runs it) before it counts as done.

[![npm](https://img.shields.io/npm/v/orchez)](https://www.npmjs.com/package/orchez) [![CI](https://github.com/TanbirRamim/orchez/actions/workflows/ci.yml/badge.svg)](https://github.com/TanbirRamim/orchez/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/github/license/TanbirRamim/orchez)](LICENSE)

<a href="https://youtu.be/eHWBLKIXv0U"><img src="docs/media/review-loop.gif" width="100%" alt="A real Orchez run: the Tester opens the page, runs the computer-move code, and sends the task back because the game can't be played with the keyboard."></a>

A real run with Claude Code, sped up: the Tester runs the code and sends a task back because the game can't be played with the keyboard. [Watch the 2-minute video](https://youtu.be/eHWBLKIXv0U).

```sh
npx orchez serve
```

Needs Node 22.13 or newer and git. Then open http://localhost:4317. Orchez uses an AI you already have, such as a signed-in Claude Code, or an API key. No AI set up? Pick "Demo (no AI)" to watch how a run works.

[Website](https://orchez.tanbirramim.com) · [Replay a real run in your browser](https://orchez.tanbirramim.com/demo/) · [Video](https://youtu.be/eHWBLKIXv0U) · [Troubleshooting](docs/troubleshooting.md)

## How it works

1. You describe the job in a sentence or two. The planner proposes the smallest team that fits and a list of tasks.
2. Each agent gets a job card: what it's for, what it does, its rules, who it hands work to and what "done" means. You can edit any card before the start or while the team works.
3. Agents pick up tasks from a shared board and message each other. Each one works in its own git worktree, and finished work is merged into one result folder.
4. A reviewer on the team checks finished tasks and sends them back with notes until they pass. A task that still fails after two rounds of fixes (you can change the limit), or a question for you, waits under "Needs you".
5. Checks run the work. With Claude Code, reviewers run commands in a sandbox, and Orchez opens web pages in a headless Chrome for them (Chrome or Chromium has to be installed). Each check says whether it ran the work, looked at the page or only read it.
6. The run ends as "Tested", "Partly tested" or "Done, not tested", with a list of what was checked and how. A check that passed with a reservation, or tests that fail now but passed before, make it "Done, with notes", with each note listed.

A run can start from an empty folder to build something new, or from a git repository of yours: the team works on a copy and hands the change back as a branch, and your checkout isn't touched. See [Work in an existing project](#work-in-an-existing-project).

A team is slower and costs more than one agent. An Orchez run with Claude Code cost about twice as much as plain Claude Code on small bug fixes in the rich library, taking two to four times as long, and about six times as much on harder multi-file tasks. What the extra time bought on those small fixes: every run passed the upstream fix's hidden test, broke nothing that worked before and added a regression test, and a separate checker ran the work before calling it tested. For a quick fix you'll check yourself, one agent is the better tool.

Orchez does not promise a good result. What it gives you is work you can see: who is doing what, what got reviewed, what was sent back and why. You can pause, step in with a message, edit a job card, add or remove an agent, and resume.

## Works with

Claude Code (your subscription) is tested end to end. Codex, Antigravity, Ollama and the API-key providers (Anthropic, OpenAI, Google Gemini, OpenRouter, Nebius Token Factory and any OpenAI-compatible server) are supported and marked experimental, because most of them have only run against test fakes so far. [Which AI it uses](#which-ai-it-uses) says how far each one has been tried.

## Status

Early and local only. 0.3 works in your own git repository and checks the work by clicking and typing in the page as well as running it. See "Not done yet" below before you rely on anything.

## Quick start

Orchez needs the built-in `node:sqlite`, which is why it wants Node 22.13 or newer. `npx orchez serve` prints where it is running and which AI providers are ready:

```text
  Orchez 0.3.0

  Local      http://localhost:4317
  Runs       ~/.orchez
  Providers  ✓ claude-cli, codex-cli · 8 more can be set up: npx orchez providers

  Press Ctrl-C to stop.
```

The `orchez` package on npm is the whole app in one file, with no dependencies to install. `npm install -g orchez` gives you a plain `orchez` command.

To work on Orchez itself, run it from a clone instead. You also need pnpm (no pnpm? Run `corepack enable` once):

```sh
git clone https://github.com/TanbirRamim/orchez
cd orchez
pnpm install
pnpm start          # builds the web UI and starts the daemon
```

In a clone, the commands below are `pnpm orchez …` instead of `npx orchez …`.

Open http://localhost:4317. Orchez picks an AI you already have, such as Claude Code if it's installed and signed in. Set the turn budget under the job box; it's the cap on how much a run can do. To see how a run works without any AI, pick "Demo (no AI)" in the AI list. Its files are stand-ins.

Orchez calls `git` from the PATH. You can point it somewhere else with `ORCHEZ_GIT=/path/to/git`.

Stuck during setup? See [Troubleshooting](docs/troubleshooting.md).

## The CLI

Almost everything in the UI also works from a terminal. Answering a team's question under "Needs you" still needs the web UI. The examples use a clone (`pnpm orchez`); with the npm package, type `npx orchez` or `orchez` instead:

```sh
pnpm orchez run "Make a tic-tac-toe game in a single index.html file" --provider claude-cli
pnpm orchez run "Fix the crash when the list is empty" --project ~/code/my-app
pnpm orchez handback last                # a project run's work as a branch, now
pnpm orchez runs
pnpm orchez status last                  # <run> is an id, the start of one, or "last"
pnpm orchez log last --follow
pnpm orchez card last builder --full
pnpm orchez edit last builder            # opens the job card in $EDITOR
pnpm orchez say last "Use plain CSS, no frameworks" --to builder
pnpm orchez pause last
pnpm orchez start last                   # continue
pnpm orchez open last                    # serve the result's web page and open it
```

`pnpm orchez --help` lists every command, and `pnpm orchez <command> --help` shows its flags and examples. Without `--provider`, `run` and `plan` use Claude Code, or another AI Orchez has tested; an experimental one (some charge per token) runs only when you name it. `--provider mock` runs the demo, which uses no AI. Here is a real run with Claude Code, 3 agents and a 12-turn budget, shortened (the colours and the live status line at the bottom don't show here):

```text
$ pnpm orchez run "Build a small unit converter web page ... Put the maths in convert.js so it works both in the page and in Node, and add test.js that checks convert.js with node's assert." --model sonnet --agents 3 --max-turns 12 -y
Planned with Claude Code (your subscription) in 14s
...
Tasks
  ○ todo  T1  Write the conversion maths and tests        Engine Builder → Checker
  ○ todo  T2  Build the page, its look and its behaviour  Interface Builder → Checker
  ○ todo  T3  Final check of the whole result             Checker, after T1, T2
  Needs about 7 turns (at least 5); the budget is 12.

15:57:25  Engine Builder ● Working on T1: Write the conversion maths and tests
15:57:25  Interface Buil ● Working on T2: Build the page, its look and its behaviour
...
15:57:55  Checker        ✓ Approved T1 (ran it): I reviewed convert.js and test.js, and test.js passes in Node. ...
15:57:55  Checker        · Orchez is opening index.html in a headless browser
15:57:58  Checker        · Opened index.html: no console errors
15:58:07  Checker        ! Asked for changes on T2 (ran it): T2 is not approved: app.js calls a global `Convert`
                           with functions such as kmToMiles, but convert.js exports `Converter.convert(value,
                           from, to)`. Every keystroke would throw a ReferenceError. ...
15:58:17  Interface Buil ✓ Finished T2: Fixed app.js to use Converter.convert(value, from, to) ...
15:58:34  Checker        ✓ Approved T2 (ran it): ...
15:58:45  Checker        ✓ Finished T3 (ran it): Ran test.js (passes), reviewed all five files and the page report ...

✓ Done · Every task is done, and the checks ran the work or opened the page.

   Tasks  3 of 3 done
   Turns  7 of 12
    Time  1m 20s
    Cost  $0.39 (API-equivalent; your plan covers it)
  Result  ~/.orchez/runs/rac2cfc3fd6/main

Checked
  ✓ T1  Write the conversion maths and tests · ran it, by Checker: Ran `node test.js` and it printed 'All tests
        passed' with exit 0. ...
  ✓ T2  Build the page, its look and its behaviour · ran it, by Checker: ... I did not see the interactive typing
        behaviour or the error message rendered.
  ...

› Open the page: pnpm orchez open rac2cfc3fd6
```

The two builders worked at the same time, and the checker sent the page back for a real bug: it called functions the maths file didn't have. Checks still don't type into the page, and the checker said so. Opening it afterwards showed 10 km as 6.21 mi and a clear message for "abc". A run where nothing was run or opened ends with "! Done, not tested" instead, and a demo run says it used no AI.

- **Cost** is the whole run: planning plus every agent turn, in the summary at the end of `run` and `log --follow`, and in the app's Result tab. With Claude Code or Codex on a subscription it's the API-equivalent price the CLI reports, which your plan covers; demo runs say they used no AI.
- In `run`, Ctrl-C once pauses (agents finish their current step) and twice stops. `-q` prints only the summary, and `-v` adds tool steps.
- Exit codes: 0 when every task is done, 1 when a run ends any other way or a command fails, 2 for a mistyped command or flag, and 130 after Ctrl-C.
- `runs`, `status`, `providers` and `log` take `--json`. Piped, `runs` and `providers` print tab-separated rows without colour, so `grep`, `cut` and `jq` work.
- Colour follows `NO_COLOR`, `FORCE_COLOR` and `--no-color`. Spinners only appear on a terminal.
- Shell completions: `pnpm orchez completion bash|zsh|fish`. For a plain `orchez` command anywhere, `npm install -g orchez`, or in a clone add `alias orchez="node /path/to/orchez/apps/cli/bin/orchez.mjs"` to your shell config.
- How the CLI looks and behaves, and why, is written down in [docs/CLI-STYLE.md](docs/CLI-STYLE.md).

The CLI and the daemon share one SQLite database in `~/.orchez` (set `ORCHEZ_HOME` to move it), so a run started in the terminal shows up live in the browser, and the other way round. Only one process drives a run at a time. If that process dies, the next one to look at the run takes it over.

## Where the work goes

Each run gets a folder in `~/.orchez/runs/<run>/`:

- `main/` is the merged result. This is the folder to open. Look, but don't edit files there while the team is working: Orchez merges into it, so it pauses the run if it finds unsaved changes and tells you which files. Copy the folder if you want to change things.
- `main/.team/agents/<agent>.md` is each agent's job card, with the same frontmatter Claude Code uses for agent files plus a `rev` number.
- `worktrees/<agent>/` is where each agent works, on its own branch.

The run's git history shows every agent's commits and every merge.

## Work in an existing project

Point Orchez at a git repository and the team works on your code instead of an empty folder. In the app, click **Work in an existing project** under the job box and type the folder; in a terminal, add `--project <folder>` to `run` or `plan`.

- **What it needs.** A git repository inside your home folder with at least one commit and nothing uncommitted. A dirty repository is refused with the files that changed and what to do (`git stash` or commit them). A folder that isn't a repository is refused with the three commands that make it one. To allow other places, set `ORCHEZ_PROJECT_ROOTS` to a list of folders (separated like `PATH`). Projects over 100,000 files are refused.
- **What the team sees.** Orchez copies your last commit into the run's own `main/` (a clone, not a worktree, so nothing is written into your `.git` while the team works). The planner gets the file tree, the README, build files such as `package.json`, `pyproject.toml` or `Cargo.toml`, `CONTRIBUTING.md`, and the test command Orchez found. Agents are told to keep the project's style and change only what the job needs.
- **What comes back.** When the run is done, the changes are one commit on top of the commit the team started from, on a new branch `orchez/<job>` in your repository. Your checked-out branch, your files and your index aren't touched. The app's Result tab lists only the changed files, with a diff, and shows the commands to look at the branch, merge it, or delete it. A name that's taken gets `-2`, `-3`; a branch you deleted is made again. `orchez handback <run>` (or **Make the branch now**) hands back what the team merged so far, from a run that is paused, stopped or still going.
- **Dependencies.** An ignored `node_modules`, or a `.venv`, `venv` or `env` with a `pyvenv.cfg`, is linked into the folder of every agent that runs code in Claude Code's sandbox, so tests run without installing anything. Agents can read these folders but not change them. Without that sandbox (`--no-verify`, `--allow-shell`, other providers) nothing is linked, so an install can't reach your project. Test runs' caches (`__pycache__`, `.pytest_cache`, `.next` and the like) are never committed.
- **Python versions and checkers.** For a Python project that runs code in the sandbox, Orchez itself prepares the Python versions `pyproject.toml` supports (from `requires-python` and its classifiers), each with the project's dependencies and pytest, plus the checkers its config names (mypy, ruff, flake8, black, isort, pylint), with [uv](https://docs.astral.sh/uv/). It does this before the agents start and outside their sandbox. It downloads only Python itself and ready-built wheels, never runs a package's build scripts, and keeps them in a cache (`~/Library/Caches/orchez/toolchains` on a Mac; `ORCHEZ_TOOLCHAIN_CACHE` moves it). Agents can run them but not change them, and still have no network. Without uv, with `--allow-shell`, on Windows, or with `ORCHEZ_TOOLCHAINS=off`, nothing is prepared.
- **Done when.** The planner writes the job's acceptance criteria: what the finished work must do, including the cases an obvious fix would miss and the docs that must stay true. When the job asks to match something that exists ("the same way as options"), a criterion says what that thing does today, from its code, and how to compare the two side by side. With Claude Code the planner reads the project to find out, with read-only tools. Reviews and the final check tick each one with evidence. A criterion no check confirmed, or one that isn't met, makes the run "Done, with notes".
- **A suggested approach is weighed, not followed.** When the job says how to do it, the maker lists the alternatives and their pitfalls, tries the one it picks, and says why; the review checks that choice for side effects.

What it doesn't do yet:

- Untracked files and the contents of submodules aren't copied. Orchez warns before the run.
- Projects that use Git LFS are refused for now.
- A dependency that has to write into `node_modules` or the venv at test time (some build caches, `pip install -e` in the sandbox) fails, because those folders are read-only to agents. An editable install in your venv points at your checkout, not the team's copy, so the team's tests import your unchanged code or can't read it at all: install the project normally, or run with `--no-verify`.
- Workspaces (pnpm, npm or yarn) whose `node_modules` link to other packages of the repository (those links lead to your checkout, not the team's copy), Rust and Go projects that fetch crates or modules, and anything else that needs the network or caches in your home folder, won't build in the sandbox. Python is the exception: Orchez prepares its versions and checkers beforehand (see above), as long as every dependency has a wheel.
- It never merges, pushes or opens a pull request. That stays with you.

## Which AI it uses

| Provider | How you pay | State |
|---|---|---|
| Claude Code (`claude -p`) | your Claude subscription | works, tested end to end |
| Codex (`codex exec`) | your ChatGPT plan | works on small real jobs (reads, writes and reviews files with shell access off); not yet tried with `--allow-shell` or on a large project (marked experimental) |
| Antigravity (`agy`) | your Google AI plan | built from the official docs and tested against a fake `agy`; never run against the real CLI (marked experimental) |
| Ollama | free, local | written and unit-tested with faked HTTP replies; not tried against a real Ollama (marked experimental) |
| Anthropic API (`anthropic`) | your API key | built on the official SDK; tested against a local fake API, not yet on a paid run (marked experimental) |
| OpenAI API (`openai`) | your API key | same |
| Google Gemini API (`google`) | your API key | same |
| OpenRouter (`openrouter`) | your API key | same |
| Nebius Token Factory (`nebius`) | your API key | same |
| Any OpenAI-compatible server (`openai-compatible`) | your key, or none for local servers | same |
| Demo (no AI) | nothing | a fake team that makes stand-in files, used by the tests and for demos (`--provider mock`) |

### API keys

Set the key in the environment Orchez runs in, then start it:

```sh
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, NEBIUS_API_KEY
npx orchez serve               # or pnpm start in a clone
```

| Provider | Key | Default model | Change the model |
|---|---|---|---|
| Anthropic | `ANTHROPIC_API_KEY` | `claude-sonnet-5-5` | `ORCHEZ_ANTHROPIC_MODEL` |
| OpenAI | `OPENAI_API_KEY` | `gpt-6.2-sol` | `ORCHEZ_OPENAI_MODEL` |
| Google Gemini | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-3.8-flash` | `ORCHEZ_GEMINI_MODEL` |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter/auto` | `ORCHEZ_OPENROUTER_MODEL` |
| Nebius Token Factory | `NEBIUS_API_KEY` | `meta-llama/Llama-3.3-70B-Instruct` | `ORCHEZ_NEBIUS_MODEL` |
| OpenAI-compatible | `ORCHEZ_OPENAI_COMPAT_API_KEY` (optional) plus `ORCHEZ_OPENAI_COMPAT_BASE_URL` | none, you name one | `ORCHEZ_OPENAI_COMPAT_MODEL` |

You can also type a model in the box next to the provider picker, or pass `--model` on the CLI. Once a key is set, the provider shows up in the picker. "Test connection" in the provider list, or `pnpm orchez providers --test`, checks the key with a free request that generates no tokens.

Orchez never stores keys: not in its database, not in `~/.orchez`, not in logs. Error messages are scrubbed of anything key-shaped. A rate limit or server error is retried up to 3 times with backoff, and the feed says so. Anything else pauses the run with a sentence saying what went wrong. Keeping a key in an environment variable has risks; [DECISIONS.md](DECISIONS.md#api-keys-where-they-live-and-the-risks) lists them.

### Subscriptions: the rules Orchez keeps

Orchez only uses a subscription by running the official CLI that you installed and signed in to yourself. It never reads, copies or reuses login tokens, and it never calls a vendor's API with your subscription.

For Claude Code that means:

- It runs `claude -p` with your normal login. It never passes `--bare`, because that ignores the subscription login.
- It removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the child's environment, so a stray key can't quietly bill an API account instead.
- Agents get `--safe-mode`, `--strict-mcp-config` and `--no-session-persistence`, and file tools only (Read, Write, Edit, Glob, Grep), confined to their worktree by `--restricted`. Planning calls get no tools at all.
- The status screen shows only "Signed in with subscription", never your email.

For Codex:

- It runs `codex exec --json` with your saved ChatGPT login. It never passes an API key, `--yolo`, `--dangerously-bypass-approvals-and-sandbox` or `danger-full-access`.
- It removes `CODEX_API_KEY`, `OPENAI_API_KEY` and `OPENAI_BASE_URL` from the child's environment, because `codex exec` prefers `CODEX_API_KEY` over your ChatGPT login.
- Agents run with `--sandbox workspace-write` (writes only inside the agent's folder, no network) and `approval_policy="never"`, because exec mode can't ask you anything. Shell commands are switched off (`features.shell_tool=false` and `features.unified_exec=false`) unless you pass `--allow-shell`. Planning calls use `--sandbox read-only`.
- Codex opens files only through its shell, so with shell access off it can't read them. Its briefing then includes the text of the project's files (up to 100,000 characters; bigger files are listed by name only), the way the API-key providers get them. It still edits files with its own patch tool.
- `--ignore-user-config` keeps your own MCP servers, profiles and model provider out of agent turns. Codex still signs in from `~/.codex` as usual.
- If `codex login status` says you're signed in with an API key, the provider list says so: those runs bill your OpenAI API account, not your plan.

For Antigravity:

- It runs `agy --output-format stream-json --input-format stream-json` with your cached Google sign-in, and sends the job card and briefing on stdin, not as an argument that other users could read with `ps`. It never passes `--dangerously-skip-permissions`.
- Agents run in `--mode accept-edits`: file edits in the agent's folder are allowed, commands are not. With `--allow-shell` it uses `--mode auto --sandbox`, so commands run in Antigravity's terminal sandbox.
- It removes `GEMINI_API_KEY` and `GOOGLE_API_KEY` from the child's environment. If your Antigravity settings say `modelProvider: "gemini"`, the run pauses and tells you, instead of billing the Gemini API.

Both are killed as a whole process group when you stop a run or a turn times out, so commands they started stop too. A planning call runs in an empty temporary folder, never in the folder Orchez was started from.

The provider list shows each subscription CLI as "Signed in", "Not signed in" or "Not installed", with the steps to set it up and a "Check again" button. `pnpm orchez providers` prints the same steps.

### Shell access (`--allow-shell`)

Shell access is off by default. With it off, Claude Code agents can only read and write files in their own worktree. Turning it on gives them the `Bash` tool, and that is not confined: **agents can run any command on your computer, with your permissions.** That includes deleting files, using your network and reading anything your account can read. Turn it on only for jobs you would let a stranger run in your terminal.

- In the CLI, `--allow-shell` asks you to type "yes" (or pass `-y` too).
- The daemon refuses shell access over its API unless you started it with `npx orchez serve --allow-shell` (or `pnpm start --allow-shell`). A web page or a script can't turn it on by itself.
- Codex and Antigravity (both experimental) follow the same setting. With it off, Codex's shell tool is switched off and Antigravity runs in a mode that refuses commands. With it on, their commands run inside the vendor's own sandbox (for Codex: writes only in the agent's folder, no network), which is tighter than Claude Code's Bash.

### Checks that run the work

Agents don't only read the work. With Claude Code, the makers who write it and the reviews and check tasks (a tester's tests, the final check) get a `Bash` tool inside Claude Code's own sandbox (Seatbelt on macOS, bubblewrap on Linux), set up by Orchez for that one turn. Makers run their own code and tests before they hand work over, so a review isn't the first time anything runs; reviews and checks run it again:

- Commands can write only in the agent's own folder and Claude Code's own temp folder (`/tmp/claude-<uid>`). The run's result folder, its `.git` and the folder's `.git` pointer stay read-only.
- They can't read your home folder, `~/.ssh`, `~/.aws`, `~/.config`, keychain files, the Orchez database, other runs or Orchez's temp files. The project, and the Node or Python on your `PATH`, stay readable, and so do a project run's linked `node_modules` or venv. A Node or Python from a version manager that works through shims (pyenv, rustup) may not run, because its files are in your home folder.
- There's no network, not even to Orchez on `127.0.0.1`. Environment variables that look like secrets (`*_TOKEN`, `*_KEY`, URLs with a password) are removed.
- If the sandbox can't start, the command doesn't run. Nothing falls back to running unsandboxed.

When the result has a web page, Orchez opens it for the reviewer in its own headless Chrome, at a desktop size and a phone size. The page can load only its own files: the internet, name lookups, WebRTC and every other port on your computer are blocked, and `alert()` boxes are answered. The reviewer gets the console errors, blocked requests, the text and controls on the page, layout problems and two screenshots. Orchez clicks nothing, so this shows how the page loads, not whether every button works.

Every check says how it was done: ran it, looked at the page, or read only. Orchez holds the claim against what happened on that turn: "I ran the tests" from a turn that ran no command counts as reading only, and the feed says so. A run where nothing was run or opened finishes as **Done, not tested**, in amber, not green. The Result tab and the CLI summary list what was checked and how, what wasn't, and any question the team still has for you. `orchez open <run>` and the **Open the page** button serve the result on `127.0.0.1`, read-only, on a port of its own.

### Lean runs and test evidence

In your project, the team doesn't run the whole test suite over and over:

- While the planner thinks, Orchez runs the project's test command once on the commit the run started from, in a sandbox of its own (macOS only so far): no outgoing connections beyond this computer and none to Orchez's own ports, no reads of your home folder or other runs, no keychain, no opening apps, writes only in its folder. If the run is stopped first, it runs again when the run goes on; if the run finishes first, it says so. Tests that already failed then are listed for every agent as **already failing before this run**, and never counted against the team. If the suite can't run there, the finish says so, and old and new failures can't be told apart.
- When a maker hands work over, Orchez runs the whole suite on exactly that code itself, in the same sandbox, if the starting commit's run took under two minutes; otherwise the maker runs it once, with exactly the project's test command, after its last change. Either run is recorded against the tree of the commit the turn produced. A review of exactly that code gets the result and doesn't run everything again; its "ran it" then names whose run it relied on. Any change makes a new tree, so a run never counts for code it didn't see. Two runs of the same code that disagree mark the suite as flaky, and neither is relied on.
- A one-task job (one bug fix, say) in a project with a test command skips its separate final check when the whole suite passed on exactly the code the review approved and the run ends with, run by the reviewer or by Orchez, with at least as many tests as on the starting commit. Old failures keep the check: a runner that stops at the first failure would never have run the tests after it. A review that only relied on the maker's own run, or ran some other command, doesn't count either. The board and the finish say what was skipped and why.
- Only pytest, jest and vitest results get reuse with old failures and can skip the final check, because only their output names every test in full and counts what passed, failed and was skipped. A green run of go, cargo or `node --test` is shown to the review as passing, with a warning that a skipped or removed test can't be seen, and the final check always runs.
- A run that changes what the test command runs (`package.json`, a jest or vitest config, pytest's settings or a `conftest.py`, `Cargo.toml`, a Makefile) is never relied on, and neither is a maker's run in a folder holding build output git ignores (`.next/`, `*.tsbuildinfo`).
- A run only counts when it finished and printed results Orchez can read: a test command started in the background, or run after a `cd` elsewhere or an `export` in an earlier call, isn't evidence.
- Tests that fail on the final code and can't be compared with the starting commit (its run failed, was stopped, or there is no sandbox) are a note too, never a quiet green.

A check that passes but has a reservation (a change in behaviour, an edge case, something it couldn't confirm) lists it, and so does Orchez for tests that fail now but didn't before, or flaky ones. Each note is **blocking**, **worth a look**, or **info**. A blocking or worth-a-look note ends the run as **Done, with notes**, in amber, with the note on the Result screen and in the CLI summary. Info notes (the check couldn't build the docs here, something is the same on the starting code) leave it green and are folded away; `orchez log <run> --verbose` lists them. An unmet criterion is always blocking, and a criterion nobody confirmed, or new tests that can't fail without the change, are always worth a look.

Only Claude Code gets this sandbox. Codex and Antigravity checks run code only when you turn on shell access for the run, and then in the vendor's own sandbox, which still reads the whole disk. The API-key and Ollama providers can't run anything. With those, checks read the work (they still get Orchez's look at the page), and the finish says so. To turn all of this off for a run, pass `--no-verify`. Linux needs `bubblewrap` and `socat` installed (`sudo apt install bubblewrap socat`); without them, checks read only.

## How a run works

1. **Plan.** The planner asks the AI for the smallest team that does the job well, as JSON: usually a maker and a checker, one maker per part for bigger jobs, reviews only where a second look adds something, and a final check. It is told what agents can and can't do and the turn budget. Before you start, the plan shows how many turns it is likely to need, and says so when that's more than the budget. If the reply can't be used after two tries, Orchez falls back to a simple maker and checker plan and tells you.
2. **Pick work.** Each round the scheduler hands out reviews first, then fixes, then new tasks whose dependencies are done, up to the parallel limit.
3. **Turn.** The agent gets its job card as the system prompt and a briefing with its task, the board, its unread messages and the files. It ends with a short JSON report: what it did, messages to send, and a verdict if it was reviewing or checking (`approve`, or `changes` with what to fix). Anything else is asked about once; notes beside an approval are shown to you as a remark. Only an approval vouches for the work: a check that gives no verdict reopens nothing, but doesn't count as checked.
4. **Merge.** Its worktree is committed and merged into `main`. If the merge conflicts, the merge is aborted and the task goes back to the agent, who resolves it from its own worktree.
5. **Review.** A finished task with a reviewer goes to review. "Changes" sends it back with the notes. After too many rounds (2 by default) it goes to "Needs you" on the board.
   **Questions.** When an agent asks you something, its task waits under "Needs you" until you answer, even if the agent said it was done. Your answer is recorded on the task and shown to every later turn in the run, so the reviewer and the final check see it too.
6. **Stop.** The run ends when every task is done, the turn budget runs out, or you pause or stop it. "Continue" on a run that used its budget asks how many more turns to add (it suggests what the open tasks are likely to need); `orchez start --more-turns <n>` does the same, and also adds turns to a paused, stopped or draft run. A budget can't go above 1000 turns.

When an AI call fails, crashes or times out, the task is put back and the run pauses with a note saying what happened. The API-key providers retry a rate limit or a server error up to 3 times, and the feed shows each retry. Nothing else is retried behind your back.

If planning fails (a missing key, a used-up limit, a CLI that isn't signed in), the run shows the reason and a **Plan again** button. Fix the cause, then plan the same job again without typing it out again. In the terminal, `orchez start <run>` does the same.

## Tests

```sh
pnpm test         # 396 tests, all against the mock provider, fake CLIs or a local fake API server; no AI calls
pnpm typecheck
```

The API-key providers run through their real SDKs against a scripted HTTP server on 127.0.0.1, with replies copied from each vendor's docs (the doc URL is in each fixture). Every provider is checked for a streamed success, a bad key, 429 then success, repeated 5xx, a hung request, a stream that goes silent, stop mid-request, malformed JSON, a context-length error, an empty reply and a reply cut off at the output limit.

Codex and Antigravity run against fake `codex` and `agy` scripts that are put on the PATH, so Orchez finds and starts them exactly as it would the real ones. They replay transcripts copied from each vendor's docs and, for Codex, from its open-source event types; every fixture names its source, and the few places where the docs give no exact wording are marked as assumed (`packages/core/test/fixtures/cli/`). Each one is checked for success, not signed in, a used-up plan, a crash, a hang past the timeout, malformed output, stop mid-turn (including a CLI that ignores SIGTERM and a command it started that keeps running), and a full run through the engine.

They cover the failure paths, not just the happy path: a provider that crashes, hangs past its timeout or returns broken output; the daemon killed with `kill -9` mid-run and restarted (the run picks up and finishes); two agents editing the same file at once; a job card edited while that agent is working; pause from a second process; stop in the middle of a turn; budget, blocked tasks and removing an agent with open work.

The app's tests build the web app and drive it in headless Chrome. They are skipped if Chrome isn't installed; set `ORCHEZ_CHROME` to its path if it's somewhere unusual.

The sandbox gets a real check too, but it uses your Claude usage, so it only runs when you ask: `ORCHEZ_REAL_CLAUDE=1 pnpm --filter @orchez/core test`. It drives the signed-in `claude` through Orchez's own settings with a probe script and checks that reading your home folder, credentials and other runs, writing outside the agent's folder, the network and secret environment variables are all blocked, while `node` and `python3` still run.

### Real smoke test

This one costs a little of your Claude usage, so it isn't part of `pnpm test`:

```sh
pnpm orchez run "Make a tic-tac-toe game in a single index.html file (HTML, CSS and JS inline). Two players take turns, show whose turn it is, detect wins and draws, and have a restart button." --provider claude-cli --model sonnet --max-turns 16 -y
```

The last real run planned three agents and six tasks and finished in 11 turns, about two minutes. To check a result like that one, `scripts/smoke/check-tictactoe.mjs` plays the game in jsdom. It expects the element names that run used (`.cell`, `#status`, `#restart`), so a new run may need small changes to the script:

```sh
npm i --no-save jsdom
node scripts/smoke/check-tictactoe.mjs ~/.orchez/runs/<run>/main/index.html
```

## Not done yet

- The API-key providers have not done a paid run yet. Their request URLs and key handling were checked against the live services with fake keys (a free 401), but no real reply has come back from any of them. Ollama has never been run against a real Ollama.
- Codex has done two small real runs with Codex 0.160.0 and a ChatGPT sign-in. In the second, one agent wrote a file, a teammate reviewed it, the next task read it and wrote a result from it, and that was reviewed too: 4 turns, a correct result. With shell access off it ran no commands, and nothing was left running. It stays marked "Experimental" because it hasn't been tried with `--allow-shell`, on a project bigger than its briefing can hold, or through a used-up plan, whose error wording comes from its source code rather than a real run.
- Antigravity has never run a real turn. Things only a real run can confirm:
  - Antigravity: that it reads the job card from stdin as its headless docs describe (`--input-format stream-json`), the parameter names of its file tools (the docs only show `run_command`), the wording of its sign-in, quota and permission messages (the docs promise them but don't quote them), and whether a worktree counts as a trusted workspace without a prompt.
  - Antigravity: if a CLI prints plain text instead of JSON events, Orchez uses that text as the reply. An exit with no output at all is treated as a failure, because before version 1.1.1 that is how a failed request (often a used-up quota) looked.
  - Antigravity's `auto` mode needs its terminal sandbox and a personal account. Where it isn't available, the CLI falls back to its default mode, and with `--allow-shell` file edits may then be refused.
- Agents can't use the internet, so research jobs rely on what the model already knows.
- The sandboxed checks were tried on macOS (Claude Code 2.1). On Linux they rely on Claude Code's bubblewrap sandbox, which hasn't been tried with Orchez yet.
- The desktop app is still a beta, and its builds aren't signed yet. [desktop-v0.3.0-beta.1](https://github.com/TanbirRamim/orchez/releases/tag/desktop-v0.3.0-beta.1) says how to open them.
- Tested on Node 22 and 24, on macOS, Linux and Windows (CI runs all six). An older Node stops with a message saying which version is needed. On Windows, checks read the work and open the page but don't run it, because Claude Code's sandbox is macOS and Linux only, and nobody has done a real run there yet.

Smaller known problems are listed in [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

## Layout

```
packages/core   engine, store, git worktrees, planner, protocol, providers
apps/cli        the orchez command
apps/daemon     HTTP + live events API on 127.0.0.1:4317, serves the web UI
apps/web        React UI
```

Why things are built the way they are is in [DECISIONS.md](DECISIONS.md).

## Contributing

Orchez is open for contributors. Good places to start are the [good first issues](https://github.com/TanbirRamim/orchez/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) and the [roadmap](ROADMAP.md). Comment `/claim` on an issue to take it. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the test commands and how reviews work.

Questions go to [Discussions](https://github.com/TanbirRamim/orchez/discussions), bugs to [issues](https://github.com/TanbirRamim/orchez/issues/new/choose), and security problems to [SECURITY.md](SECURITY.md). Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

Thanks to everyone who has contributed: [@adarshcode007](https://github.com/adarshcode007) (narrow-screen sidebar #13, renames in job cards #14), [@TariQMah](https://github.com/TariQMah) (troubleshooting page #15).

## License

[MIT](LICENSE)

Also by Tanbir: [Open Source Radar](https://tanbirramim.github.io/open-source-radar/), beginner issues from active projects.
