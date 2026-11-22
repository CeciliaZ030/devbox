# devbox

devbox turns a fresh boat.dev VM into Cecilia's Rust build host and hands work between the Mac and the VM. aomi-dev runs the stacks; its stack shapes (full, backend only, split across hosts) are in product-mono `.agents/skills/aomi-workflow/references/runtime.md`.

| Command | Where | What it does |
| - | - | - |
| `devbox bootstrap` | VM | Sets up T3 headless, aomi-dev, Tailscale, PostgreSQL 17, `op` and rustup. Safe to rerun. |
| `devbox doctor` | VM | Checks each piece and exits non-zero when one fails. |
| `devbox handoff [--dry-run]` | Mac or VM | Commits WIP and pushes dirty `cecilia/*` worktrees before you switch hosts. |
| `devbox op <args>` | VM | Runs `op` with the VM's service account token. |
| `devbox enroll <box>` | Controller | Give a running development box its own wallet-ledger deploy key and install personal skills from GitHub. New and resumed feature boxes do this automatically. |
| `devbox sync <box> [--from <box>] [--skill <name>] [--env] [--dry-run]` | Mac or VM | Pushes local skills and development env files to a running feature box. `--from` relays another box through this controller. Backs up overwritten files; does not restart services. |
| `devbox skills [--dry-run]` | Mac or VM | Mac: pushes `~/.agents` (personal skills, repo snapshots, `skills-sync`) to the VM and relinks there. VM: relinks `~/.claude/skills` and `~/.codex/skills` from the pushed home and hooks `skills-sync` into Claude's settings. |
| `devbox warm [url]` | VM | Loads the Portal in headless Chrome until Vite's cold bundle is done. Run it after `aomi-dev up` on every create or resume, before handing out the URL. |
| `devbox prime [workspace]` | VM | Prepares and primes the saved Vite frontend in isolation, then stops it while preserving generated caches. Defaults to `vm`. New and resume run it before the full stack. |
| `devbox list` | Mac or VM | Every sandbox on the account with state, size, running hours and cost. FEATURE is filled only for an older `devbox-N` box. |
| `devbox golden [--warm]` | Mac or VM | Builds a fresh box with `bootstrap --golden`, scrubs every credential, runs `doctor --golden`, saves it as the `golden` snapshot and stops the build box. `--warm` builds both repositories once so the caches are hot. |
| `devbox new <feature>` | Mac or VM | Creates a box named `<feature>` from `golden`, waits for hydration, joins the tailnet (which starts T3), checks out `cecilia/claude/<feature>` in both repos and refreshes aomi-dev. It gives the box a Boat key for its idle timer, links T3 here and returns. It does not start the stack: the box is for working on as soon as possible. Refuses a name that already has a box, stopped ones included. |
| `devbox stack [<feature>]` | Box, Mac or VM | Plans, primes, builds and starts the full stack, then requires browser warming and application verification. With no name it runs on the feature box it is on; with a name it runs on that box over SSH. |
| `devbox stop <feature>` | Mac or VM | Stops the stack and snapshots the box. boat keeps the disk 14 days. A box also stops by itself two hours after its last use. |
| `devbox resume <feature>` | Mac or VM | Resumes and waits for hydration, refreshes the controller and the idle timer, and checks agent credentials. If the box's stack was ever started, it loads the box's saved credentials, primes Vite, starts the staged Rust binaries, then requires browser warming and application verification. A box whose stack was never started comes back without one. |
| `devbox open <feature>` | Mac | Forwards the box's Portal to `http://localhost:8078` here until Ctrl-C. One box at a time. A box that publishes on the tailnet just gets its URL printed. |
| `devbox done <feature> [--yes] [--force]` | Mac or VM | Runs `devbox handoff` on the box and refuses while anything is unpushed. Checks for active T3 runs and cleanup access, deletes the VM, then removes its Tailscale device, T3 environment link, Boat key and saved SSH host key. `down` is an alias; retry by feature name after partial cleanup. Asks for the box name first unless `--yes`. `--force` skips the unpushed-work check, which is the only way to delete a stopped box. |
| `devbox idle [--install \| --dry-run]` | VM, systemd | Extends this box's lifetime while it is in use. `--install` writes and enables the `devbox-idle` timer; bootstrap, `new` and `resume` run it. |
| `devbox join` | VM, setup | On a new box: installs the token file, signs in to GitHub and Tailscale under the box name, installs Claude and ChatGPT subscription credentials, starts T3 with tailnet access, deletes the input credential files. `devbox new` runs it. |
| `devbox scrub` | VM | Removes every credential before a golden snapshot. `devbox golden` runs it. |
| `devbox doctor --golden` | VM | Checks that nothing is signed in and no token-shaped string sits in `$HOME`. |
| `devbox vpn status\|setup\|use fr\|us\|off\|check [--node <box>]` | Mac | Creates or repairs `china-vpn` (or `--node <box>` / `DEVBOX_VPN_NODE`), a small always-on Boat box that serves as a Tailscale exit node: IP forwarding, advertise, route approval and key expiry off via the API. It also switches the Mac's exit node. Never touches `devbox`. See [the skill](skills/devbox/SKILL.md#vpn--exit-node). |
| `devbox boot <user>` | VM, systemd | Restores what a boat resume drops. The `devbox-boot` unit runs it. |

## Requesting a box from another box

Invoke `$devbox` in a feature-box T3 thread to have the agent delegate provisioning to Cecilia's Mac through the connected T3 Mac tools or a linked Mac environment. The Mac must be awake and reachable. The skill returns the new box's details in the original thread; open a thread on the new box to work there. Controller credentials stay on the Mac. This is agent routing using T3's existing delegation tools; shell commands on a feature box still execute locally. See [the devbox skill](skills/devbox/SKILL.md#request-another-box-from-this-thread) for the routing and connection flow.

## Setup

1. Create the 1Password service account: Developer, then Service Account, read access to "Aomi Dev" only. Vault access is fixed at creation.
2. `boat new --type large --ttl 7200 --name devbox`. boat counts the lifetime from each start or resume, not from the last activity; the idle timer below is what keeps a box in use from being stopped.
3. On the VM: `gh auth login`, `gh repo clone CeciliaZ030/devbox ~/code/devbox`, `~/code/devbox/bin/devbox bootstrap`. Bootstrap asks for the service account token once and prints the Tailscale login URL.
4. In the Tailscale admin console, disable key expiry for `devbox`.
5. `devbox doctor`.

## How the VM stays usable

- **Secrets.** The service account token sits in `~/.config/devbox/op.env` (0600). Shells and the T3 service load it, so aomi-dev resolves `op://` refs in `.env.dev` anywhere. Start `.env.dev` from `secrets/env.dev.op.tpl`.
- **GitHub.** boat injects a `GITHUB_TOKEN` and rewrites `~/.config/gh` with a token that cannot read aomi-labs. The real login lives in `~/.config/gh-devbox`; shells, git and T3 use it.
- **Resume.** A resume is a reboot that drops `~/.cache`, the hostname, the SSH host keys and the tailnet firewall rule. `devbox-boot` relinks aomi-dev's state from `~/.local/state/aomi-dev`, restores the saved host keys and adds `ufw allow in on tailscale0`. Tailscale keeps the fixed hostname `devbox`.
- **Cold Portal.** Vite bundles the Portal on the first browser request, and boat hydrates the disk lazily, so the first page load after a create or resume takes minutes while aomi-dev already reports the frontend healthy. `devbox warm` loads `https://<name>:3443` in headless Chrome until a load finishes in under 5 seconds (`DEVBOX_WARM_FAST`), within 15 minutes (`DEVBOX_WARM_BUDGET`). Pass another URL for a different port or box.
- **Builds.** Bootstrap writes aomi-dev's policy for 16 GB: `cache_gib` 60, `reserve_gib` 15, `stop_free_gib` 8 (boat snapshots fail near 95% disk), `memory_reserve_gib` 2 and `rust_worker_gib` 3 (heavy crates take about 2.8 GB each).
- **Postgres.** PostgreSQL 17 from PGDG on `127.0.0.1:54322`, `postgres/postgres`, localhost only.

## Boxes

Each feature gets its own box running the whole stack: Portal, both Edges, backend, manager, Agent API, payment and Postgres. The Mac or the original VM only drives it. There is no pool size: a box exists while its feature needs one, costs money only while it is on, and is deleted when the feature is done.

- **Golden snapshot.** `devbox golden` builds it from a fresh `--no-env` box: Rust toolchain, Node and pnpm, Postgres 17, `op`, `gh`, Tailscale, T3, Chrome, aomi-dev, both checkouts, `.env.dev` with `op://` refs only, and the `vm` workspace. It holds no 1Password token, GitHub login, Codex auth, Tailscale identity or saved SSH host-key cache. `doctor --golden` must pass before saving. A GitHub token is lent for the clones and scrubbed. Rebuild it after `main` moves far enough that the caches are cold.
- **Startup.** The controller waits for Boat to finish hydrating the snapshot before releasing setup. Each new box installs the current controller, generates its own persistent SSH identity, and refreshes aomi-dev from its checkout. `new` stops there and leaves `~/.config/devbox/stack-off` on the box. `devbox stack` removes that marker once the stack is up; `stop` and `resume` skip the stack while it is present. In `devbox stack`, isolated Vite priming precedes full-stack startup; browser warming and application verification must both pass before it reports ready.
- **Names.** A box is named after its feature, and that name is also its tailnet hostname, so a feature is one DNS label: lowercase letters, digits and dashes. `devbox new` refuses a name that already has a box, running or stopped; resume that one. The name records what the box was made for. Nothing stops an agent on it from switching branches. Boxes made earlier are `devbox-1` to `devbox-6`; the `~/.config/devbox/slots` file on the host that made them is still read, so they answer to their feature. The original `devbox` is never created, stopped, resumed or deleted by these commands, `devbox vpn` included.
- **Idle stop.** boat stops a box when its lifetime runs out, even in the middle of work. The `devbox-idle` timer runs `devbox idle` every five minutes. While the box is in use it sets the remaining lifetime back to two hours (`DEVBOX_IDLE_SECONDS`); when it is not, it does nothing, so the box stops two hours after its last use. In use means any of `DEVBOX_IDLE_SIGNALS` (default `t3 agent ssh`): a T3 client holds a connection to the box, a T3 agent turn wrote an event in the last ten minutes, or an SSH session is open. A T3 app left open on an awake Mac counts as a connected client and keeps its boxes on; set `DEVBOX_IDLE_SIGNALS="agent ssh"` on a box to ignore it.
- **Boat key per box.** Boxes are created with no Boat login, so a box could not extend itself. `devbox new` creates a key named `devbox-<name>` that can read and update that one box and nothing else, and signs the box's boat CLI in with it over SSH stdin. `devbox done` revokes it. The original `devbox` uses its own Boat login and `DEVBOX_BOX_ID` in `~/.config/devbox/env`.
- **Portal address.** With `DEVBOX_EXPOSE=local` (the default) every box serves its Portal on its own loopback at `http://localhost:8078` (`DEVBOX_LOCAL_PORT`), one address shared by every box, so nothing is registered per box. Better Auth and Para accept it as is. Privy does not until `http://localhost:8078` is added once to the app's allowed domains in the Privy dashboard; without that, Privy answers `invalid_origin` and Privy sign-in fails. `devbox open <feature>` forwards that port to this machine, one box at a time; agents on the box use the same address there. `DEVBOX_EXPOSE=tailscale` publishes `https://<name>.ratfish-drum.ts.net:3443` instead, which has to be registered with Privy, Para and Better Auth for each box name.
- **Done.** The work lives in git. `devbox done` pushes it and deletes the box, its Boat key and its T3 link. The controller removes the exact Tailscale device through its API. Its private management token defaults to `op://Employee/Tailscale API/credential` and never enters the box. Cleanup failure exits nonzero; repeat `devbox down <feature> --yes` even after the VM is absent. A stopped box nobody resumes loses its disk after 14 days anyway.
- **Credentials into a box.** `devbox new` reads the subscription credentials described below, plus three infrastructure values: the box's 1Password service account token (`DEVBOX_OP_TOKEN_REF`, or this host's own token file), the Tailscale auth key (`DEVBOX_TS_AUTHKEY_REF`, default `op://Aomi Dev/Tailscale devbox auth key/credential`, a reusable key tagged `tag:devbox`) and this host's `gh` token. They go in as 0600 files through `boat new --file`, never on argv or in boat's stored environment. `devbox join` consumes them and removes transient inputs on success or failure. Installed credentials persist only on that box until deletion.
- **T3.** Each box runs T3 with tailnet access, linked environments enabled, and no T3 Connect account. Claude uses a `claude setup-token` subscription token from `op://Employee/Claude Code subscription/credential`; Codex uses the controller’s ChatGPT `auth.json`. API-key fallback is disabled for both in T3. Interactive Bash shells also load the Claude subscription token. `devbox auth` checks credentials and reloads T3 when no run is active. Neither credential is baked into golden. `devbox new` mints a five-minute pairing code over SSH and links the box here. "Linked environments" must also be enabled under Settings → Labs on the controller.
- **T3 name and app.** `join` sets the box's OS hostname to its name before T3 starts, because T3 shows the hostname as the environment's name; `boot` puts it back after each resume. On a Mac, `new` also adds a project titled `<feature>` at `/home/user/code` on the box and opens a `t3code://pair` link to request desktop pairing. Complete that pairing in the app before expecting its project in the picker; opening the link is not a pairing acknowledgement. `done` does not remove that backend from the app: delete it under Settings → Connections.
- **Size.** `DEVBOX_TYPE` defaults to `large` (8 vCPU, 16 GB); `xlarge` needs the $100 boat plan.

Local PostgreSQL data survives stop/resume with the VM disk. Deleting a box permanently deletes its local DB and non-Git files; handoff only preserves Git work. Subscription tokens and the Tailscale API token must be renewed when they expire.

## Phone and Dot

- **Resume from the phone.** iOS Shortcuts call `POST https://boat.dev/api/v1/sandboxes/<id>/resume` (or `/stop`) with `Authorization: Bearer <key>`. The key is `boat api-key create devbox-phone --sandbox <id> --actions sandbox.read,sandbox.resume,sandbox.stop,sandbox.update --ttl 365d`, kept in 1Password.
- **Dot (ChatGPT).** Each host is a custom MCP app in ChatGPT: the T3 MCP URL from T3 Settings → Environments, OAuth, Full access. The sign-in page asks for a pairing code: `t3 auth pairing create` on the VM, `t3 pair` on the Mac.

## Skills

Claude Code, Codex and T3 Code (which runs both) read `~/.claude/skills` and `~/.codex/skills`. Personal skills are editable in the `CeciliaZ030/agent-skills` checkout. Commit and push there, then run `~/.agents/bin/skills-sync` on another enrolled host to pull. The ledger helper syncs its separate repo before access.

On the Mac every entry is a symlink that `~/.agents/bin/skills-sync` resolves from one home, `~/.agents`. `devbox skills` on the Mac copies that home to the VM over rsync and runs the same script there, so both hosts see the same list. Repos not cloned on the VM (aomi-design, aomi-sdk) still serve skills from the pushed snapshot. The VM keeps its own `boat` skill and T3's `synced` bundle untouched. Settings: `DEVBOX_SSH_TARGET` (default `user@devbox.ratfish-drum.ts.net`), `DEVBOX_SSH_KEY` (default `~/.ssh/ascii_box_ed25519`).

The `devbox` skill in `skills/devbox` tells agents how to create, use, close and account for boxes. On the Mac, `~/.claude/skills/devbox` and `~/.codex/skills/devbox` link to it in this checkout. `join` writes the same text onto every new box, so agents there have it too.

## Sync updates into a running box

Run on the machine where you edited the files:

```sh
devbox sync box-b --skill aomi-workflow       # current visible skill, including local edits
devbox sync box-b --skill-path ./my-skill     # explicit local skill directory
devbox sync box-b --env                      # development environment files only
devbox sync box-b --dry-run                  # preview all skills + env, no destination writes
devbox sync box-b                            # apply all skills + env
```

When box A has no SSH key for B, run this on the Mac/controller that can SSH to both:

```sh
devbox sync box-b --from box-a --skill aomi-workflow
```

The command uses existing SSH access (`DEVBOX_SSH_KEY`, SSH agent/config and `DEVBOX_TS_DOMAIN`); it needs no Boat management credentials and does not resume stopped boxes. Give feature names, not Boat IDs. The original `devbox` is protected as a destination; it may be read with `--from`. A relay reads A's files, including uncommitted edits; it does not substitute the controller's skills. `--skill-path` is local-only.

With no scope flags, sync selects all visible skills and development env files. `--skills` selects all skills; repeat `--skill` or `--skill-path` to narrow the selection, and add `--env` to include env files. Skills resolve from Codex, Claude, then shared `.agents` directories, with the first name winning. Hidden/system entries and the `synced` bundle are excluded. Symlinks are copied as contents, so the receiving box does not need the source checkout. Use `--skill-path` when editing a checkout rather than the installed skill. Only selected skill names are replaced, and their stale files are removed by replacing the skill snapshot. Other destination skills stay intact.

Default sync and `--env` also copy the variable-to-1Password reference map at `~/.config/1password-terminal/api-keys.env` when it exists. The box resolves individual keys with its own 1Password access. Sync reads the current map each time you run it.

Env sync copies existing `.env`, `.env.local`, `.env.dev`, `.env.development`, and `.env.development.local` from the configured product-mono and frontend roots, plus the Portal's `.env.local` and `.env.development.local`. Destinations are the corresponding paths under the box's `~/code/{product-mono,aomi}`. Files absent at the source are left alone at the destination. Values are copied verbatim: use portable paths or `op://` references as appropriate. Box identity, controller configuration, SSH keys, agent logins and service-account credentials are not part of sync. Env values travel over SSH stdin, never command arguments or logs, and received env files are mode 0600.

Each applied sync prints a private directory under `~/.local/state/devbox-sync/` containing the received snapshot and backups of overwritten files/links. Keep it while those skill links are in use. Syncing `aomi-workflow` also runs its installer to refresh the machine-wide `aomi-dev`. No stack or T3 process is restarted; env changes take effect on the next service start. A failed apply exits nonzero and retains backups for recovery; it does not roll back automatically. Dry run validates the payload and destination and lists paths without writing there.

## Handoff contract

Agents push at the end of each turn on `cecilia/<provider>/<work>` branches. `devbox handoff` scans `~/Code` and `~/Code/.worktrees` (Mac) or `~/code` and `~/code/.worktrees` (VM), commits `wip: devbox handoff from <host>` on dirty `cecilia/*` branches and pushes them. It never force-pushes or stashes, and prints a `REPORT` line for anything it leaves alone. `DEVBOX_ROOTS` overrides the scan roots.

## Settings

Overrides go in `~/.config/devbox/env`: `DEVBOX_CODE_DIR`, `DEVBOX_PRODUCT_MONO_DIR`, `DEVBOX_PRODUCT_MONO_URL`, `DEVBOX_TS_HOSTNAME`, `DEVBOX_OP_TOKEN_FILE`, `DEVBOX_OP_VAULT`, `DEVBOX_ROOTS`, `DEVBOX_PORTAL_PORT`, `DEVBOX_WARM_BROWSER`, `DEVBOX_WARM_BUDGET`, `DEVBOX_WARM_FAST`, `DEVBOX_IDLE_SECONDS`, `DEVBOX_IDLE_SIGNALS`, `DEVBOX_BOX_ID`, `DEVBOX_EXPOSE`, `DEVBOX_LOCAL_PORT`, `DEVBOX_TS_DOMAIN`, `DEVBOX_TYPE`, `DEVBOX_TTL`, `DEVBOX_GOLDEN`, `DEVBOX_GOLDEN_REF`, `DEVBOX_OP_TOKEN_REF`, `DEVBOX_TS_AUTHKEY_REF`, `DEVBOX_BRANCH_PREFIX`, `DEVBOX_FRONTEND_URL`, `DEVBOX_FRONTEND_DIR`, `DEVBOX_CODEX_AUTH_FILE`, `DEVBOX_CLAUDE_TOKEN_REF`, `DEVBOX_CLAUDE_TOKEN_FILE`, `DEVBOX_TS_API_TOKEN_REF`, `DEVBOX_TS_API_TOKEN_FILE`.

`~/.config/devbox/env` is read, not executed: `KEY=value` lines, `export`, quotes, `$VAR`, and `. other-file` to include another file. Any other line is ignored with a warning.

## Code

devbox is TypeScript on [Bun](https://bun.sh) with no runtime dependencies. Every boat image ships Bun; on the Mac install it once (`curl -fsSL https://bun.sh/install | bash`).

- **Run.** `bin/devbox` runs `src/` straight from a checkout; there is no build step for local use.
- **One file on a box.** `devbox new`, `resume`, `skills` and `bootstrap` build a single-file copy of the tool and install that on the other host, so a box never needs this repository to run `devbox`. `bun run build` writes the same file to `dist/devbox`.
- **Layout.** `src/main.ts` maps each command to a file in `src/commands/`. `src/boat.ts` is every call to the boat CLI, `src/box.ts` is finding and reaching a box, and `src/core/` holds settings, the process runner, temp dirs and output. The scripts that run on a box (`new-setup.sh`, `golden-setup.sh`, `prime.py`) are real files in `src/assets/` and are bundled as text.
- **Checks.** `bun run typecheck`, `bun test tests/unit`, and `bash tests/run.sh` on Linux. `tests/run.sh` runs the real CLI against fake `boat`, `ssh`, `op`, `gh` and `t3` commands on `PATH`.
