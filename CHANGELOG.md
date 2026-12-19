# Changelog

All notable changes to Orchez are written down here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Orchez follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version starts with 0, a minor release can include breaking changes; they are listed under "Changed" with what you need to do.

## [Unreleased]

### Added

- Contributor guide, code of conduct, security policy, support page and roadmap.
- Issue forms for bugs, features, provider requests and docs, a pull request template, and `/claim` to take an issue.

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

[Unreleased]: https://github.com/TanbirRamim/orchez/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/TanbirRamim/orchez/releases/tag/v0.1.0
