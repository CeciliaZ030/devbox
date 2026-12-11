---
name: devbox
description: Create, use, stop, resume and delete Cecilia's on-demand boat.dev development boxes with the `devbox` command, and account for what they cost. Use whenever work needs a full Aomi stack or a Linux build host, when asked to spin up, open, stop, resume, close, clean up or list a devbox or sandbox, when a box is unreachable or "reconnecting" in T3, when asked what boxes exist or what they cost, or before running any raw `boat` command against a box.
---

# devbox

A devbox is a boat.dev VM with both Aomi repos checked out, ready in T3, and the full Aomi stack one command away. There is no pool and no fixed number. Make one box per piece of work, named after the work, and delete it when the work is pushed.

`devbox` is the only tool for this. Do not reach for raw `boat new`, `boat delete` or `boat extend` on a box: they skip the steps below that keep keys, T3 links and git work straight. Read-only `boat` commands (`boat list --all`, `boat billing`) are fine.

## The controller

The always-on `t3-gateway` VM is the controller. It holds the credentials that make and delete boxes, and it is the only host that runs `new`, `done`, `down` and `golden`. Run those commands anywhere: on the Mac or a feature box, `devbox` forwards them over SSH to the controller's `devbox gate` and prints its output. Nothing about a box depends on the Mac.

- **Where commands run.** `new`, `done`, `down`, `golden`: always on the controller. `list`, `stop`, `resume`, `enroll`: on a feature box with its fleet key, otherwise on the controller. `open`: on the Mac. `stack`, `handoff`, `auth`: on the box itself.
- **The gate** allows only those verbs on a feature name. It refuses `devbox`, `t3-gateway`, `china-vpn` and `golden-build`. A box may `done` another box; the handoff check still runs, and `--force` never passes the gate.
- **Reconcile.** Every five minutes the controller re-grants missing or expiring box keys, gives each box the fleet key, renews its T3 link to each box and drops links to boxes deleted elsewhere. A box made or repaired anywhere is whole within five minutes; `devbox reconcile` on the controller does it at once.
- **Desktop.** Run `devbox desktop --install` once on each Mac. While T3 Code (Beta) is open, it asks the controller every minute for pairing codes for boxes that Mac is not paired with, and opens them in T3 Code. A new box appears on the desktop within a minute, wherever it was made. Its log is `~/Library/Logs/devbox-desktop.log`.
- **Skills and env** come from GitHub and 1Password, never from the Mac. If a box lacks a skill or a key, fix its source (the skill's repo, or a `Routine` vault item), not the box.

For a controller with a separate GitHub identity, set `DEVBOX_GH_TOKEN_FILE` to the private file holding the credential meant for feature boxes. Both `new` and `golden` use it, and a missing or empty file stops creation before a VM is allocated.

## Lifecycle

```
devbox new <feature>      # box, code, branches, T3 link and project; no stack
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

## Idle stop

A box stops by itself two hours after its last use. A timer on the box checks every five minutes for a connected T3 client, a recent agent turn or an open SSH session, and pushes the stop time out while any is present. So:

- Do not extend a box's lifetime by hand, and do not stop a box just to save money mid-task.
- A T3 app left open on an awake Mac counts as use and keeps its boxes on. If a box must stop while T3 stays open, run `devbox stop <feature>`.
- A stopped box is not a failure. `devbox resume <feature>` brings it back with its disk intact. Stopped disks are kept 14 days, then gone.

## Closing a box

`devbox done <feature>` is the only way to delete one. It runs `devbox handoff` on the box and refuses if anything is unpushed, then deletes the VM and removes its Tailscale registration, the controller's T3 link and the Boat key. Add `--yes` to skip typing the name. Use `--force` only for a box that is stopped and whose work you have confirmed is already on GitHub.

If `done` refuses, read its `REPORT` lines. Each names a checkout it would not push. Fix that checkout (commit on a `cecilia/*` branch, or discard what is disposable), then run `done` again. Never delete the box another way to get past a refusal.

`down` is an alias for `done`. If a step fails, rerun `devbox down <feature> --yes` by name, even when the VM is already gone. The controller needs `op://Employee/Tailscale API/credential` (or `DEVBOX_TS_API_TOKEN_REF` / `DEVBOX_TS_API_TOKEN_FILE`); this management token never goes into boxes.

T3 desktop has no unpair command. Remove the box's desktop connection under Settings → Connections and report this remaining step explicitly.

New boxes use Claude and ChatGPT subscriptions, with no API-key fallback. The controller supplies its Codex `auth.json` and the Claude setup-token stored at `op://Employee/Claude Code subscription/credential`. `devbox auth` checks credentials and reloads T3, refusing while work is active. Stop and delete also refuse active T3 runs. Local DB data survives stop/resume, but deletion discards DB data and non-Git files.

To switch a running box to another Claude subscription, make a token with `claude setup-token` and install it with `devbox auth --claude-token -` on the box (pipe the token into stdin). Never copy `~/.claude/.credentials.json` between hosts: its refresh token rotates, so the copies log each other out. Put the token in the 1Password item above as well, so new boxes get it.

Gemini in T3 (the Antigravity provider) uses one Google login, kept at `op://Routine/Antigravity/credential`. Joining a box installs it once into T3's Antigravity profile, and T3 refreshes it there afterwards. To change the account, sign in from T3 settings on any box, then replace the 1Password field with that box's `~/.t3/userdata/providers/antigravity/<sha256 of "antigravity">/antigravity-acp/antigravity-oauth-token`.

## Boxes talking to each other

Every feature box can SSH to every other one, and each pair is linked both ways in T3, so an agent on one box can delegate to another. `devbox join` (on `new`) and `devbox resume` run `devbox mesh` on the box. It does two things:

- **SSH.** It installs the shared key from `op://Routine/devbox mesh ssh key` as `~/.ssh/devbox_mesh_ed25519`. `authorized_keys` accepts that key only from tailnet addresses. It reaches no more than a box can already reach, since every box shares the same 1Password service account, GitHub token and Tailscale key. From a box, run `ssh -i ~/.ssh/devbox_mesh_ed25519 user@<other>.ratfish-drum.ts.net`.
- **T3 links.** It links this box with every online box tagged `tag:devbox` that accepts the key, in both directions. The idle timer renews links twice a day once they are within 7 days of expiry. `devbox done` runs `devbox mesh --leave` first, so peers drop their links to the deleted box.

### Waking and stopping siblings

Every feature box holds the fleet Boat key as `DEVBOX_FLEET_KEY` in `~/.config/devbox/env`; the controller delivers it. It covers `sandbox.read`, `sandbox.resume`, `sandbox.stop`, `exec` and `ssh` on the Boat environment `devbox` (every feature box), and never create, delete, keys or billing. So on any box, `devbox list`, `devbox resume <sibling>`, `devbox stop <sibling>` and `devbox open <sibling>` run directly. A box keeps its own Boat key for its idle timer; the fleet key is used only by those commands, through a separate boat config under `~/.config/devbox/fleet`.

The fleet key does not expire. `devbox fleet --mint` on the controller replaces it and revokes the old one; reconcile then hands the new one to every box.

T3 links need MagicDNS names (`<box>.ratfish-drum.ts.net`); T3 refuses plain http to a bare IP. MagicDNS sometimes refuses public names, so boxes run Tailscale with `accept-dns=false` and send only `ratfish-drum.ts.net` names to it (`devbox boot` sets this up on every start, and tailscaled reapplies it). If a box cannot resolve github.com or a peer, run `sudo /usr/local/lib/devbox/tailnet-dns` on it. The mesh key is created once per fleet with `devbox mesh --create-key`, which needs a 1Password sign-in that can write to Routine.

## Bookkeeping

Boat is the ledger. Do not keep a list of boxes in a file, a note or a repo; it goes stale the moment a box stops itself.

- **What exists:** `devbox list` shows every box with state, hours and cost this month. `boat list --all` is the raw version; plain `boat list` hides stopped boxes.
- **What it costs:** a `large` box is about 0.072 USD an hour while on and nothing while stopped. The plan covers about 278 large-box hours a month. `boat billing` and `boat usage` show the balance.
- **Whose box:** the name is the feature, and the branch `cecilia/claude/<feature>` on GitHub holds its work. That is the whole record.
- **Keys:** each box has one Boat key named `devbox-<feature>`, limited to that box and never expiring. `boat api-key list` should show one per live box and none for deleted ones. A leftover `devbox-<name>` key with no box is safe to revoke.

When asked for a status, report from `devbox list` run just now, not from memory or an earlier message.

At the end of a piece of work, do the tidy-up in this order: push (`devbox handoff` on the box, or just let `done` do it), `devbox done <feature>`, confirm with `devbox list` that the box is gone, then report any incomplete cleanup, including the desktop connection step above.

Boxes named `devbox-2`, `devbox-4`, `golden-build` and `archive-…` predate this scheme or belong to the snapshot build. Leave them alone unless asked; use their box name, not a feature name.

## When something is off

- **T3 says a box is "reconnecting".** The box most likely stopped itself. Check `devbox list`; if it is stopped, `devbox resume <feature>`.
- **devbox-2 is running but T3 Desktop keeps reconnecting on Cecilia’s Mac.** Open [T3 in the browser](http://127.0.0.1:43773/) on that Mac. Its on-demand SSH tunnel forwards local port 43773 through Boat’s SSH endpoint to T3 on port 3773 inside devbox-2. The tunnel bypasses Tailscale. Native T3 Desktop has no verified automatic switch to this route.
  - The box must be running and Boat’s SSH endpoint must be reachable. On 2026-12-11, Clash routed the SSH connection through its selected Singapore proxy, so an outage there could also break the fallback. If troubleshooting later, check the live SSH connection in Clash because the selected route can change.
  - The loopback URL is specific to this Mac. Syncing this skill to another host does not install the tunnel there.
- **`new` or `join` fails with "joined the tailnet as `<name>`-1".** An old machine still holds the name in Tailscale. Remove it in the admin console, or pick another name.
- **`stack` fails.** The box is still usable in T3. Read the error, fix the cause, and run `devbox stack` again; `resume` leaves the stack alone until one run succeeds.
- **`new` fails partway.** The box stays up for inspection. Read `~/.devbox-new/setup.log` on it, then `devbox done <feature>` once you have what you need, and say so.
- **Port 8078 is busy on the Mac.** Another `devbox open` is running. Only one box's Portal can be open at a time; stop the other with Ctrl-C.
- **A box has no Boat key** (`new` fails readiness). Its idle timer cannot extend it, so it stops two hours after each start even while in use. Reconcile grants it again within five minutes.
- **"cannot reach the devbox controller".** `t3-gateway` is stopped or off the tailnet. Check `boat list --all`; resume it with `boat resume t3-gateway` (the one raw `boat` write allowed here).
- **A box never shows up on the desktop.** Check `~/Library/Logs/devbox-desktop.log` on the Mac and that T3 Code (Beta) is open. `devbox desktop --install` reinstalls the agent.

## What not to do

- Do not create a box for a five-minute check that the Mac or the current box can do.
- Do not reuse one box for unrelated work to save the wait for `new`. The name stops matching the work and `done` becomes unsafe.
- Do not leave a finished box stopped "just in case". Its work is in git; delete it.
- Do not put secrets on a box by hand. `new` installs what a box needs from 1Password.
