# devbox

devbox makes and runs Cecilia's on-demand boat.dev development boxes: one box per feature, made from a `golden` snapshot, joined to the tailnet and to T3, deleted when the work is pushed. aomi-dev runs the stacks; its stack shapes are in product-mono `.agents/skills/aomi-workflow/references/runtime.md`.

- **Using it:** [`skills/devbox/SKILL.md`](skills/devbox/SKILL.md) is the user and agent guide (lifecycle, naming, sync, idle stop, closing, the mesh and fleet keys, troubleshooting). `join` installs it on every box, and the Mac links it from this checkout.
- **Commands:** `devbox help`, and `devbox <command> --help` for each one's options and settings.

This file covers what a maintainer needs on top of that.

## How a box works

- **Golden snapshot.** `devbox golden` builds it from a fresh `--no-env` box: Rust, Node and pnpm, Postgres 17 (PGDG, `127.0.0.1:54322`, `postgres/postgres`), `op`, `gh`, Tailscale, T3, Chrome, aomi-dev, both checkouts, `.env.dev` with `op://` refs only, and the `vm` workspace. `scrub` removes every credential and `doctor --golden` must pass before saving. Rebuild it once `main` has moved far enough that the caches are cold.
- **Credentials in.** `devbox new` reads the box's 1Password service account token (`DEVBOX_OP_TOKEN_REF`), the Tailscale auth key (`DEVBOX_TS_AUTHKEY_REF`, reusable, `tag:devbox`), this host's `gh` token, the Claude setup-token and the Codex `auth.json`. They go in as 0600 files through `boat new --file`, never on argv or in boat's stored environment; `devbox join` consumes and deletes them.
- **GitHub.** boat injects a `GITHUB_TOKEN` and rewrites `~/.config/gh` with a token that cannot read aomi-labs, so the real login lives in `~/.config/gh-devbox`.
- **Resume.** A boat resume is a reboot that drops `~/.cache`, the hostname, the SSH host keys and the tailnet firewall rule. The `devbox-boot` unit (`devbox boot`) puts them back.
- **Cold Portal.** Vite bundles on first request and boat hydrates the disk lazily, so `stack` and `resume` run `prime` (isolated Vite warm-up) and `warm` (headless Chrome until a load is under `DEVBOX_WARM_FAST` seconds) before reporting ready.
- **Builds.** Bootstrap writes aomi-dev's policy for 16 GB: `cache_gib` 60, `reserve_gib` 15, `stop_free_gib` 8 (boat snapshots fail near 95% disk), `memory_reserve_gib` 2, `rust_worker_gib` 3.
- **Idle stop.** boat counts lifetime from each start, so the `devbox-idle` timer extends the box every five minutes while it is in use (`DEVBOX_IDLE_SIGNALS`, default `t3 agent ssh`). Each box has its own Boat key `devbox-<name>` (read and update on itself only) for this; `done` revokes it.
- **Portal address.** `DEVBOX_EXPOSE=local` (default) serves every box's Portal on its own `http://localhost:8078`, registered once with Privy. `DEVBOX_EXPOSE=tailscale` publishes `https://<name>.ratfish-drum.ts.net:3443` instead, which needs registering per box.
- **Done.** `done` runs `handoff` on the box, then deletes the VM, its Tailscale device (API token `op://Employee/Tailscale API/credential`, never on a box), T3 link, Boat key and saved host key. Rerun `devbox down <feature> --yes` after a partial cleanup.
- **Sync.** `devbox sync` snapshots skills (following symlinks) and conventional dev env files and applies them over SSH stdin, backing up what it replaces under `~/.local/state/devbox-sync/`. It needs no Boat credentials and never restarts services.
- **Handoff.** `devbox handoff` scans `~/Code` or `~/code` and their `.worktrees`, commits `wip: devbox handoff from <host>` on dirty `cecilia/*` branches and pushes. It never force-pushes or stashes, and prints a `REPORT` line for anything it leaves alone.
- **Phone.** An iOS Shortcut can `POST https://boat.dev/api/v1/sandboxes/<id>/resume` (or `/stop`) with a key from `boat api-key create devbox-phone --sandbox <id> --actions sandbox.read,sandbox.resume,sandbox.stop,sandbox.update --ttl 365d`.

## The original `devbox` VM

The first VM, named `devbox`, was set up by hand, and every lifecycle command refuses it. To rebuild one: `boat new --type large --ttl 7200 --name devbox`, then on it `gh auth login`, clone this repo to `~/code/devbox` and run `bin/devbox bootstrap` (it asks for the 1Password service account token, which reads the Routine vault only, and prints the Tailscale login URL). Disable key expiry for it in Tailscale, then run `devbox doctor`.

## Settings

Overrides go in `~/.config/devbox/env`: `KEY=value` lines, read and not executed (`export`, quotes, `$VAR` and `. other-file` work; anything else is warned about). Shared settings and their defaults are in [`src/core/config.ts`](src/core/config.ts); `devbox <command> --help` lists the ones a command adds.

## Code

TypeScript on [Bun](https://bun.sh) with no runtime dependencies. Every boat image ships Bun.

- **Run.** `bin/devbox` runs `src/` straight from a checkout.
- **One file on a box.** `new`, `resume`, `prime`, `sync` and `bootstrap` build a single-file copy of the tool and install it on the other host, so a box never needs this repository. `bun run build` writes it to `dist/devbox`.
- **Layout.** `src/main.ts` maps each command to a file in `src/commands/`. `src/boat.ts` is every call to the boat CLI, `src/box.ts` finds and reaches a box, and `src/core/` holds settings, the process runner, files and output. Scripts that run on a box live in `src/assets/` and are bundled as text.
- **Checks.** `bun run typecheck`, `bun test tests/unit`, and `bash tests/run.sh` on Linux (the real CLI against fake `boat`, `ssh`, `op`, `gh` and `t3` on `PATH`).
