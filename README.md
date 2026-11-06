# devbox

devbox turns a fresh boat.dev VM into Cecilia's Rust build host. It also hands work between the Mac and the VM.

The Mac runs the frontend and daily work. The VM runs Rust only: product-mono backend builds, tests, clippy and the backend itself. The Mac frontend reaches the VM backend over Tailscale.

| Command | Where | What it does |
| - | - | - |
| `devbox bootstrap` | VM | Sets up T3 headless, aomi-dev, Tailscale, PostgreSQL 17, `op` and rustup. Safe to rerun. |
| `devbox doctor` | VM | Checks each piece and exits non-zero when one fails. |
| `devbox handoff [--dry-run]` | Mac or VM | Commits WIP and pushes dirty `cecilia/*` worktrees before you switch hosts. |
| `devbox op <args>` | VM | Runs the 1Password CLI with the VM's service account token. |
| `devbox boot <user>` | VM, systemd | Restores state that boat snapshots drop. The `devbox-boot` unit runs it. |

## Setup

1. Create the 1Password service account first: Developer, then Service Account, read access to "Aomi Dev" only. Its vault access is fixed at creation, so the vault must exist before it.
2. Create the VM:

   ```bash
   boat new --type large --ttl 28800 --name devbox
   ```

   The free trial caps auto-stop at 2 hours. Use `--ttl 7200` until the plan is paid. The TTL counts from each start or resume. SSH does not extend it. Run `boat extend <id> --hours N` to set a new remaining time.
3. Sign in with `gh` before cloning. This repo is private. boat VMs ship with `gh`.

   ```bash
   boat ssh <id>
   gh auth login
   gh repo clone CeciliaZ030/devbox ~/code/devbox
   ~/code/devbox/bin/devbox bootstrap
   ```

   Bootstrap asks for the service account token once. It prints the Tailscale login URL on the first run.
4. In the Tailscale admin console, disable key expiry for the `devbox` machine. The node drops off the tailnet when its key expires.
5. Run `devbox doctor`. It prints the MagicDNS name. The Mac frontend calls `http://devbox.<tailnet>.ts.net:<port>`.

## Phone and Dot

The phone only steers. It resumes the VM and talks to agents through Dot.

### Resume from the phone

Create a key that can only read, resume, stop and update this one VM:

```bash
boat api-key create devbox-phone --sandbox <id> \
  --actions sandbox.read,sandbox.resume,sandbox.stop,sandbox.update --ttl 365d
```

The secret is shown once. Paste it into the Shortcut and nowhere else.

Build an iOS Shortcut named "Resume devbox" with one action, **Get Contents of URL**:

| Field | Value |
| - | - |
| URL | `https://boat.dev/api/v1/sandboxes/<id>/resume` |
| Method | POST |
| Header | `Authorization` = `Bearer <key>` |

Make a second Shortcut, "Stop devbox", with the same fields and `/stop` in the URL. `GET https://boat.dev/api/v1/sandboxes/<id>` returns the state. A resume is a reboot, so wait about a minute before T3 shows the VM online.

### Dot (ChatGPT)

Dot reaches each host through its T3 MCP URL. ChatGPT is hosted, so it needs the T3 Connect address. A Tailscale address does not work from ChatGPT.

1. Get the URL. In T3, open **Settings → Environments**, open the host's menu and choose **Copy MCP URL**. The devbox URL looks like `https://prod-<id>.t3coderelay.com/mcp`. The Mac needs T3 Connect turned on in **Settings → Sharing & access** first.
2. In ChatGPT, open **Settings → Apps**, turn on developer mode, then create an app with a custom MCP server.
3. Paste the URL and choose **OAuth**. No client ID or secret is needed.
4. Create the app and approve the T3 sign-in page. Pick **Full access** so Dot can start and message threads.
5. Repeat for the other host. Name the apps "T3 Mac" and "T3 devbox" so Dot can tell them apart.

A sign-in lasts 30 days. Revoke an app in T3 under **Settings → Sharing & access**.

## Why state lives where it does

A stop removes the machine and keeps the disk for at least 14 days. A resume is a reboot. The snapshot keeps `/home/user`, installed packages and enabled systemd units. It drops `~/.cache`, the hostname and firewall rules.

- aomi-dev reads its host policy only from `~/.cache/aomi-dev/policy.json`. Bootstrap moves that directory to `~/.local/state/aomi-dev`. The `devbox-boot` unit links it back at every start. Cargo targets live under `~/code/.worktrees/.state/cache` and persist as usual.
- Tailscale runs with a fixed `--hostname=devbox`, so the MagicDNS name survives a resume. `--operator` lets aomi-dev run `tailscale serve` without sudo.
- With kernel networking, `devbox-boot` runs `ufw allow in on tailscale0` at every start. boat's own `wg0` tunnel and TCP 8911 stay untouched. Without `/dev/net/tun`, tailscaled runs in userspace mode.
- PostgreSQL 17 comes from PGDG because Ubuntu 24.04 ships 16. aomi-dev expects `postgres/postgres` on `127.0.0.1:54322`. The server listens on localhost only.
- boat rewrites `~/.config/gh/hosts.yml` with its own GitHub app token and injects `GITHUB_TOKEN` into SSH sessions. Neither reads aomi-labs repos. Bootstrap keeps the real login in `~/.config/gh-devbox` and points `GH_CONFIG_DIR` at it for shells, the T3 service and the git credential helper.
- boat regenerates SSH host keys on every resume. `devbox-boot` saves the first set in `~/.local/state/devbox/ssh-host-keys`, owned by root with mode 0700, and restores it at every start. Clients keep one known_hosts entry.
- `devbox-boot` adds `ufw allow in on tailscale0` at every start. ufw matches the interface by name, so the rule does not wait for tailscaled.
- The 1Password token sits in `/etc/devbox/op-service-account-token`, owned by root with mode 0600.

Bootstrap writes this aomi-dev policy and keeps any other keys:

| Field | Default | VM | Reason |
| - | -: | -: | - |
| `cache_gib` | 90 | 60 | Budget for managed Cargo targets on a 111 GB disk. |
| `cargo_lanes` | 2 | 2 | Two worktrees compile at the same time. |
| `reserve_gib` | 20 | 15 | Free disk a build needs before it is admitted. |
| `stop_free_gib` | 5 | 8 | boat snapshots fail at 95% disk use, about 5.5 GB free. A floor of 8 keeps stop and resume working. |
| `max_jobs` | 32 | 4 | aomi-dev plans 1.25 GB per Rust worker. Crates such as diesel, rig-core and alloy need more. On 16 GB with 5 workers the build cgroup sat over `MemoryHigh` and stalled about 65% of the time. 4 workers keep it under the limit. |
| `memory_reserve_gib` | 4 | 2 | The VM runs nothing else, so the build can use more of its 16 GB. |
| `rust_worker_gib` | 1.25 | 3 | Heavy crates take about 2.8 GB each. A backend build with 4 workers in a 6.6 GiB grant took 272 minutes. 3 GiB per worker keeps the workers inside the grant. Needs product-mono#1656. Older aomi-dev ignores the key. |

## Handoff contract

Agents push at the end of each turn on `cecilia/<provider>/<work>` branches. Run `devbox handoff --dry-run`, then `devbox handoff`, before you switch hosts.

- It scans `~/Code` and `~/Code/.worktrees` on the Mac, and `~/code` and `~/code/.worktrees` on the VM, four levels deep. `DEVBOX_ROOTS` overrides the list.
- A commit counts as unpushed when `origin/<branch>` lacks it. On a detached HEAD or a branch with no `origin/<branch>`, it counts when no remote ref has it.
- On a `cecilia/*` branch it runs `git add -A`, commits `wip: devbox handoff from <host>` with `--no-verify` and does a plain push to the same branch on origin.
- It prints a `REPORT` line and touches nothing for any other branch, a detached HEAD, a merge or rebase in progress, a repo without origin, or a submodule with unpushed work.
- It never force-pushes and never stashes. A rejected push is a `REPORT` line.
- It exits non-zero when any line needs attention.

## Secrets

"Aomi Dev" holds dev and staging values. The VM reads only that vault. "Aomi Prod" holds production values, and phase 1 writes nothing there. Each provider is one item, such as "Anthropic" or "Para Staging". Single keys use the field `credential`. Item names avoid parentheses because `op://` references reject them.

Run the phase 1 import once on the Mac:

```bash
secrets/op-import-phase1.py --official-toml <path>/official_apps.secrets.toml           # dry run, no op login
op signin
secrets/op-import-phase1.py --apply --official-toml <path>/official_apps.secrets.toml
```

The script needs Python 3.11 or newer. macOS `/usr/bin/python3` is 3.9, so use Homebrew's. Leave out `--official-toml` to skip the official app keys. `--vault NAME` and `--zshenv PATH` change the defaults. The script reads values from `~/.zshenv`, the shell environment and the TOML file.

- The dry run prints item/field, source and status for each entry. It never calls `op`.
- Values never reach stdout, stderr, argv or logs. Each item goes through a 0600 JSON template in a private temp dir, which `op item create|edit --template` reads.
- Any production-looking variable, item, field, vault or URL host stops the run before the first write.
- It finds items by exact title and edits the match by ID. A failed lookup or a duplicate title stops the run.
- Imported values overwrite existing fields. Generated dev keys are created once and never replaced.

Then, on the VM:

```bash
cp ~/code/devbox/secrets/env.dev.op.tpl ~/code/product-mono/.env.dev
devbox op inject -i ~/code/devbox/secrets/official_apps.secrets.op.tpl -o ~/.config/aomi/official_apps.secrets.toml
chmod 600 ~/.config/aomi/official_apps.secrets.toml
```

aomi-dev resolves the `.env.dev` references at launch. Set `AOMI_OFFICIAL_APP_SECRETS_TOML` to the rendered file.

## Troubleshooting

```bash
devbox doctor                                   # what is broken
sudo systemctl status devbox-boot.service       # resume restore
tailscale status                                # tailnet state
systemctl --user list-units 't3*'               # T3 headless
devbox op vault list                            # must list only "Aomi Dev"
devbox handoff --dry-run                        # what a handoff would do
tests/run.sh                                    # mocked handoff and import checks
```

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
| `DEVBOX_ROOTS` | see Handoff contract |
