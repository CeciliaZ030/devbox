# devbox

devbox turns a fresh boat.dev VM into Cecilia's Rust build host. It also hands work between the Mac and the VM.

The Mac runs the frontend and daily work. The VM runs Rust only: product-mono backend builds, tests, clippy and the backend itself. The Mac frontend reaches the VM backend over Tailscale.

## Commands

| Command | Where | What it does |
| - | - | - |
| `devbox bootstrap` | VM | Installs and configures everything below. Safe to rerun. Each step skips when it is already done. |
| `devbox doctor` | VM | Checks each piece and exits non-zero when one fails. |
| `devbox handoff [--dry-run]` | Mac or VM | Commits WIP and pushes every dirty worktree before you switch hosts. |
| `devbox op <args>` | VM | Runs the 1Password CLI with the VM's service account token. |
| `devbox boot <user>` | VM, systemd | Restores state that boat snapshots drop. The `devbox-boot` unit runs it. |

## Create the VM

```bash
boat new --type large --ttl 28800 --name devbox
```

The free trial caps auto-stop at 2 hours. Use `--ttl 7200` until the plan is paid.

The `large` size has 8 vCPU, 16 GB of RAM and a 111 GB disk. boat runs it in the EU. `--ttl 28800` stops it 8 hours after each start or resume. The timer is fixed from the start. SSH and `boat exec` do not push it back. Run `boat extend <id> --hours N` to set a new remaining time.

A stop removes the machine and keeps the disk for at least 14 days. A resume is a reboot: enabled systemd services start again, and the IP address and hostname change.

## Bootstrap

```bash
boat ssh <id>
gh auth login
gh repo clone CeciliaZ030/devbox ~/code/devbox
~/code/devbox/bin/devbox bootstrap
```

This repo is private, so sign in with `gh` before cloning. boat VMs ship with `gh`. Create the 1Password service account first: Developer, then Service Account, read access to "Aomi Dev" only. Its vault access is fixed at creation, so the vault must exist before it.

Bootstrap asks for three things the first time. It opens `gh auth login` in the browser. It asks you to paste the 1Password service account token. It prints the Tailscale login URL.

It sets up these pieces in order:

1. Build dependencies from apt: `build-essential`, `pkg-config`, `libssl-dev`, `libpq-dev`, `protobuf-compiler`, `clang`, `cmake`.
2. `/usr/local/bin/devbox` and the `devbox-boot` systemd unit.
3. `gh`, signed in, with git using it for HTTPS.
4. 1Password `op`. The token goes to `/etc/devbox/op-service-account-token`, owned by root with mode 0600. It is never in this repo.
5. PostgreSQL 17 from the PGDG apt repo. It listens on `localhost:54322` with user `postgres` and password `postgres`. aomi-dev expects exactly that and creates one database per workspace. Ubuntu 24.04 ships PostgreSQL 16, and aomi-dev needs 17 or newer.
6. product-mono at `~/code/product-mono`, cloned from `https://github.com/aomi-labs/product-mono.git`. Set `DEVBOX_PRODUCT_MONO_URL` to use another remote.
7. The Rust toolchain named in product-mono's `rust-toolchain.toml`, with its components.
8. aomi-dev, through `product-mono/.agents/skills/aomi-workflow/scripts/install`.
9. The aomi-dev host policy described below.
10. Tailscale with the node name `devbox`. See the Tailscale section.
11. T3 Code headless: `curl -fsSL https://t3.codes/install.sh | sh`, then `t3 up --connect --yes`. On Linux this installs a systemd user service and turns on lingering, so it starts on every resume.

## What survives a resume

A boat snapshot keeps `/home/user`, installed packages and enabled systemd units. It drops `~/.cache`, the hostname and firewall rules. devbox handles each one:

- **`~/.cache`.** aomi-dev keeps its host policy, cache registry and job records in `~/.cache/aomi-dev`. devbox moves that directory to `~/.local/state/aomi-dev`. The `devbox-boot` unit links it back at every start. The Cargo targets themselves live under `~/code/.worktrees/.state/cache` and are saved as usual.
- **Hostname.** Tailscale uses the fixed name from `--hostname=devbox`. The MagicDNS name stays the same across resumes.
- **Firewall.** boat's inbound firewall denies by default. boat needs inbound TCP 8911 and its `wg0` WireGuard tunnel. devbox leaves both alone. With kernel Tailscale networking, `devbox-boot` runs `ufw allow in on tailscale0` so tailnet peers can reach VM ports.

## aomi-dev cache policy

aomi-dev reads its policy from `~/.cache/aomi-dev/policy.json` and merges it over the defaults in `aomi_dev/builds.py`. That file is the supported override. Bootstrap writes these values and keeps any other keys:

| Field | Default | VM | Reason |
| - | -: | -: | - |
| `cache_gib` | 90 | 60 | Budget for managed Cargo targets across both lanes. |
| `cargo_lanes` | 2 | 2 | Two worktrees compile at the same time. |
| `reserve_gib` | 20 | 15 | Free disk a build needs before it is admitted. |
| `stop_free_gib` | 5 | 8 | Free disk floor during a build. boat snapshots fail at 95% disk use, which is about 5.5 GB free on this disk. A floor of 8 keeps stop and resume working. |

The disk budget on 111 GB is 60 for Cargo targets plus 15 of headroom. That leaves about 36 GB for the OS image, toolchains, the Cargo registry, worktree sources, staged binaries and Postgres data. aomi-dev evicts least recently used caches to stay inside `cache_gib`.

## Tailscale

Bootstrap checks for `/dev/net/tun`. When it exists, tailscaled uses kernel networking. When it is missing, bootstrap sets `FLAGS="--tun=userspace-networking"` in `/etc/default/tailscaled`. In userspace mode, tailnet connections to the VM reach services that listen on the VM's loopback or all interfaces.

`--operator` lets aomi-dev run `tailscale serve` without sudo.

After the first login, open the Tailscale admin console and disable key expiry for the `devbox` machine. Otherwise the node drops off the tailnet when its key expires. `devbox doctor` prints the current expiry.

The Mac frontend calls the backend at `http://devbox.<tailnet>.ts.net:<port>`. `devbox doctor` prints the full MagicDNS name.

## 1Password

The VM's service account reads only the "Aomi Dev" vault. That vault holds dev and staging secrets. Production secrets never reach the VM. `devbox doctor` lists the vaults the token can see and fails if any vault other than "Aomi Dev" shows up.

Use it like this:

```bash
devbox op read "op://Aomi Dev/<item>/<field>"
```

## Handoff

Agents push at the end of each turn on branches named `cecilia/<provider>/<work>`, where provider is `claude` or `codex`. Run `devbox handoff` before switching hosts to push anything left over.

```bash
devbox handoff --dry-run   # show what would happen
devbox handoff
```

It scans each root for git checkouts and linked worktrees, four levels deep. It skips `node_modules`, `target` and aomi-dev's `.state`. Default roots:

- Mac: `~/Code` and `~/Code/.worktrees`
- VM: `~/code` and `~/code/.worktrees`

Set `DEVBOX_ROOTS` to a colon-separated list to change them.

A commit counts as unpushed when `origin/<branch>` lacks it. That ref is what the push targets. When `origin/<branch>` does not exist, or HEAD is detached, a commit counts as unpushed when no remote ref contains it. Handoff reads remote refs as of the last fetch. A stale ref leads to a no-op push or a rejected push, and both are handled.

For each checkout with changed files or unpushed commits:

- On a `cecilia/*` branch, it runs `git add -A`, commits `wip: devbox handoff from <host>` and pushes to the same branch on origin. A new branch gets `--set-upstream`. The WIP commit uses `--no-verify` so lint hooks cannot block it.
- On any other branch, a detached HEAD, a merge or rebase in progress, or a repo without origin, it touches nothing and prints a `REPORT` line.
- When a submodule has changed files or commits that no remote has, it reports the parent checkout and touches nothing there. Pushing the parent alone would leave the submodule work behind.
- A rejected push prints a `REPORT` line. It never force-pushes and never stashes.

It exits non-zero when any line needs attention.

## Tests

`tests/run.sh` runs mocked checks in a temp dir. It uses local bare repos for handoff and a fake `op` for the secrets import. It needs no network and no 1Password login.

## iOS Shortcut

The Shortcut starts and stops the VM from a phone. Create a key that can only resume and stop this one sandbox:

```bash
boat api-key create ios-shortcut --ttl 365d --sandbox <id> --actions sandbox.resume,sandbox.stop
```

boat shows the secret once. It starts with `boat_`. Paste it into the Shortcut.

Build the Shortcut with two menu items. Each one is a "Get Contents of URL" action.

**Resume**

- Method: `POST`
- URL: `https://boat.dev/api/v1/sandboxes/<id>/resume`
- Headers: `Authorization: Bearer boat_...` and `Content-Type: application/json`
- Request body (JSON): `{"ttlSeconds": 28800}`

**Stop**

- Method: `POST`
- URL: `https://boat.dev/api/v1/sandboxes/<id>/stop`
- Headers: `Authorization: Bearer boat_...` and `Content-Type: application/json`
- Request body (JSON): `{}`

The resume body is optional. Without it the sandbox keeps the 8 hour TTL it was created with. A stop saves the disk first. To read the state from the Shortcut, add `sandbox.read` to the key and call `GET https://boat.dev/api/v1/sandboxes/<id>`.

## Settings

Put overrides in `~/.config/devbox/env`:

| Variable | Default |
| - | - |
| `DEVBOX_CODE_DIR` | `~/code` |
| `DEVBOX_PRODUCT_MONO_DIR` | `$DEVBOX_CODE_DIR/product-mono` |
| `DEVBOX_PRODUCT_MONO_URL` | `https://github.com/aomi-labs/product-mono.git` |
| `DEVBOX_TS_HOSTNAME` | `devbox` |
| `DEVBOX_OP_TOKEN_FILE` | `/etc/devbox/op-service-account-token` |
| `DEVBOX_OP_VAULT` | `Aomi Dev` |
| `DEVBOX_ROOTS` | see Handoff |
