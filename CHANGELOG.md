# Changelog

All notable changes to Orchez are written down here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Orchez follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version starts with 0, a minor release can include breaking changes; they are listed under "Changed" with what you need to do.

## [Unreleased]

## [0.1.1] - 2026-12-19

### Added

- Orchez is on npm: `npx orchez serve` starts the web app, and `npx orchez <command>` runs any CLI command, with no clone and no build. The `orchez` package bundles the CLI, the daemon, the engine and the prebuilt web app into one file with no runtime dependencies. It needs Node.js 22.13 or newer; an older Node gets a short error instead of a stack trace. Tried on Node 22.13 and 24.
- Releases are published to npm from a GitHub Actions workflow, with provenance.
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

- `pnpm orchez …` no longer echoes its own command line or prints `ELIFECYCLE` on errors: the CLI is now a root dev dependency, so pnpm runs its bin directly. `log --follow` stops when the run ends.
- Codex now works with shell access off: it can only open files through its shell, so its briefing carries the files' text (up to 100,000 characters). `unified_exec` is turned off along with the shell tool. Tried on two small real runs; still marked experimental.
- The API timeout counts silence, not the whole reply, so a long healthy stream isn't cut off. A 60-minute total limit stays.
- Tested on Node 22 and 23, on macOS and Linux.
- Hints and help name the command you typed: `npx orchez …` under npx, `pnpm orchez …` in a clone, `orchez …` otherwise. The daemon reports its real version.

### Fixed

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

[Unreleased]: https://github.com/TanbirRamim/orchez/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/TanbirRamim/orchez/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/TanbirRamim/orchez/releases/tag/v0.1.0
