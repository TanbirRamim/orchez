# Security policy

Orchez runs on your own computer. It starts AI agents that read and write files, it can hold API keys in its environment, and its daemon serves an HTTP API on 127.0.0.1. So security bugs here can matter even though nothing is hosted.

## Reporting a vulnerability

Please don't open a public issue. Report it privately through [GitHub's private vulnerability reporting](https://github.com/TanbirRamim/orchez/security/advisories/new). If that doesn't work for you, email contact.tanbirramim@gmail.com with "Orchez security" in the subject.

Include what you found, the steps to reproduce it, and the Orchez commit or version (`git rev-parse --short HEAD`). A proof of concept helps a lot.

What happens next:

- You get a first reply within 5 days.
- We agree on the fix and a date to publish. The fix ships first, then the advisory.
- You're credited in the advisory and the changelog, unless you'd rather not be.

## What counts

Examples of things we want to hear about:

- An agent writing or reading outside its own worktree when shell access is off (path traversal, symlinks, case-insensitive paths, `.git` tricks).
- A web page, another local user or another program driving the daemon's API, or turning on shell access through it.
- API keys or login tokens ending up in the database, in `~/.orchez`, in logs, in error messages or in a child process that shouldn't get them.
- A subscription CLI being started in a way that bills an API account instead of the subscription, or that skips its permission checks.
- Problems in the GitHub Actions workflows of this repository.

Not in scope:

- What an agent does after you turned on `--allow-shell`. The README says plainly that agents can then run any command with your permissions.
- Bugs in Claude Code, Codex, Antigravity, Ollama or the vendors' APIs themselves. Please report those to the vendor.
- Prompt injection that only changes what the agents write inside their own worktree. Tell us anyway if you think Orchez should defend against a case.

## Supported versions

Orchez is pre-1.0. Only the latest release and the `main` branch get security fixes.
