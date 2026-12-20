# Troubleshooting

Common setup problems, what they mean, and what to try. Orchez is
installed from this repo (there is no npm package yet), so commands below
run from your clone: `pnpm start` for the board and daemon, and
`pnpm orchez <command>` for the CLI. `pnpm orchez --help` lists every
command.

## `Port is busy, trying ...`

Another process is already using the board's port (4317 by default).
Orchez does not fail: it retries on the next port and prints the address
it actually bound. Open the printed `Local` URL, not the one you
expected. To free the original port instead, stop the other process
(often an earlier Orchez board that is still running) and start again.

## No agent detected / `No agent`

Orchez drives the AI tools you already have; it does not bundle one. The
startup banner lists which providers are ready, and
`pnpm orchez providers` shows what can be set up. If none is ready, no
supported agent CLI was found on your PATH. Install at least one, open a
new terminal so PATH updates apply, and restart with `pnpm start` to
confirm it is detected. You can also pick "Mock (offline demo, no AI)"
on the board to try Orchez without any agent.

## `The plan has no agents`

The suggested team came back empty, so there is nothing to approve. This
usually means no provider was ready to draft the team (see above) or the
job description was too vague to staff. Confirm a provider is ready in
the startup banner, then describe the job in a sentence or two — what
you want built and any constraints — and try again. You can also skip
the suggestion and add agents yourself on the board.

## Board does not update / stale run

The board is a live view of the run. If cards stop moving:

1. Confirm the daemon is still running — `pnpm start` should still be
   attached in its terminal; Ctrl-C or a closed terminal stops it.
2. Reload the board page; it reconnects to the same run.
3. Check the run from the CLI with `pnpm orchez status last` and
   `pnpm orchez log last --follow`. If the CLI shows progress the board
   does not, restart the board with `pnpm start` and reload.

Runs are kept in `~/.orchez`, so restarting the board does not lose
finished work.

## Daemon will not start

- **Node too old:** Orchez needs Node 22.13 or newer (it uses the
  built-in `node:sqlite`), plus git and pnpm. No pnpm? Run
  `corepack enable` once. Upgrade Node and retry `pnpm start`.
- **Port busy:** see above — use the printed URL.
- **git not found:** Orchez calls `git` from the PATH; point it
  somewhere else with `ORCHEZ_GIT=/path/to/git`.

## Still stuck?

Open an issue with your OS, Node version, the exact command you ran, the
full error message, and the startup banner `pnpm start` printed
(providers line included).
