# devbox

devbox turns a fresh boat.dev VM into Cecilia's Rust build host and hands work between the Mac and the VM. aomi-dev runs the stacks; its stack shapes (full, backend only, split across hosts) are in product-mono `.agents/skills/aomi-workflow/references/runtime.md`.

| Command | Where | What it does |
| - | - | - |
| `devbox bootstrap` | VM | Sets up T3 headless, aomi-dev, Tailscale, PostgreSQL 17, `op` and rustup. Safe to rerun. |
| `devbox doctor` | VM | Checks each piece and exits non-zero when one fails. |
| `devbox handoff [--dry-run]` | Mac or VM | Commits WIP and pushes dirty `cecilia/*` worktrees before you switch hosts. |
| `devbox op <args>` | VM | Runs `op` with the VM's service account token. |
| `devbox skills [--dry-run]` | Mac or VM | Mac: pushes `~/.agents` (personal skills, repo snapshots, `skills-sync`) to the VM and relinks there. VM: relinks `~/.claude/skills` and `~/.codex/skills` from the pushed home and hooks `skills-sync` into Claude's settings. |
| `devbox warm [url]` | VM | Loads the Portal in headless Chrome until Vite's cold bundle is done. Run it after `aomi-dev up` on every create or resume, before handing out the URL. |
| `devbox prime [workspace]` | VM | Prepares and primes the saved Vite frontend in isolation, then stops it while preserving generated caches. Defaults to `vm`. New and resume run it before the full stack. |
| `devbox list` | Mac or VM | The pool: each `devbox*` sandbox with state, size, running hours, cost and the feature it holds. |
| `devbox golden [--warm]` | Mac or VM | Builds a fresh box with `bootstrap --golden`, scrubs every credential, runs `doctor --golden`, saves it as the `golden` snapshot and stops the build box. `--warm` builds both repositories once so the caches are hot. |
| `devbox new <feature>` | Mac or VM | Creates `devbox-N` from `golden`, waits for hydration, joins the tailnet, checks out `cecilia/claude/<feature>` in both repos, refreshes aomi-dev and primes Vite. It starts the full stack on `:3443`, requires browser warming and application verification, then links T3 here. |
| `devbox stop <feature>` | Mac or VM | Stops the stack and snapshots the box (14 days), retaining its feature slot for resume. |
| `devbox resume <feature>` | Mac or VM | Resumes and waits for hydration, refreshes the controller, loads the box's saved credentials, and primes Vite. It starts the staged Rust binaries, then requires browser warming and application verification. |
| `devbox join` | VM, setup | On a new box: installs the token file, signs in to GitHub and Tailscale as `devbox-N`, authenticates Codex from Aomi Dev, starts T3 with tailnet access, deletes the input credential files. `devbox new` runs it. |
| `devbox scrub` | VM | Removes every credential before a golden snapshot. `devbox golden` runs it. |
| `devbox doctor --golden` | VM | Checks that nothing is signed in and no token-shaped string sits in `$HOME`. |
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
- **Cold Portal.** Vite bundles the Portal on the first browser request, and boat hydrates the disk lazily, so the first page load after a create or resume takes minutes while aomi-dev already reports the frontend healthy. `devbox warm` loads `https://<name>:3443` in headless Chrome until a load finishes in under 5 seconds (`DEVBOX_WARM_FAST`), within 15 minutes (`DEVBOX_WARM_BUDGET`). Pass another URL for a different port or box.
- **Builds.** Bootstrap writes aomi-dev's policy for 16 GB: `cache_gib` 60, `reserve_gib` 15, `stop_free_gib` 8 (boat snapshots fail near 95% disk), `memory_reserve_gib` 2 and `rust_worker_gib` 3 (heavy crates take about 2.8 GB each).
- **Postgres.** PostgreSQL 17 from PGDG on `127.0.0.1:54322`, `postgres/postgres`, localhost only.

## The pool

Each feature gets its own box running the whole stack: Portal, both Edges, backend, manager, Agent API, payment and Postgres. The Mac or the original VM only drives it.

- **Golden snapshot.** `devbox golden` builds it from a fresh `--no-env` box: Rust toolchain, Node and pnpm, Postgres 17, `op`, `gh`, Tailscale, T3, Chrome, aomi-dev, both checkouts, `.env.dev` with `op://` refs only, and the `vm` workspace. It holds no 1Password token, GitHub login, Codex auth, Tailscale identity or saved SSH host-key cache. `doctor --golden` must pass before saving. A GitHub token is lent for the clones and scrubbed. Rebuild after `main` moves far enough that the caches are cold.
- **Startup.** The controller waits for Boat to finish hydrating the snapshot before releasing setup. Each new box installs the current controller, generates its own persistent SSH identity, and refreshes aomi-dev from its checkout. Isolated Vite priming precedes full-stack startup; browser warming and application verification must both pass before readiness is announced.
- **Slots.** Boxes are `devbox-1` to `devbox-6` (`DEVBOX_POOL`), so six origins, `https://devbox-N.ratfish-drum.ts.net:3443`, can be registered once with Privy, Para and Better Auth. The pool holds six retained features, including stopped boxes. Stopping preserves the slot and hostname for resume; it does not make room for another feature. `~/.config/devbox/slots` maps slot to feature. The original `devbox` is slot 0 and is never created, stopped or resumed by these commands.
- **Credentials into a box.** `devbox new` reads three values: the box's 1Password service account token (`DEVBOX_OP_TOKEN_REF`, or this host's own token file), the Tailscale auth key (`DEVBOX_TS_AUTHKEY_REF`, default `op://Aomi Dev/Tailscale devbox auth key/credential`, a reusable key tagged `tag:devbox`) and this host's `gh` token. They go in as 0600 files through `boat new --file`, never on argv or in boat's stored environment. `devbox join` consumes and deletes them.
- **T3.** Each box runs T3 with tailnet access, linked environments enabled, and no T3 Connect account. Codex authenticates from the Aomi Dev OpenAI credential after joining; that auth is never baked into golden. `devbox new` mints a five-minute pairing code over SSH and links the box here. "Linked environments" must also be enabled under Settings → Labs on the controller.
- **Size.** `DEVBOX_TYPE` defaults to `large` (8 vCPU, 16 GB); `xlarge` needs the $100 boat plan.

## Phone and Dot

- **Resume from the phone.** iOS Shortcuts call `POST https://boat.dev/api/v1/sandboxes/<id>/resume` (or `/stop`) with `Authorization: Bearer <key>`. The key is `boat api-key create devbox-phone --sandbox <id> --actions sandbox.read,sandbox.resume,sandbox.stop,sandbox.update --ttl 365d`, kept in 1Password.
- **Dot (ChatGPT).** Each host is a custom MCP app in ChatGPT: the T3 MCP URL from T3 Settings → Environments, OAuth, Full access. The sign-in page asks for a pairing code: `t3 auth pairing create` on the VM, `t3 pair` on the Mac.

## Skills

Claude Code, Codex and T3 Code (which runs both) read `~/.claude/skills` and `~/.codex/skills`. On the Mac every entry is a symlink that `~/.agents/bin/skills-sync` resolves from one home, `~/.agents`. `devbox skills` on the Mac copies that home to the VM over rsync and runs the same script there, so both hosts see the same list. Repos not cloned on the VM (aomi-design, aomi-sdk) still serve skills from the pushed snapshot. The VM keeps its own `boat` skill and T3's `synced` bundle untouched. Settings: `DEVBOX_SSH_TARGET` (default `user@devbox.ratfish-drum.ts.net`), `DEVBOX_SSH_KEY` (default `~/.ssh/ascii_box_ed25519`).

## Handoff contract

Agents push at the end of each turn on `cecilia/<provider>/<work>` branches. `devbox handoff` scans `~/Code` and `~/Code/.worktrees` (Mac) or `~/code` and `~/code/.worktrees` (VM), commits `wip: devbox handoff from <host>` on dirty `cecilia/*` branches and pushes them. It never force-pushes or stashes, and prints a `REPORT` line for anything it leaves alone. `DEVBOX_ROOTS` overrides the scan roots.

## Settings

Overrides go in `~/.config/devbox/env`: `DEVBOX_CODE_DIR`, `DEVBOX_PRODUCT_MONO_DIR`, `DEVBOX_PRODUCT_MONO_URL`, `DEVBOX_TS_HOSTNAME`, `DEVBOX_OP_TOKEN_FILE`, `DEVBOX_OP_VAULT`, `DEVBOX_ROOTS`, `DEVBOX_PORTAL_PORT`, `DEVBOX_WARM_BROWSER`, `DEVBOX_WARM_BUDGET`, `DEVBOX_WARM_FAST`, `DEVBOX_POOL`, `DEVBOX_TS_DOMAIN`, `DEVBOX_TYPE`, `DEVBOX_TTL`, `DEVBOX_GOLDEN`, `DEVBOX_GOLDEN_REF`, `DEVBOX_OP_TOKEN_REF`, `DEVBOX_TS_AUTHKEY_REF`, `DEVBOX_BRANCH_PREFIX`, `DEVBOX_FRONTEND_URL`, `DEVBOX_FRONTEND_DIR`.
