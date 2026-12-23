# Changelog

All notable changes to Orchez are written down here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Orchez follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version starts with 0, a minor release can include breaking changes; they are listed under "Changed" with what you need to do.

## [Unreleased]

## [0.3.0] - 2026-12-23

The quality of what the team hands you, and running where you work: your own repositories, Windows and Linux, and a desktop app.

### Added

- A desktop app for macOS (Apple silicon and Intel), Windows and Linux: Orchez in a window, with no terminal and no Node.js to install. It checks for git and the AI tools on first start, runs the engine inside the app (or uses an `orchez serve` that's already running), shows in the tray or menu bar whether a team is working or needs you, sends notifications, and keeps API keys in the system keychain. Builds are unsigned for now; the release notes say how to open them.
- Windows and Linux. Orchez runs on Windows 10/11 with Git for Windows, and CI runs every test on Windows, macOS and Ubuntu with Node 22 and 24.
- Checks click, type and press keys in the page. A review or the final check lists steps (click, type, press, wait for, expect, open), and Orchez runs them in its headless Chrome with a screenshot after each one. Orchez decides pass or fail, not the agent. A failing step sends the work back with the step, what Orchez saw and the screenshot; a final check that finds something wrong sends the finished task back to its owner and runs again after the fix. "Tried the page" is a new check method, and it counts only when every step passed and at least one clicked, typed or pressed something.
- Work in an existing project. Point Orchez at a git repository (**Work in an existing project** in the app, `--project <folder>` in the CLI) and the team works on a copy of its last commit. The planner sees the file tree, README, build files, CONTRIBUTING.md and the test command Orchez found. When the run is done, the changes come back as one commit on a new branch `orchez/<job>` in your repository; your checked-out branch and files are never touched. The Result tab shows only the changed files, with diffs, and the commands to merge or delete the branch. `orchez handback <run>` hands back a paused or stopped run's work. A dirty repository, a folder that isn't one, a repository mid-merge and projects outside your home folder (or `ORCHEZ_PROJECT_ROOTS`) are refused with what to do. An ignored `node_modules` or venv is linked, read-only, into the folders of agents that run code in the sandbox, so tests run. A second hand-back adds a commit on top of the first, so a branch you already merged only brings the new work.
- Lean runs in a project: the test suite runs once on the starting commit (macOS), so failures from before the run are listed as "already failing before this run" and never blamed on it. A review of exactly the code a maker ran the whole suite on reuses that run instead of running it again, and a one-task job skips a final check its review already did, when the suite passed on that code. The test sandbox connects to nothing beyond this computer and can't reach or take Orchez's own ports there, and Orchez drives its Chrome over a pipe (macOS and Linux), so it has no DevTools port. Only pytest, jest and vitest results get reuse with old failures and can skip the final check; other runners' green runs are shown as passing, and their final check always runs.
- **Done, with notes**: a check that passes with a reservation, tests that fail now but passed before, and flaky tests end the run in amber, with each note on the Result screen and in the CLI summary. Each note has a level: blocking, worth a look, or info. Only the first two make the run amber; info notes (a docs build that wasn't possible here, something outside the change) are folded away (`orchez log <run> --verbose` shows them). An unmet criterion is always blocking, and an unconfirmed criterion or a test that can't fail is always worth a look.
- **Done when**: the planner writes the job's acceptance criteria, reviews and the final check tick each one with evidence, and a criterion that isn't met or that no check confirmed makes the run "Done, with notes". The Result screen and the CLI summary show the checklist; `orchez plan` and `orchez status` list the criteria until the run is done. When the job asks to match something that exists ("the same way as options"), each criterion names what that reference does today and gives a check that runs the two side by side. With Claude Code the planner reads the project's code for this (read-only tools, no edits, no commands). Orchez checks the criteria before it takes the plan, and sends them back once if one can't be tried, a reference has no comparison, or a criterion covers fewer cases than its reference.
- When the job suggests how to do it ("this can be removed by moving the imports into TYPE_CHECKING blocks"), the maker treats that as one option: it lists the alternatives and their pitfalls, probes the one it picks and records why, and the review sees that record and probes the side effects itself.
- Python versions and checkers for the team. For a Python project whose agents run code in Claude Code's sandbox, Orchez prepares the versions `pyproject.toml` supports, each with the project's dependencies and pytest (no newer than the project's own venv has), plus mypy and the other checkers it configures, with uv, before the agents start. Only Python and ready-built wheels are downloaded, by Orchez outside the sandbox, into a cache the sandboxed agents can read but not change; they still have no network. With `--allow-shell` nothing is prepared. `ORCHEZ_TOOLCHAINS=off` turns it off (and it is off on Windows).
- A second look at maintainability: before a review or check, Orchez finds imports the change left unused or split, files still on a pattern it removed, and caches or other binary files the change adds, and asks the reviewer to look for doc sentences the change makes false. What the final code still has is a note.
- Proven tests: in a pytest project, Orchez runs a maker's new or changed test files on the starting code. The review hears which fail there and which can't tell the change from no change; new tests that all pass there are a note.
- The run's cost: planning plus every agent turn, with tokens and a per-agent breakdown, in the Result tab and the CLI summary.

### Changed

- Makers run code too. With Claude Code and checks on, every agent gets the sandboxed `Bash` that reviews and checks had, so work is run before it's handed over, not first by the reviewer. `--no-verify` still turns it off for everyone.
- The CLI's cost line now includes planning.
- Only an approving review or check vouches for work. A check that gives no verdict reopens nothing, but the tasks it looked at are no longer counted as verified by it.
- The final check waits for every work task. A task nobody reviewed, or whose review only read it, counts by the final check if that ran after it, and the run report says so in a new `inFinalCheck` field (the check's task id). This is separate from `coveredBy`, which marks a check skipped in a lean run.
- The planner writes shorter job cards (at most three items per list), which cut planning from about 11 to 9 seconds on a bug fix.

### Fixed

- No lost work when Claude Code leaves a command running. Once it has answered, Orchez waits 5 seconds and then stops what it left running, instead of waiting for the turn's time limit and throwing the answer away. A turn that runs out of time after it answered keeps the answer.
- Copying a project no longer fails now and then when git packs the repository in the background at the same moment: the copy is tried again.
- A project Orchez can't use is no longer called "a bug in Orchez" in the CLI.
- Orchez's own git commands no longer start git's background upkeep (`git maintenance`, automatic `gc`). Its lock in `.git/objects` could make deleting a run or copying a project fail.
- On Windows: runs no longer pause on every turn (git's long worktree paths are now matched with Windows' short temp paths), git, the agent CLIs and node are always started by full path rather than looked up in the agent's folder first, preview reads refuse symbolic links without `O_NOFOLLOW`, and `orchez serve` and `orchez open` stop on a shutdown message from the app as well as on Ctrl-C.
- Stopping a process left over from an Orchez that crashed can no longer end an unrelated program that has since been given its pid (Windows reuses pids within moments). Orchez signals it a second time only if the pid still has the start time it recorded. When something runs under the pid but its start time can't be read, it is left alone and the run's feed says so.
- A job card opened again right after saving no longer starts from the old version, which made its next save fail with "changed elsewhere". The result page server never reads through a link on Windows either.
- A question to you stays open until you answer it. An agent that asks you something and reports its task done in the same turn no longer closes the question: the task waits under "Needs you". Your answer is recorded on the task and every later turn in the run sees it, so the reviewer and the final check no longer reject work because "the answer isn't written down". Agents can also ask with a `question` field in their report.
- The Result screen's "The team asks you" lists only questions that are still open, not old "I'm blocked" messages you already answered.
- ⌘S (Ctrl+S) in a job card saves wherever focus is. After a click on empty space in the sheet it used to fall through to the browser's "Save page" and nothing was saved.
- Black's grammar and file caches are never committed into the result, like the other test and checker caches, even when the project doesn't ignore them. A benchmark run handed back three of these `.pickle` files. A cache the change adds anyway is a note; a new binary file is listed for information and the review is asked whether the job needs it.
- When git can't run, planning says what to do instead of failing with git's output: on a Mac, "Git needs the Xcode licence accepted. Run "sudo xcodebuild -license"…" or "Run "xcode-select --install"…" for missing Command Line Tools, and how to install git where it's missing. `orchez serve` warns about it at startup.

## [0.2.0] - 2026-12-20

Checks that run the work, an honest finish, and plans sized to the job.

### Added

- Checks that run the work. Reviews and check tasks (a tester's tests, the final check) run code inside Claude Code's own sandbox: writes only in the agent's folder, no network, no reading your home folder, credentials, keychains, the Orchez database or other runs, and no secret environment variables. If the sandbox can't start, nothing runs. Other providers' checks read the work (Codex and Antigravity run code only with shell access). Turn it off per run with `--no-verify` or under "More options". Runs made before 0.2 get these checks too when you continue them.
- Orchez opens the result's web page for reviewers in its own headless Chrome, at a desktop and a phone size, and hands them console errors, blocked requests, text, controls, layout problems and screenshots. The page can load only its own files: the internet, name lookups, WebRTC and other ports on your computer are blocked.
- An honest finish. Every check says how it was done: ran it, looked at the page, or read only. A claim that didn't happen on that turn counts as reading only. A run where nothing was run or opened ends as "Done, not tested" in amber. The Result tab and the CLI summary list what was checked, what wasn't, and what the team asked you to do.
- "Open the page" in the Result tab and `orchez open <run>`: the result is served read-only on 127.0.0.1, on a port of its own.
- The turn budget on the New job screen, and "More options" for agents working at once, fix rounds and checks. In a run, click the turn meter to change the budget; it shows how many turns the open tasks are likely to need.
- Orchez is on npm: `npx orchez serve` starts the web app, and `npx orchez <command>` runs any CLI command, with no clone and no build. The `orchez` package bundles the CLI, the daemon, the engine and the prebuilt web app into one file with no runtime dependencies, and needs Node.js 22.13 or newer.
- Releases are published to npm from a GitHub Actions workflow with trusted publishing and provenance, so there is no npm token anywhere.
- `orchez start --more-turns <n>` adds that many turns before it continues. A budget can't go above 1000 turns.
- CI runs on Node 22 and 24, on Ubuntu and macOS.
- A reworked terminal experience, written down in [docs/CLI-STYLE.md](docs/CLI-STYLE.md):
  - Grouped help with examples on every command (`orchez <command> --help` or `orchez help <command>`), and `orchez --version`.
  - Errors say what happened and how to fix it, with "did you mean" for commands, flags, providers, runs and agents. Exit codes: 0 done, 1 failed, 2 usage error, 130 Ctrl-C.
  - `--json` on `runs`, `status`, `providers` and `log` (NDJSON, works with `--follow`).
  - `run` and `start` show a live feed with a colour per agent, a status line (turn, tasks done, time) on a terminal, and a summary at the end with the result folder and, when the provider reports it, the cost. `-q` prints only the summary.
  - `orchez providers` is an aligned table. Piped output from `runs` and `providers` is tab-separated, with no colour and no header.
  - `NO_COLOR`, `FORCE_COLOR` and `--no-color` are respected, and there are ASCII symbols for terminals that can't draw Unicode.
  - `orchez completion bash|zsh|fish`.
  - `orchez serve`, which is what `pnpm start` now runs. It rebuilds the web app only when it changed, and prints one short block with the version, the address, the runs folder and which providers are ready.
- Contributor guide, code of conduct, security policy, support page and roadmap.
- Issue forms for bugs, features, provider requests and docs, a pull request template, and `/claim` to take an issue.

### Changed

- Plans are sized to the job: a single page or document gets a maker and a checker, bigger jobs one maker per part working at the same time, reviews only where a second look adds something, and a final check by the agent who reviewed the work. The planner knows what agents can and can't do (no browser clicks, no internet) and the turn budget, and the plan says before you start when it needs more turns than the budget.
- "Continue" on a run that used its budget asks how many more turns to add, and suggests what the open tasks are likely to need, instead of adding a whole second budget without saying so.
- `orchez run` and `orchez plan` without `--provider` use Claude Code or another AI Orchez has tested, not the demo. An experimental AI (some charge per token) is used only when you name it. The mock is now "Demo (no AI)", runs only when you ask for it by name, and its summary says it used no AI. In the app it sits at the end of the AI list, and providers that aren't set up are under "More AI options".
- Tested on Node 22 and 24, on macOS and Linux.
- On narrow windows the sidebar folds into a menu ([#13](https://github.com/TanbirRamim/orchez/pull/13), by adarshcode007).
- `pnpm orchez …` no longer echoes its own command line or prints `ELIFECYCLE` on errors: the CLI is now a root dev dependency, so pnpm runs its bin directly. `log --follow` stops when the run ends.
- Codex now works with shell access off: it can only open files through its shell, so its briefing carries the files' text (up to 100,000 characters). `unified_exec` is turned off along with the shell tool. Tried on two small real runs; still marked experimental.
- The API timeout counts silence, not the whole reply, so a long healthy stream isn't cut off. A 60-minute total limit stays.
- Hints and help name the command you typed: `npx orchez …` under npx, `pnpm orchez …` in a clone, `orchez …` otherwise. The daemon reports its real version.

### Fixed

- On a Node older than 22.13, `orchez` and the daemon say which version is needed instead of crashing with a stack trace.
- An AI that can't be reached or used (a bad key, no network) no longer says "this looks like a bug in Orchez".
- A Claude Code path in `ORCHEZ_CLAUDE_BIN` that doesn't exist shows as not installed instead of ready.
- Stopping Orchez now waits for planning that runs in the background, so it no longer returns while a planner is still writing to git.
- Job-card and planner folders left in the temp folder by a killed daemon are cleaned up when the daemon or `orchez run/start` starts.
- Without `ps` (slim Linux images), process start times are read from `/proc`.
- Agent names can't be empty, messages must go to someone on the team, and model names can't look like command-line options.
- A Gemini error that says ABORTED is no longer treated as a Stop.
- The mock demo no longer has an agent review its own task, and titles are cut at a word.

### Security

- API errors are redacted before they are shortened, so half a key can't slip through. Key fragments, passwords in URLs and keys from the environment are removed before any note is saved, and base URLs are shown without credentials.
- Claude Code no longer inherits `ANTHROPIC_BASE_URL`, and Antigravity no longer inherits `GOOGLE_API_KEY`.
- The result preview opens files without following symlinks.
- Orchez's temp files (job cards, sandbox settings, Chrome profiles) live in one private folder that sandboxed checks can't read, and Orchez's own git runs with no hooks, file-system monitor or transports.
- The result server for "Open the page" answers only GET and HEAD, only for `127.0.0.1` or `localhost` on its own port, never serves hidden files (`.git`, `.env`) or follows links, and each run gets its own port, so a page can't reach the app or another run.

## [0.1.1] - 2026-12-19

The first npm package (`npx orchez serve`), built by hand from work in progress between 0.1.0 and 0.2.0, with no git tag. Everything in it is listed under 0.2.0.

## [0.1.0] - 2026-12-19

First public version.

### Added

- Describe a job and get a suggested team: usually 3 or 4 agents and 3 to 8 tasks. Every agent has a job card (what it's for, what it does, its rules, who it hands work to, and what "done" means). Cards can be edited in plain form or as the full prompt, before the run and while it works.
- Engine: a shared task board, reviews that can send work back with notes, messages between agents, a turn budget, pause, resume and stop. When an AI call fails or times out the task is put back and the run pauses with a sentence saying why.
- One git worktree per agent. Finished work is merged into one result folder (`main/`); merge conflicts go back to the agent.
- "Plan again" for a run whose planning failed, from the app or with `orchez start`.
- Web app: team view, board, live activity feed, agent drawer, result tab, provider setup with "Test connection".
- `orchez` CLI with the same features as the app. The CLI and the daemon share one SQLite database in `~/.orchez`, and a run started in one shows up live in the other.
- Run leases: only one process drives a run, and a run left by a crashed process is taken over and finished.
- Providers: Claude Code on your own subscription (tested end to end) and a mock provider for offline demos and tests.
- Experimental providers, tested against fakes and recorded replies but not yet on a real paid run: Codex, Antigravity, Ollama, and the API-key providers for Anthropic, OpenAI, Google Gemini, OpenRouter, Nebius Token Factory and any OpenAI-compatible server.
- Shell access is off by default. `--allow-shell` asks for confirmation, and the daemon refuses it over its API unless it was started with the flag.

### Security

- Agents are confined to their own worktree when shell access is off.
- API keys are never stored, and are removed from the environment of subscription CLIs so a stray key can't bill an API account.
- The daemon only answers on localhost and refuses cross-origin requests.

[Unreleased]: https://github.com/TanbirRamim/orchez/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/TanbirRamim/orchez/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/TanbirRamim/orchez/compare/v0.1.0...v0.2.0
[0.1.1]: https://www.npmjs.com/package/orchez/v/0.1.1
[0.1.0]: https://github.com/TanbirRamim/orchez/releases/tag/v0.1.0
