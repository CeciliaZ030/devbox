# devbox

devbox makes and runs Cecilia's on-demand boat.dev development boxes: one box per feature, made from a `golden` snapshot, joined to the tailnet and to T3, deleted when the work is pushed. aomi-dev runs the stacks; its stack shapes are in product-mono `.agents/skills/aomi-workflow/references/runtime.md`.

- **Using it:** [The devbox skill](https://github.com/CeciliaZ030/agent-skills/blob/main/skills/devbox/SKILL.md) is the user and agent guide (the controller, lifecycle, naming, idle stop, closing, the mesh and fleet keys, troubleshooting). agent-skills' `skills-sync` installs it from GitHub on every host.
- **Commands:** `devbox help`, and `devbox <command> --help` for each one's options and settings.

This file covers what a maintainer needs on top of that.

## How a box works

- **Golden snapshot.** `devbox golden` builds it from a fresh `--no-env` box: Rust, Node and pnpm, Postgres 17 (PGDG, `127.0.0.1:54322`, `postgres/postgres`), `op`, `gh`, Tailscale, T3, Chrome, aomi-dev, both checkouts, `.env.dev` with `op://` refs only, and the `vm` workspace. `scrub` removes every credential and `doctor --golden` must pass before saving. Rebuild it once `main` has moved far enough that the caches are cold.
- **Credentials in.** `devbox new` runs on the controller. It reads the box's 1Password service account token (`DEVBOX_OP_TOKEN_REF`), the Tailscale auth key (`DEVBOX_TS_AUTHKEY_REF`, reusable, `tag:devbox`), the controller's `gh` token (or `DEVBOX_GH_TOKEN_FILE`), the Claude setup-token and the Codex `auth.json`. They go in as 0600 files through `boat new --file`, never on argv or in boat's stored environment; `devbox join` consumes and deletes them.
- **GitHub.** boat injects a `GITHUB_TOKEN` and rewrites `~/.config/gh` with a token that cannot read aomi-labs, so the real login lives in `~/.config/gh-devbox`.
- **Resume.** A boat resume is a reboot that drops `~/.cache`, the hostname, the SSH host keys and the tailnet firewall rule. The `devbox-boot` unit (`devbox boot`) puts them back.
- **Cold Portal.** Vite bundles on first request and boat hydrates the disk lazily, so `stack` and `resume` run `prime` (isolated Vite warm-up) and `warm` (headless Chrome until a load is under `DEVBOX_WARM_FAST` seconds) before reporting ready.
- **Builds.** Bootstrap writes aomi-dev's policy for 16 GB: `cache_gib` 60, `reserve_gib` 15, `stop_free_gib` 8 (boat snapshots fail near 95% disk), `memory_reserve_gib` 2, `rust_worker_gib` 3.
- **Idle stop.** boat counts lifetime from each start, so the `devbox-idle` timer extends the box every five minutes while it is in use (`DEVBOX_IDLE_SIGNALS`, default `t3 agent ssh`). Each box has its own Boat key `devbox-<name>` (read and update on itself only, never expiring) for this; the controller re-grants it when it is missing and `done` revokes it.
- **Portal address.** `DEVBOX_EXPOSE=local` (default) serves every box's Portal on its own `http://localhost:8078`, registered once with Privy. `DEVBOX_EXPOSE=tailscale` publishes `https://<name>.ratfish-drum.ts.net:3443` instead, which needs registering per box.
- **Done.** `done` runs `handoff` on the box, then deletes the VM, its Tailscale device (API token `op://Employee/Tailscale API/credential`, never on a box), the controller's T3 link, Boat key and saved host key. Rerun `devbox down <feature> --yes` after a partial cleanup.
- **Controller.** The `t3-gateway` VM runs `new`, `done`, `down` and `golden` for every host, as the Linux user `devbox-controller`. The Mac and feature boxes forward those commands over SSH to `devbox gate`, a forced command that allows only those verbs on feature names. `devbox reconcile` runs every five minutes there: it re-grants box keys, delivers the fleet key, renews the controller's T3 links, drops links to boxes deleted elsewhere and records each box's desktop sessions. `devbox desktop` on the Mac (a LaunchAgent, every minute while T3 Code is open) asks the gate for a pairing code for every box the Mac is not paired with, so pairing does not depend on where a box was made.
- **Controller install.** `sudo bash scripts/gateway/install [--ref <branch>] [--client-key <pubkey>]` on the gateway creates the user, the gate's `authorized_keys`, the root-owned T3 wrappers and the reconcile and update timers. The update timer rebuilds `devbox` from `--ref` every 15 minutes as `devbox-controller` and flips `current` atomically; root never runs checkout code. The controller's own Boat key must not expire.
- **Skills and env.** Boxes take skills from GitHub (agent-skills' `skills-sync`) and secrets from 1Password. Run `devbox sync` locally or target a running feature by name or `--all`. New and resumed boxes sync independently of ledger enrollment. Use `--status` for revisions, `--dry-run` for pending links or `--check` to fail on drift.
- **Handoff.** `devbox handoff` scans `~/Code` or `~/code` and their `.worktrees`, commits `wip: devbox handoff from <host>` on dirty `cecilia/*` branches and pushes. It never force-pushes or stashes, and prints a `REPORT` line for anything it leaves alone.
- **Phone.** An iOS Shortcut can `POST https://boat.dev/api/v1/sandboxes/<id>/resume` (or `/stop`) with a key from `boat api-key create devbox-phone --sandbox <id> --actions sandbox.read,sandbox.resume,sandbox.stop,sandbox.update --ttl 365d`.

## The original `devbox` VM

The first VM, named `devbox`, is retired; devbox no longer sets it up. Every lifecycle command still refuses a box with that name, so it is never stopped or deleted by accident.

## Settings

Overrides go in `~/.config/devbox/env`: `KEY=value` lines, read and not executed (`export`, quotes, `$VAR` and `. other-file` work; anything else is warned about). Shared settings and their defaults are in [`src/core/config.ts`](src/core/config.ts); `devbox <command> --help` lists the ones a command adds.

## Code

TypeScript on [Bun](https://bun.sh) with no runtime dependencies. Every boat image ships Bun.

- **Run.** `bin/devbox` runs `src/` straight from a checkout.
- **One file on a box.** `new`, `resume` and `prime` build a single-file copy of the tool and install it on the other host, so a box never needs this repository. `bun run build` writes it to `dist/devbox`.
- **Layout.** `src/main.ts` maps each command to a file in `src/commands/`. `src/boat.ts` is every call to the boat CLI, `src/box.ts` finds and reaches a box, and `src/core/` holds settings, the process runner, files and output. Scripts that run on a box live in `src/assets/` and are bundled as text.
- **Checks.** `bun run typecheck`, `bun test tests/unit`, and `bash tests/run.sh` on Linux (the real CLI against fake `boat`, `ssh`, `op`, `gh` and `t3` on `PATH`).

### Optional persistent browser gateway

[Browser ingress and rollback](scripts/gateway/browser/README.md) covers one HTTPS bookmark for interactive T3 workspaces. This is a separate, opt-in service. Installing the controller alone leaves it disabled.

## Repair a revoked Codex login

From a feature box with working ChatGPT access, run `bun scripts/sync-codex.ts <peer> [<peer> ...]` in this checkout. Name only trusted, online devboxes intended to share that session. Each check sends a small live Codex request and uses subscription quota. Local login status alone can report success for a revoked session.

The script checks the source, skips healthy peers, and repairs only explicit login failures. It sends the session over mesh SSH on stdin, refuses an existing different account or API key, replaces the private login file atomically and checks Codex again. It leaves T3 and other providers running. This is a one-time copy. Refresh or revocation can invalidate copies, and new boxes still use the controller's configured session.
