# Orchez

Orchestration made easy. Describe the job, meet your team.

You write what you want done. Orchez proposes a small team of AI agents and writes a job card for each one: what it is for, its rules, who it hands work to, and what "done" means. You can change any of that before the team starts and while it works. The agents pick up tasks from a shared board, message each other, review each other's work and fix what the reviewer asks for. Each agent works in its own git worktree, and finished work is merged into one result folder.

Everything runs on your machine. Orchez does not promise a good result; it shows you the work: who is doing what, what got reviewed, what was sent back and why.

- Website: https://orchez.tanbirramim.com
- Source, issues and docs: https://github.com/TanbirRamim/orchez

## Start

You need Node.js 22.13 or newer and git.

```sh
npx orchez serve
```

```text
  Orchez 0.3.0

  Local      http://localhost:4317
  Runs       ~/.orchez
  Providers  ✓ claude-cli · 9 more can be set up: npx orchez providers

  Press Ctrl-C to stop.
```

Open http://localhost:4317. Orchez picks an AI you already have, such as Claude Code if it's installed and signed in. To see how a run works without any AI, pick "Demo (no AI)" in the AI list.

With Claude Code, checks run the work in a sandbox (no network, no writes outside the agent's folder, no reading your home folder), and Orchez opens the result's page in a headless Chrome for the reviewer when Chrome is installed. Every check says whether it ran the work, looked at the page or only read it.

`npx orchez` on its own prints the list of commands. To type `orchez` without `npx`, install it once with `npm install -g orchez`.

## The CLI

Everything in the web app also works from a terminal:

```sh
npx orchez run "Make a tic-tac-toe game in a single index.html file" --provider claude-cli
npx orchez runs
npx orchez status last
npx orchez log last --follow
npx orchez say last "Use plain CSS, no frameworks" --to builder
npx orchez pause last
npx orchez start last
npx orchez open last      # serve the result's web page and open it
```

`npx orchez <command> --help` shows the flags and examples for each command. `npx orchez providers` lists the AI providers and what each one needs.

## Which AI it uses

- **Subscription CLIs:** Claude Code (`claude -p`), and Codex and Antigravity (experimental). Orchez runs the official CLI you installed and signed in to. It never reads or reuses login tokens.
- **API keys:** Anthropic, OpenAI, Google Gemini, OpenRouter, Nebius and any OpenAI-compatible server (experimental). Set the key in the environment Orchez runs in. Orchez never stores it.
- **Ollama** for local models (experimental), and a **Demo (no AI)** that makes stand-in files (`--provider mock`).

## Where things live

Runs and the database are in `~/.orchez`. Set `ORCHEZ_HOME` to use another folder and `ORCHEZ_PORT` to change the port. Each run's merged result is in `~/.orchez/runs/<run>/main`.

Shell access is off by default: agents can only read and write files in their own worktree. `--allow-shell` lets them run commands on your computer with your permissions, so it asks first.

## More

- [README on GitHub](https://github.com/TanbirRamim/orchez#readme): how a run works, the provider rules, known limits
- [Changelog](https://github.com/TanbirRamim/orchez/blob/main/CHANGELOG.md)
- [Report a bug](https://github.com/TanbirRamim/orchez/issues/new?template=bug.yml)

MIT licence. The packages bundled into this one are listed with their licences in `THIRD-PARTY-NOTICES.md`.
