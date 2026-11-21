---
name: devbox
description: Create, use, stop, resume and delete Cecilia's on-demand boat.dev development boxes with the `devbox` command, and account for what they cost. Use whenever work needs a full Aomi stack or a Linux build host, when asked to spin up, open, stop, resume, close, clean up or list a devbox or sandbox, when a box is unreachable or "reconnecting" in T3, when asked what boxes exist or what they cost, or before running any raw `boat` command against a box.
---

# devbox

A devbox is a boat.dev VM with both Aomi repos checked out, ready in T3, and the full Aomi stack one command away. There is no pool and no fixed number. Make one box per piece of work, named after the work, and delete it when the work is pushed.

`devbox` is the only tool for this. Do not reach for raw `boat new`, `boat delete` or `boat extend` on a box: they skip the steps below that keep keys, T3 links and git work straight. Read-only `boat` commands (`boat list --all`, `boat billing`) are fine.

## Where you are

Check first, because the commands differ.

| You are on | How to tell | What you may run |
|---|---|---|
| The Mac (Neo) | `uname` prints `Darwin` | Everything. This is the normal place to create and delete boxes. |
| The original box, `devbox` | `hostname` or `~/.config/devbox/env` says `devbox` | `new`, `list`, `stop`, `resume`, `done` for other boxes. It cannot pair the Mac's T3 app or run `open`. |
| A feature box | `~/.devbox-new/name` exists and holds the box name | Run `stack`, `handoff`, `doctor`, `warm` locally. Route requests to create or manage other boxes to the Mac using the workflow below. |

The original box named `devbox` is special. Every command refuses it as a target, `devbox vpn` included. Never stop, delete or rename it unless Cecilia says so in this conversation.

## Request another box from this thread

`$devbox` works from a feature-box thread too. The agent routes the request through T3; a bare `devbox new` in the feature box's shell still runs locally and cannot provision another box.

1. Identify the current host and feature name. On the Mac or original controller, run the lifecycle command directly. On a feature box, use the connected **T3 Mac** tools to read the Mac environment identity. If those tools are unavailable, use `t3_environment_links` and select Cecilia's Mac (Neo) by its returned identity, retaining its `environmentId`. Do not assume that the Mac linking A also gives A a link back to the Mac.
2. Use that controller's `orchestrator_capabilities`, then `delegate_task` with `mode: "wait"`, `isolation: "shared"`, and the verified Mac `environmentId` in `target`. Keep the current provider/model and permissions; if unavailable, report the constraint. This skill explicitly authorizes one controller delegate for the requested lifecycle action. Keep this conversation on A; provisioning B does not move this thread or start a development thread on B.
3. Give the delegate the exact requested feature name and action, current box A's name, and any user constraints. For creation: read the controller's devbox skill, run `devbox list`, create B with `devbox new B` if absent, resume it if stopped, or return the existing running box. For other actions, run only the requested lifecycle command on the named target. Do not stop or delete A as part of creating B. Keep Boat, 1Password and Tailscale management credentials on the controller.
4. Ask the delegate to return the command outcome, B's name, SSH address, T3 connection/project details, and any remaining desktop pairing step. Follow the task's returned wait/continuation instructions and report the completed result in this thread. An accepted task or opened pairing URL alone is not completion. After a timeout or uncertain result, recover the existing task before submitting another create request.

If the Mac is not linked, use `t3_environment_link` with hint `Cecilia's Mac (Neo)` to present the connection card. If it is offline, tell Cecilia to wake it and make T3 reachable. Resume after the connection is available. Do not silently switch controllers or install management credentials on A. The original `devbox` can be used instead when Cecilia requests it and its required controller credentials are available; Mac desktop pairing still needs the Mac.

## Lifecycle

```
devbox new <feature>      # box, code, branches, T3 link, T3 app project; no stack
devbox stack [<feature>]  # build, start, warm and verify the full stack
devbox open <feature>     # Mac only; Portal at http://localhost:8078 until Ctrl-C
devbox stop <feature>     # snapshot and stop; costs nothing while stopped
devbox resume <feature>   # about 2 min; restarts the stack only if it was started
devbox done <feature>     # pushes work, then deletes the box
devbox list               # every box: state, hours, cost
```

**Naming.** `<feature>` is one DNS label: lowercase letters, digits and hyphens, at most 40 characters. It becomes the box name, the tailnet host `<feature>.ratfish-drum.ts.net`, the T3 project name and the branch `cecilia/claude/<feature>` in both repos. Pick the name of the work (`fix-login`), not a number.

**Before `new`.** Run `devbox list`. If a box for this work already exists, stopped or not, `resume` it; `new` refuses a name that is taken.

**`new` and `stack` are separate.** `new` means "a box to work on, as soon as possible". It returns once the box is in T3 with both repos on `cecilia/claude/<feature>`; most of its time is Boat loading the snapshot. It does not build or start the stack. When the work needs the running app (Portal, backend, DB), run `devbox stack` on the box, or `devbox stack <feature>` from the Mac. Skip it for work that only needs the code. `stack` builds, so the first run on a box takes a while; a failed run can simply be rerun.

**Working on it.** In T3, pick the project named `<feature>`. Over SSH: `ssh -i ~/.ssh/ascii_box_ed25519 user@<feature>.ratfish-drum.ts.net`. Code is in `~/code/product-mono` and `~/code/aomi`. Use the `aomi-workflow` skill for the stack itself.

**The Portal.** Every box serves it on its own `http://localhost:8078`. It exists only after `devbox stack`. `devbox open <feature>` forwards it to the Mac, one box at a time. Privy, Para and Better Auth all accept that one address, so no box needs its own registration. Do not switch a box to a tailnet URL to work around a sign-in problem; that address is not registered anywhere.

## Sync local changes into an ongoing box

`devbox sync <feature>` pushes the current machine's visible skills and development env files to a running feature box. Use `--skill aomi-workflow` for one installed skill, `--skill-path <directory>` for a locally edited checkout skill, `--skills` for skills only, `--env` for env only, or `--dry-run` to preview. Repeated `--skill`/`--skill-path` flags select multiple skills. Sync does not restart the stack or T3.

Default sync and `--env` also copy the variable-to-1Password reference map at `~/.config/1password-terminal/api-keys.env` when it exists. The box resolves individual keys with its own 1Password access. Sync reads the current map each time you run it.

Run directly on the Mac or a box with SSH access to the destination. When working in A without SSH access to B, route one controller delegate using the connection workflow above and ask it to run `devbox sync B --from A` with the requested scope. This reads A's actual files through the controller; do not sync the Mac's copies in their place. No controller credentials should be installed on A. This skill authorizes that controller delegate for sync and its verification against existing boxes.

Sync follows source skill symlinks and installs snapshots into all three agent directories. For duplicate names Codex takes precedence, then Claude, then `.agents`. `aomi-workflow` runs its installer so `aomi-dev` also updates. Env sync includes only conventional development files in the two repos and Portal, not box configuration or login credentials. Existing values are copied verbatim. Check paths when crossing Mac/Linux. Backups and received skill snapshots are kept in the printed `~/.local/state/devbox-sync/` directory; do not delete a snapshot while skill links point to it. Other skills and source-absent env files are preserved. Report the sync scope, target, checks and any required service restart; remove temporary test skills after verification.

## VPN / exit node

`china-vpn` is a small Boat box that serves as a Tailscale exit node, so the Mac and the iPhone can reach the internet from Europe. Run these on the Mac:

```
devbox vpn status          # exit nodes, key expiry, current exit node, egress IP and country, Mullvad, Boat lifetime
devbox vpn setup           # create or repair china-vpn; approve its routes; key expiry off (idempotent)
devbox vpn use fr|us|off   # Mac only: exit through china-vpn, a Mullvad US node, or nothing
devbox vpn check           # one PASS/FAIL line per check; non-zero on failure
```

- `china-vpn` is an always-on appliance, not a dev box. It is a plain `small` Boat VM made with `--no-auto-stop`, with no repos, T3, stack or idle timer, so it never stops by itself. `devbox done china-vpn` deletes it without the git handoff, because it holds no work. `resume` sends you to `vpn setup`. Delete it after the trip.
- `setup` creates the box when it is missing: Tailscale, IP forwarding in `/etc/sysctl.d/99-tailscale-exit-node.conf`, and the tailnet join with the same tagged auth key that `devbox new` uses. Otherwise it resumes the box if it is stopped and reruns the same script over SSH. It then approves `0.0.0.0/0` and `::/0` and disables key expiry on `china-vpn`, `cecilias-macbook-neo` and `iphone171`. The Tailscale API token stays on the controller.
- `--node <box>` (or `DEVBOX_VPN_NODE`) selects another exit-node box name. `DEVBOX_VPN_TYPE` sets the size that `setup` creates it with. `vpn` never touches the original `devbox`.
- Boat VMs are OVH machines in Europe, never in the US. `china-vpn` exits in France (Lille, OVH), and other boxes have exited in Poland. US egress comes from Tailscale's Mullvad add-on, which Cecilia buys and grants per device in the admin console. `use us` fails clearly until a Mullvad US node shows up in `tailscale exit-node list`.
- iPhone: Tailscale app → Exit Node → pick `china-vpn` or a Mullvad US node.
- China: install the Tailscale app before leaving, because China's App Store does not have it. Keep key expiry off so that no device needs a fresh login abroad. The Great Firewall may throttle WireGuard/UDP; Tailscale then falls back to slower DERP relays. A foreign roaming eSIM is the fallback when the tailnet is unusable.

## Idle stop

A box stops by itself two hours after its last use. A timer on the box checks every five minutes for a connected T3 client, a recent agent turn or an open SSH session, and pushes the stop time out while any is present. So:

- Do not extend a box's lifetime by hand, and do not stop a box just to save money mid-task.
- A T3 app left open on an awake Mac counts as use and keeps its boxes on. If a box must stop while T3 stays open, run `devbox stop <feature>`.
- A stopped box is not a failure. `devbox resume <feature>` brings it back with its disk intact. Stopped disks are kept 14 days, then gone.

## Closing a box

`devbox done <feature>` is the only way to delete one. It runs `devbox handoff` on the box and refuses if anything is unpushed, then deletes the VM and removes its Tailscale registration, local T3 environment link and Boat key. Add `--yes` to skip typing the name. Use `--force` only for a box that is stopped and whose work you have confirmed is already on GitHub.

If `done` refuses, read its `REPORT` lines. Each names a checkout it would not push. Fix that checkout (commit on a `cecilia/*` branch, or discard what is disposable), then run `done` again. Never delete the box another way to get past a refusal.

`down` is an alias for `done`. Cleanup removes the exact Tailscale device, Boat key and local T3 environment link. If a step fails, rerun `devbox down <feature> --yes` by name, even when the VM is already gone. The controller needs `op://Employee/Tailscale API/credential` (or `DEVBOX_TS_API_TOKEN_REF` / `DEVBOX_TS_API_TOKEN_FILE`); this management token never goes into boxes.

The installed T3 desktop version has no unpair CLI. Remove the box’s desktop backend under Settings → Connections; report this remaining step explicitly. A local environment unlink does not remove a desktop connection.

New boxes use Claude and ChatGPT subscriptions, with no API-key fallback. The controller supplies its Codex `auth.json` and the Claude setup-token stored at `op://Employee/Claude Code subscription/credential`. `devbox auth` checks credentials and reloads T3, refusing while work is active. Stop and delete also refuse active T3 runs. Local DB data survives stop/resume, but deletion discards DB data and non-Git files.

## Bookkeeping

Boat is the ledger. Do not keep a list of boxes in a file, a note or a repo; it goes stale the moment a box stops itself.

- **What exists:** `devbox list` shows every box with state, hours and cost this month. `boat list --all` is the raw version; plain `boat list` hides stopped boxes.
- **What it costs:** a `large` box is about 0.072 USD an hour while on and nothing while stopped. The plan covers about 278 large-box hours a month. `boat billing` and `boat usage` show the balance.
- **Whose box:** the name is the feature, and the branch `cecilia/claude/<feature>` on GitHub holds its work. That is the whole record.
- **Keys:** each box has one Boat key named `devbox-<feature>`, limited to that box. `boat api-key list` should show one per live box and none for deleted ones. A leftover `devbox-<name>` key with no box is safe to revoke.

When asked for a status, report from `devbox list` run just now, not from memory or an earlier message.

At the end of a piece of work, do the tidy-up in this order: push (`devbox handoff` on the box, or just let `done` do it), `devbox done <feature>`, confirm with `devbox list` that the box is gone, then report any incomplete cleanup, including the desktop connection step above.

Boxes named `devbox-2`, `devbox-4`, `golden-build` and `archive-…` predate this scheme or belong to the snapshot build. Leave them alone unless asked. `china-vpn` is the exit-node appliance (see VPN / exit node).

## When something is off

- **T3 says a box is "reconnecting".** The box most likely stopped itself. Check `devbox list`; if it is stopped, `devbox resume <feature>`.
- **`new` or `join` fails with "joined the tailnet as `<name>`-1".** An old machine still holds the name in Tailscale. Remove it in the admin console, or pick another name.
- **`stack` fails.** The box is still usable in T3. Read the error, fix the cause, and run `devbox stack` again; `resume` leaves the stack alone until one run succeeds.
- **`new` fails partway.** The box stays up for inspection. Read `~/.devbox-new/setup.log` on it, then `devbox done <feature>` once you have what you need, and say so.
- **Port 8078 is busy on the Mac.** Another `devbox open` is running. Only one box's Portal can be open at a time; stop the other with Ctrl-C.
- **A box has no Boat key** (`new` fails readiness). Its idle timer cannot extend it, so it stops two hours after each start even while in use. `devbox resume <feature>` grants the key again.

## What not to do

- Do not create a box for a five-minute check that the Mac or the current box can do.
- Do not reuse one box for unrelated work to save the wait for `new`. The name stops matching the work and `done` becomes unsafe.
- Do not leave a finished box stopped "just in case". Its work is in git; delete it.
- Do not put secrets on a box by hand. `new` installs what a box needs from 1Password.
