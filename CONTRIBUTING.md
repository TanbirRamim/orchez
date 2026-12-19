# Contributing to Orchez

Thanks for taking a look. Orchez is young, so there's a lot of room to help: small UI fixes, docs, tests, new providers, and bigger pieces from the [roadmap](ROADMAP.md).

This page covers where to start, how to set things up, how to run the tests, and what a pull request needs to get merged.

## Where to start

- **First time here?** Pick an issue labelled [`good first issue`](https://github.com/TanbirRamim/orchez/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22+no%3Aassignee). Each one says which files to look at and how to check your change.
- **Done one or two already?** Try [`intermediate`](https://github.com/TanbirRamim/orchez/issues?q=is%3Aissue+is%3Aopen+label%3Aintermediate+no%3Aassignee) or [`advanced`](https://github.com/TanbirRamim/orchez/issues?q=is%3Aissue+is%3Aopen+label%3Aadvanced+no%3Aassignee).
- **Found a bug?** [Open a bug report](https://github.com/TanbirRamim/orchez/issues/new?template=bug.yml). A fix with a test is even better.
- **Have a question?** Ask in [Q&A](https://github.com/TanbirRamim/orchez/discussions/categories/q-a), not in an issue.
- **Want to build something bigger?** Start a thread in [Ideas](https://github.com/TanbirRamim/orchez/discussions/categories/ideas) first (see below).

[KNOWN-ISSUES.md](KNOWN-ISSUES.md) lists problems we already know about, and [DECISIONS.md](DECISIONS.md) explains why things are built the way they are. Reading DECISIONS before a large change saves everyone time.

## Before you write code

Small fixes (a typo, a broken link, an obvious bug with a test) don't need an issue. Just open the pull request.

For anything larger, please talk to us first, either on the issue or in Ideas. That includes:

- new features, new commands or new screens
- changes to the turn protocol, the job card format or the database schema
- a new provider (use the [provider request](https://github.com/TanbirRamim/orchez/issues/new?template=provider.yml) form)
- new dependencies

Things we will probably not merge:

- Anything that weakens the safety rules: confining agents to their worktree, stripping API keys from CLI child processes, shell access being off by default. If you think one of them is wrong, open an issue and let's talk.
- Providers that reuse a subscription's login tokens or call a vendor's API with a subscription. Orchez only uses a subscription through the vendor's official CLI. See "Subscriptions" in the [README](README.md#subscriptions-the-rules-orchez-keeps).
- Large refactors or style-only rewrites without an issue.
- Changes without tests, when the change can be tested.

## Setup

You need:

- Node.js 22.13 or newer (Orchez uses the built-in `node:sqlite`). CI tests Node 22 and 24.
- git
- pnpm. No pnpm? Run `corepack enable` once. Corepack ships with Node and fetches the pnpm version pinned in `package.json`.
- Optional: Google Chrome or Chromium, for the UI tests.

```sh
git clone https://github.com/<you>/orchez
cd orchez
pnpm install
pnpm start          # builds the web UI and starts the daemon on http://localhost:4317
```

Pick "Demo (no AI)" in the app, or pass `--provider mock` in the terminal, to try a full run without spending anything. You don't need any AI account to work on Orchez.

While you work on the UI, `pnpm dev` is faster:

```sh
pnpm dev            # daemon on :4317 (restarts on change) + Vite on http://localhost:5173 with hot reload
```

Orchez keeps its database and runs in `~/.orchez`. Point `ORCHEZ_HOME` somewhere else to keep your dev data apart, for example `ORCHEZ_HOME=/tmp/orchez-dev pnpm dev`. `ORCHEZ_PORT` changes the port.

## Project layout

```
packages/core     the engine: store (SQLite), scheduler, planner, turns, git worktrees, providers
  src/providers/  one file per provider; api/ holds the API-key providers
  test/           node:test suites; fixtures/ has recorded CLI and API replies
apps/cli          the `orchez` command: main.ts (commands), commands.ts (help, flags), ui.ts (output), live.ts (run view)
apps/daemon       HTTP + live events API on 127.0.0.1:4317, serves the built web UI
apps/web          React UI (Vite); test/ui.test.ts drives it in headless Chrome
packages/orchez   the npm package: build.mjs bundles the CLI, daemon and core into one file, plus the built web UI
packages/orchez   the npm package: build.mjs bundles the CLI, daemon and core into one file, plus the built web UI
scripts/smoke     helpers for checking real runs by hand
```

Everything is TypeScript run directly with `tsx`. There is no build step except for the web UI and the npm package.

For how a run moves through these packages, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Tests

```sh
pnpm test           # every package; no AI calls, no network
pnpm typecheck      # tsc in every package
```

Both have to pass before a pull request is merged. CI runs them with Node 22 and 24 on Ubuntu and macOS; the required check, `test`, is green only when all four pass.

Run one package, or one file, while you work:

```sh
pnpm --filter @orchez/core test
pnpm --filter @orchez/core exec node --import tsx --test test/engine.test.ts
pnpm --filter @orchez/core exec node --import tsx --test --test-name-pattern "review" test/engine.test.ts
```

How the tests are built:

- Everything runs against the mock provider, fake `codex`/`agy`/`claude` scripts put on the PATH, or a scripted HTTP server on 127.0.0.1 for the API providers. Tests must never call a real AI or the network. Fixtures say where their replies were copied from.
- Each test gets its own temporary `ORCHEZ_HOME`, so it can't touch your real runs.
- Bug fixes come with a test that fails without the fix.

### UI tests

`apps/web/test/ui.test.ts` builds the web app, starts a real daemon and drives the page in headless Chrome over the DevTools protocol. They check what a person sees: layout at 1280 and 1440 px, overlapping elements, controls that work with a real mouse.

```sh
pnpm --filter @orchez/web test
```

If Chrome isn't found, these tests are skipped with a message, not failed. Set `ORCHEZ_CHROME=/path/to/chrome` if it lives somewhere unusual. For UI changes, please run them locally and add a screenshot to your pull request.

### CLI output

Everything the `orchez` command prints follows [docs/CLI-STYLE.md](docs/CLI-STYLE.md): help layout, error format, exit codes, colour, symbols and pipe output. `apps/cli/test/output.test.ts` pins it down with snapshots in `apps/cli/test/snapshots/`. If you change what the CLI prints on purpose, update the spec and the snapshots, and check the snapshot diff in your pull request:

```sh
UPDATE_SNAPSHOTS=1 pnpm --filter @orchez/cli test
```

### Real runs (optional)

The README has a [real smoke test](README.md#real-smoke-test) that uses Claude Code. It costs a little of your usage, so it isn't part of `pnpm test` and you don't need to run it. If your change touches a provider, say in the PR whether you tried it for real.

## Coding standards

- TypeScript in strict mode. No `any` unless there's a comment saying why.
- Match the style of the file you're in: 2 spaces, single quotes, semicolons. There's no formatter config yet, so keep diffs free of unrelated reformatting.
- Keep dependencies to a minimum. Ask before adding one.
- Errors that a person will read should say what happened and what to do next, in a plain sentence.
- Never log, store or print API keys or login tokens. Provider errors go through the existing key scrubbing in `packages/core/src/providers/api/common.ts`; use it for anything new that can carry a key.
- The UI should work with a keyboard and respect `prefers-reduced-motion` and dark mode.
- Comments explain why, not what.

## Commits and pull requests

- Branch from `main` in your fork. One topic per pull request.
- Commit messages: a short sentence in the imperative, like `Keep focus inside the agent drawer`. No prefix scheme needed.
- In the description, say what changed and why, how you tested it, and link the issue (`Closes #12`). For UI changes add a before/after screenshot.
- Keep it small. Two small PRs get reviewed faster than one big one.
- Pull requests are squash-merged, so don't worry about tidying your commit history.
- CI has to be green. If your account is new to GitHub, a maintainer approves the first CI run by hand, so it may wait a little.

There's no CLA and no DCO sign-off. By opening a pull request you agree that your contribution is licensed under the [MIT License](LICENSE), like the rest of the project.

## Issues, labels and claiming

Labels used here:

| Label | Meaning |
| --- | --- |
| `good first issue` | Small, well described, a good first PR here |
| `intermediate` | Needs some reading of the code first |
| `advanced` | Touches the engine, process handling or several packages |
| `help wanted` | We'd like outside help with this one |
| `bug`, `enhancement`, `docs` | What kind of change it is |
| `engine`, `ui`, `provider` | Which part of Orchez it touches |
| `needs-triage` | New, not looked at yet. Wait for a maintainer before starting |
| `priority: high`, `priority: medium`, `priority: low` | How soon we want it |

To take an issue, comment `/claim` on it. A bot assigns you right away. Comment `/unclaim` if you change your mind, no hard feelings. You can hold up to 2 issues at a time, and a claim with no PR or update for 14 days is freed for someone else (a draft PR or a short update keeps it).

Please don't start on an issue labelled `needs-triage` or one that's already assigned.

## Reviews

- We aim to give a first review within 2 days. If it's been longer, a friendly ping on the PR is fine.
- Expect suggestions. Sometimes a maintainer pushes a small commit to your branch (a test, an edge case) before merging, so pull before you push again.
- If a PR goes quiet for 2 weeks after changes were requested, we may finish it ourselves and keep you as co-author, or close it.

## Using AI tools

Orchez is a tool for working with AI, so using AI to contribute is fine. You're still the author:

- Understand and test every line you submit. "The model wrote it" isn't an answer in review.
- Write the PR description and your replies yourself. Short and plain is perfect.
- Pull requests that look like unreviewed agent output (no tests run, description doesn't match the diff) will be closed.

## Code of conduct and security

Everyone taking part agrees to the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately as described in [SECURITY.md](SECURITY.md), never in a public issue.
