---
name: devbox
description: Create, use, stop, resume and delete Cecilia's on-demand boat.dev development boxes with the `devbox` command, and account for what they cost. Use whenever work needs a full Aomi stack or a Linux build host, when asked to spin up, open, stop, resume, close, clean up or list a devbox or sandbox, when a box is unreachable or "reconnecting" in T3, when asked what boxes exist or what they cost, or before running any raw `boat` command against a box.
---

# devbox

A devbox is a boat.dev VM with both Aomi repos checked out, ready in T3, and the full Aomi stack one command away. There is no pool and no fixed number. Make one box per piece of work, named after the work, and delete it when the work is pushed.

`devbox` is the only tool for this. Do not reach for raw `boat new`, `boat delete` or `boat extend` on a box: they skip the steps below that keep keys, T3 links and git work straight. Read-only `boat` commands (`boat list --all`, `boat billing`) are fine.

## Gateway controller and Mac dashboard

Run VM lifecycle commands on the always-on `t3-gateway` as the Linux user `devbox-controller`. Run development and builds on the selected feature box. The Mac displays the project and can forward a local Portal port.

1. Use T3 Gateway's `t3_environment_read` and `t3_environment_links` for gateway identity and linked environments. Use the gateway controller's `devbox list` for VM power state.
2. Use an authorized gateway shell for provisioning. For example, in a gateway admin shell run `cd /tmp && sudo -Hu devbox-controller env PATH=/opt/devbox-controller/bin:/usr/local/bin:/usr/bin:/bin devbox list`. Use the same command prefix for `new <feature>`, `stop <feature>` and `resume <feature>`. If the client exposes only environment links, report that it needs a gateway command execution route.
3. Create an absent target, resume an existing stopped target, or reuse a running target. After an interruption, check inventory before retrying. Keep provisioning credentials on the controller.
4. Creation links the environment to the gateway and registers its VM ID for Mac desktop pairing. The Mac job checks every 90 seconds while T3 Code (Beta) is open. It requests fresh pairing codes when the Mac is online. Desktop pairing can therefore finish after VM creation. The Mac job logs successful connections in `~/Library/Logs/devbox-desktop-pairing.log`. Verify the exact environment or project when reporting desktop readiness.
5. If provisioning finished but link registration failed, run `devbox register-t3 <feature>` on the controller. Keep the existing VM. Run `devbox stop <feature>` to snapshot and stop it. Check the result in `devbox list`.

For a controller with a separate GitHub identity, set `DEVBOX_GH_TOKEN_FILE` to the private file containing the credential intended for feature boxes. Both `new` and `golden` use that file. The controller's own `gh` login handles repository enrollment. A missing or empty configured file stops creation before a VM is allocated.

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

To switch a running box to another Claude subscription, make a token with `claude setup-token` and install it with `devbox auth --claude-token -` on the box (pipe the token into stdin). Never copy `~/.claude/.credentials.json` between hosts: its refresh token rotates, so the copies log each other out. Put the token in the 1Password item above as well, so new boxes get it.

## Boxes talking to each other

Every feature box can SSH to every other one, and each pair is linked both ways in T3, so an agent on one box can delegate to another. `devbox join` (on `new`) and `devbox resume` run `devbox mesh` on the box. It does two things:

- **SSH.** It installs the shared key from `op://Routine/devbox mesh ssh key` as `~/.ssh/devbox_mesh_ed25519`. `authorized_keys` accepts that key only from tailnet addresses. It reaches no more than a box can already reach, since every box shares the same 1Password service account, GitHub token and Tailscale key. From a box, run `ssh -i ~/.ssh/devbox_mesh_ed25519 user@<other>.ratfish-drum.ts.net`.
- **T3 links.** It links this box with every online box tagged `tag:devbox` that accepts the key, in both directions. The idle timer renews links twice a day once they are within 7 days of expiry. `devbox done` runs `devbox mesh --leave` first, so peers drop their links to the deleted box.

### Waking and stopping siblings

Every feature box holds the fleet Boat key from `op://Routine/devbox fleet boat key`. It covers `sandbox.read`, `sandbox.resume`, `sandbox.stop`, `exec` and `ssh` on every feature box (not `t3-gateway`, `china-vpn` or `golden-build`), and never create, delete, keys or billing. So on any box, `devbox list`, `devbox resume <sibling>`, `devbox stop <sibling>` and `devbox open <sibling>` work without the Mac. A box keeps its own Boat key for its idle timer; the fleet key lives in a separate boat config under `~/.config/devbox/fleet`, used only by those commands.

The key is scoped to named boxes, so the Mac mints a fresh one after every `devbox new` and `devbox done` (or by hand with `devbox fleet --mint`), stores it in 1Password and revokes the old one. Boxes re-read it from 1Password before each sibling command; `devbox fleet` on a box installs it now. A resume started from a sibling cannot repair a missing idle key or ledger enrollment; it says so, and `devbox resume <box>` on the Mac fixes both.

T3 links need MagicDNS (`<box>.ratfish-drum.ts.net`); T3 refuses plain http to a bare IP. Keep `accept-dns` on. The old `accept-dns=false` workaround for github.com is no longer needed, and it breaks the links. The mesh key is created once per fleet (`devbox mesh --create-key` and `devbox fleet --mint` use your own 1Password sign-in, since the service account cannot write to Routine). Do that from the Mac.

## Bookkeeping

Boat is the ledger. Do not keep a list of boxes in a file, a note or a repo; it goes stale the moment a box stops itself.

- **What exists:** `devbox list` shows every box with state, hours and cost this month. `boat list --all` is the raw version; plain `boat list` hides stopped boxes.
- **What it costs:** a `large` box is about 0.072 USD an hour while on and nothing while stopped. The plan covers about 278 large-box hours a month. `boat billing` and `boat usage` show the balance.
- **Whose box:** the name is the feature, and the branch `cecilia/claude/<feature>` on GitHub holds its work. That is the whole record.
- **Keys:** each box has one Boat key named `devbox-<feature>`, limited to that box. `boat api-key list` should show one per live box and none for deleted ones. A leftover `devbox-<name>` key with no box is safe to revoke.

When asked for a status, report from `devbox list` run just now, not from memory or an earlier message.

At the end of a piece of work, do the tidy-up in this order: push (`devbox handoff` on the box, or just let `done` do it), `devbox done <feature>`, confirm with `devbox list` that the box is gone, then report any incomplete cleanup, including the desktop connection step above.

Boxes named `devbox-2`, `devbox-4`, `golden-build` and `archive-…` predate this scheme or belong to the snapshot build. Leave them alone unless asked; use their box name, not a feature name.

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
