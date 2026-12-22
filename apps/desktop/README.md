# Orchez desktop

The Orchez app for macOS, Windows and Linux: a [Tauri v2](https://v2.tauri.app) shell around the Orchez daemon and its web UI. The daemon runs as a sidecar, a Node single executable called `orchez-host`.

What the shell adds to the web UI:

- **Engine.** It starts the daemon, or reuses an `orchez serve` already running on port 4317. If 4317 is taken by another program, it moves to 4318-4327. It stops the daemon cleanly on quit. If the app crashes, the daemon stops on its own, because its stdin closes. If the daemon crashes, the app restarts it (up to three times).
- **PATH.** Apps opened from Finder or Explorer don't get the shell's PATH. The host asks the login shell once and caches the answer for a day in `~/.orchez/desktop.json`.
- **Window.** macOS uses an overlay title bar, with the traffic lights over the sidebar. The window remembers its size and position, and has a minimum size of 960 × 600. Closing it keeps Orchez in the menu bar.
- **Menu bar.** The tray icon shows whether jobs are idle, running, or need you, with Open, New Job, Settings and Quit. Notifications fire when a job needs you or finishes; they can be turned off.
- **First-run check.** It looks for git, Node.js (only when a CLI was installed with npm) and the provider CLIs. Each problem gets plain steps, and the commands can be copied.
- **Settings.**
  - Open at login, off by default.
  - Notifications.
  - Updates, through the Tauri updater with its own signing key.
  - The engine.
  - API keys, kept in the OS keychain and never in a file.

## Layout

| Path | What |
|---|---|
| `host/` | The sidecar: port choice, PATH cache, first-run checks, lifecycle (TypeScript, tested with `node --test`) |
| `ui/` | The app's own pages: starting, setup check, settings (vanilla TS, the web app's design tokens) |
| `src-tauri/` | The Rust shell: sidecar, tray, menus, keychain, updater (`cargo test`) |
| `scripts/` | `build-host.mjs`, `make-sidecar.mjs`, `smoke-sidecar.mjs`, `e2e-macos.sh` |

## Build

Prerequisites: Node 22, pnpm, and Rust stable. On Linux you also need the Tauri system packages; see `.github/workflows/desktop-release.yml`.

```sh
pnpm install
cd apps/desktop
pnpm test                 # host tests
(cd src-tauri && cargo test)
pnpm prepare:app          # app pages, host bundle, sidecar for this machine
CI=true pnpm tauri build  # .app/.dmg, .exe/.msi or .AppImage/.deb
```

`CI=true` skips the Finder styling step of the macOS dmg, which times out on some machines.

To build an updater bundle, set `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Without them, set `"createUpdaterArtifacts": false` in `tauri.conf.json` for a local build.

## Release

Push a `desktop-v<version>` tag. The workflow builds on macOS (arm64 and x64), Windows and Linux, smoke-tests each sidecar, and uploads everything to a draft release with `latest.json`. The draft is published by hand. Publishing it copies its `latest.json` to the `desktop-latest` release, which the updater reads; the CLI's `v*` releases also become GitHub's "latest", so the updater can't use that.

Repository secrets: `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

## Unsigned builds

- **macOS.** The app is ad-hoc signed (with JIT entitlements for Node), not notarized. The first open shows "Orchez Not Opened". Go to System Settings > Privacy & Security > Open Anyway.
- **Windows.** SmartScreen shows "Windows protected your PC". Choose More info > Run anyway.
- **Signature and keychain.** Each ad-hoc build has a new signature, so after an update macOS asks again before the app may read its keychain item.
