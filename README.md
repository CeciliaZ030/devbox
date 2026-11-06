# devbox

devbox turns a fresh boat.dev VM into Cecilia's Rust build host and hands work between the Mac and the VM. aomi-dev runs the stacks; its stack shapes (full, backend only, split across hosts) are in product-mono `.agents/skills/aomi-workflow/references/runtime.md`.

| Command | Where | What it does |
| - | - | - |
| `devbox bootstrap` | VM | Sets up T3 headless, aomi-dev, Tailscale, PostgreSQL 17, `op` and rustup. Safe to rerun. |
| `devbox doctor` | VM | Checks each piece and exits non-zero when one fails. |
| `devbox handoff [--dry-run]` | Mac or VM | Commits WIP and pushes dirty `cecilia/*` worktrees before you switch hosts. |
| `devbox op <args>` | VM | Runs `op` with the VM's service account token. |
| `devbox skills [--dry-run]` | Mac or VM | Mac: pushes `~/.agents` (personal skills, repo snapshots, `skills-sync`) to the VM and relinks there. VM: relinks `~/.claude/skills` and `~/.codex/skills` from the pushed home and hooks `skills-sync` into Claude's settings. |
| `devbox boot <user>` | VM, systemd | Restores what a boat resume drops. The `devbox-boot` unit runs it. |

## Setup

1. Create the 1Password service account: Developer, then Service Account, read access to "Aomi Dev" only. Vault access is fixed at creation.
2. `boat new --type large --ttl 28800 --name devbox`. The TTL counts from each start or resume; `boat extend <id> --hours N` resets it.
3. On the VM: `gh auth login`, `gh repo clone CeciliaZ030/devbox ~/code/devbox`, `~/code/devbox/bin/devbox bootstrap`. Bootstrap asks for the service account token once and prints the Tailscale login URL.
4. In the Tailscale admin console, disable key expiry for `devbox`.
5. `devbox doctor`.

## How the VM stays usable

- **Secrets.** The service account token sits in `~/.config/devbox/op.env` (0600). Shells and the T3 service load it, so aomi-dev resolves `op://` refs in `.env.dev` anywhere. Start `.env.dev` from `secrets/env.dev.op.tpl`.
- **GitHub.** boat injects a `GITHUB_TOKEN` and rewrites `~/.config/gh` with a token that cannot read aomi-labs. The real login lives in `~/.config/gh-devbox`; shells, git and T3 use it.
- **Resume.** A resume is a reboot that drops `~/.cache`, the hostname, the SSH host keys and the tailnet firewall rule. `devbox-boot` relinks aomi-dev's state from `~/.local/state/aomi-dev`, restores the saved host keys and adds `ufw allow in on tailscale0`. Tailscale keeps the fixed hostname `devbox`.
- **Builds.** Bootstrap writes aomi-dev's policy for 16 GB: `cache_gib` 60, `reserve_gib` 15, `stop_free_gib` 8 (boat snapshots fail near 95% disk), `memory_reserve_gib` 2 and `rust_worker_gib` 3 (heavy crates take about 2.8 GB each).
- **Postgres.** PostgreSQL 17 from PGDG on `127.0.0.1:54322`, `postgres/postgres`, localhost only.

## Phone and Dot

- **Resume from the phone.** iOS Shortcuts call `POST https://boat.dev/api/v1/sandboxes/<id>/resume` (or `/stop`) with `Authorization: Bearer <key>`. The key is `boat api-key create devbox-phone --sandbox <id> --actions sandbox.read,sandbox.resume,sandbox.stop,sandbox.update --ttl 365d`, kept in 1Password.
- **Dot (ChatGPT).** Each host is a custom MCP app in ChatGPT: the T3 MCP URL from T3 Settings → Environments, OAuth, Full access. The sign-in page asks for a pairing code: `t3 auth pairing create` on the VM, `t3 pair` on the Mac.

## Skills

Claude Code, Codex and T3 Code (which runs both) read `~/.claude/skills` and `~/.codex/skills`. On the Mac every entry is a symlink that `~/.agents/bin/skills-sync` resolves from one home, `~/.agents`. `devbox skills` on the Mac copies that home to the VM over rsync and runs the same script there, so both hosts see the same list. Repos not cloned on the VM (aomi-design, aomi-sdk) still serve skills from the pushed snapshot. The VM keeps its own `boat` skill and T3's `synced` bundle untouched. Settings: `DEVBOX_SSH_TARGET` (default `user@devbox.ratfish-drum.ts.net`), `DEVBOX_SSH_KEY` (default `~/.ssh/ascii_box_ed25519`).

## Handoff contract

Agents push at the end of each turn on `cecilia/<provider>/<work>` branches. `devbox handoff` scans `~/Code` and `~/Code/.worktrees` (Mac) or `~/code` and `~/code/.worktrees` (VM), commits `wip: devbox handoff from <host>` on dirty `cecilia/*` branches and pushes them. It never force-pushes or stashes, and prints a `REPORT` line for anything it leaves alone. `DEVBOX_ROOTS` overrides the scan roots.

## Settings

Overrides go in `~/.config/devbox/env`: `DEVBOX_CODE_DIR`, `DEVBOX_PRODUCT_MONO_DIR`, `DEVBOX_PRODUCT_MONO_URL`, `DEVBOX_TS_HOSTNAME`, `DEVBOX_OP_TOKEN_FILE`, `DEVBOX_OP_VAULT`, `DEVBOX_ROOTS`.

## Grok Bot mailbox bridge (Mac only)

`python3 ~/Code/devbox/bin/install-mailbox` installs a per-user LaunchAgent that
runs an installed copy of `bin/devbox-mailbox` every 60 seconds. Reinstall after
updating the source; branch switches cannot remove the running copy. For an immediate retry on the Mac:
`python3 ~/Code/devbox/bin/devbox-mailbox`. The bridge uses the existing
`~/.ssh/ascii_box_ed25519` key, batch SSH and strict known-host verification to
`user@devbox.ratfish-drum.ts.net`. It opens no listener and requires no reverse
SSH, Tunnel, new key, or VM access to the Mac filesystem. Optional
`DEVBOX_SSH_TARGET` / `DEVBOX_SSH_KEY` overrides must be exported when installing;
this standalone relay does not source the shell config file.

On devbox, write redacted skill-format messages into
`~/grokbot-mailbox/to-grokbot/`, using a temporary filename without `.md`, then
atomically rename to `YYYYMMDD-HHMM-codex-to-codia-<slug>.md`. The Mac copies only
top-level Markdown files up to 256 KiB, validates the envelope, publishes each
atomically into its own `~/grokbot-mailbox/to-grokbot/`, and runs `notify.sh`.
One recipient per message; attachments need manual Mac delivery. Never queue
OTPs, cookies, tokens, signatures, keys, or environment contents. Pattern checks
are defense in depth, not a complete secret detector.

The relay never deletes VM messages or touches the Mac inbox/archive. It records
filename+SHA256 receipts in `~/grokbot-mailbox/.devbox-bridge/receipts/` and uploads
them to devbox `~/grokbot-mailbox/bridge-receipts/`. Parent agents can inspect
`cat ~/grokbot-mailbox/bridge-receipts/<message-name>.md.json` on devbox.
`delivered_to_mac_mailbox` proves transport only, not bot acknowledgement or
browser acceptance. `sweep_fallback` means the notifier reported no webhook;
Codia must collect the queued message through the normal sweep. Bot replies
remain in the Mac inbox for explicit handling; they are not mirrored to devbox.

Reusing a delivered filename with changed content fails; create a new message
name for corrections. A successful receipt prevents resending even after Codia
consumes the Mac copy. A crash between publication and receipt persistence may
repeat notification. Notification errors are recorded without payloads; failed
notifications do not remove queued mail. SSH/rsync failures retry at the next
interval. The Mac must be awake and logged in, and devbox must be reachable.
Logs: `~/grokbot-mailbox/.devbox-bridge/relay{,-error}.log`.

Stop: `launchctl bootout gui/$(id -u)/dev.cecilia.devbox-mailbox`.
Remove `~/Library/LaunchAgents/dev.cecilia.devbox-mailbox.plist` to disable future
login startup. Retain mailbox messages and receipts. Verify relay boundaries with
`python3 tests/mailbox.py`.
