# Roadmap

Where Orchez is going, roughly in order. Nothing here has a date. Plans change when people use the thing, so this file is updated as they do. Discussion happens in the [Roadmap issue](https://github.com/TanbirRamim/orchez/issues/8) and in [Ideas](https://github.com/TanbirRamim/orchez/discussions/categories/ideas).

Items with an issue link are ready to work on: comment `/claim` there. Items without one aren't broken down yet. If you want to take one, start a thread in Ideas and we'll write the issue together.

## Now: v0.3 (released)

Work in your own git repository, with the result handed back as a branch. Checks click, type and press keys in the page. Each run adds a regression test and runs the suite on the starting commit, so old failures aren't blamed on the run. "Done, with notes" when a check had reservations. The run's cost per agent. A desktop app (beta) for macOS, Windows and Linux. Windows and Linux are tested in CI with Node 22 and 24. See the [changelog](CHANGELOG.md) and [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

## Next: v0.3.x, rough edges

- **Web access for research jobs**, off by default and clearly labelled, so trip and research plans can use current facts.
- **Flaky tests caught at the start.** Re-run a test that fails on the starting commit once before calling it an old failure, so a chance failure can't hide a regression.
- **A per-launch token for the daemon's API**, as defence in depth next to the test sandbox's port block.
- **Signed desktop builds**, so macOS and Windows open the app without a warning.
- Keyboard focus stays inside the agent drawer: [#1](https://github.com/TanbirRamim/orchez/issues/1)
- Editing the summary updates the card's `description`: [#3](https://github.com/TanbirRamim/orchez/issues/3)
- Renaming an agent updates the other cards: [#6](https://github.com/TanbirRamim/orchez/issues/6)
- A troubleshooting page: [#4](https://github.com/TanbirRamim/orchez/issues/4)
- A usable phone layout for the board and the feed.
- Translatable UI: move the app's strings into one place, so translations can follow. Issue to come.

## Then: spend you can cap

Milestone: [v0.3](https://github.com/TanbirRamim/orchez/milestone/2)

- **Live cost meter.** 0.3 shows tokens and cost per run and per agent when a run ends. Next is showing them while it runs: [#5](https://github.com/TanbirRamim/orchez/issues/5)
- **Budget caps.** Stop or pause a run at a dollar or token limit, not only at a turn count. Today the turn budget is the only limit.
- **Stall detection.** Notice when agents go in circles (the same review sent back again and again, messages with no progress) and pause with a sentence saying why.
- **Approval gate.** Ask a person before risky steps, such as turning on shell access for one task or merging a large deletion.

## Later

Milestone: [Later](https://github.com/TanbirRamim/orchez/milestone/3)

- **Templates library.** Ready-made teams for common jobs (a small game, a website, a research report, data analysis, a docs site, bug triage, a refactor, an app MVP, a test suite, a migration), each tested on real runs. Template ideas are welcome in Ideas.
- **Confirmed providers.** Real runs for Codex, Antigravity, Ollama and each API-key provider, so they can lose the "Experimental" tag. If you use one of them, testing a run and reporting back is one of the most useful things you can do.
- **Windows support.** First find out what breaks: [#7](https://github.com/TanbirRamim/orchez/issues/7)
- **Desktop app.** A Tauri app with no terminal needed to install or start, and API keys in the system keychain instead of the environment.
- **Docs.** Provider setup guides, how job cards work, and how to write a template, on the [website](https://orchez.tanbirramim.com).
- **A separate integration checkout**, so the result folder is only ever a copy for you and your edits there never pause a run.

## Not planned

- A hosted or cloud version. Orchez runs on your machine with the AI tools you already have.
- Using a subscription's login outside the vendor's official CLI. See [the rules](README.md#subscriptions-the-rules-orchez-keeps).
