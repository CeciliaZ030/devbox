import { enroll, revokeLedger } from "./personal";
import { existsSync, rmSync } from "node:fs";
import { boxInfo, listBoxes, waitHydrated, waitStopped } from "../boat";
import { boxHasKey, grantBoxKey, resolveBox, revokeBoxKey, sshBox, sshOptions, tailnetHost, tailnetUrl, unlinkBox, waitSsh } from "../box";
import { removeTailnetDevice, tailnet } from "../tailscale";
import { T3_PORT, type Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { withTempDir } from "../core/files";
import { interactive, readLine } from "../core/host";
import { ask, complain, log, say, warn } from "../core/out";
import { must, pause, run, succeeds } from "../core/proc";
import { selfArtifact } from "../core/self";
import { STACK_OFF } from "./stack";
import { isFeatureBox, mintFleetKey } from "./fleet";
import { trustMeshOn } from "./mesh";

const wantsHelp = (arg: string | undefined): boolean => arg === undefined || arg === "" || arg === "-h" || arg === "--help";

/** Snapshot a box. boat keeps its disk 14 days. */
export async function stop(cfg: Config, args: string[]): Promise<void> {
  if (wantsHelp(args[0])) return say("usage: devbox stop <feature|name|id>");
  const box = await resolveBox(args[0] as string);
  if (isFeatureBox(cfg)) await trustMeshOn(cfg, box.id);
  log(`stopping ${box.name} (${box.id}); the snapshot keeps its disk 14 days`);
  if (!(await sshBox(cfg, box.name, "devbox check-active")).ok) die("cannot stop while T3 work is active or its state cannot be checked");
  if (!(await sshBox(cfg, box.name, `[ -f "${STACK_OFF}" ] || aomi-dev down vm`)).ok) die(`stack shutdown failed on ${box.name}; box was not stopped`);
  await must(["boat", "stop", box.id, "--yes"], { stdout: "ignore" });
  await waitStopped(box.id);
  log(`${box.name} stopped`);
}

/** Bring a stopped box back, restart its stack and warm the Portal. */
export async function resume(cfg: Config, args: string[]): Promise<void> {
  if (wantsHelp(args[0])) return say("usage: devbox resume <feature|name|id>");
  const box = await resolveBox(args[0] as string);
  log(`resuming ${box.name} (${box.id})`);
  await must(["boat", "resume", box.id], { stdout: "ignore" });
  await waitHydrated(box.id);
  if (isFeatureBox(cfg)) await trustMeshOn(cfg, box.id);
  log(`waiting for ${tailnetHost(cfg, box.name)} over SSH`);
  await waitSsh(cfg, box.name, 900);
  log(`refreshing the installed devbox controller on ${box.name}`);
  await withTempDir(async (tmp) => {
    const refreshed = await sshBox(cfg, box.name, "sudo install -m0755 /dev/stdin /usr/local/bin/devbox", {
      stdin: { file: await selfArtifact(tmp) },
    });
    if (!refreshed.ok) throw new Exit(refreshed.code);
  });
  if (!(await sshBox(cfg, box.name, "devbox idle --install", { stdout: "ignore" })).ok) die(`could not install the idle timer on ${box.name}; not ready`);
  // A box made before box keys, or whose key was revoked, cannot extend itself.
  // Only the Mac can mint a replacement; a sibling resuming it says so instead.
  const fromSibling = isFeatureBox(cfg);
  if (!(await boxHasKey(cfg, box))) {
    if (fromSibling) warn(`${box.name} has no working idle key; run devbox resume ${box.name} on the Mac to repair it`);
    else {
      await revokeBoxKey(box.name);
      if (!(await grantBoxKey(cfg, box))) die(`${box.name} has no working idle key; not ready`);
    }
  }
  if (!(await sshBox(cfg, box.name, "devbox auth")).ok) die(`agent authentication failed on ${box.name}; run devbox auth there`);
  if (!(await sshBox(cfg, box.name, "systemctl --user start t3code.service")).ok) die(`could not start T3 on ${box.name}`);
  if (fromSibling) {
    // Ledger enrollment needs the Mac's GitHub admin token; the box keeps what it had.
    try { await enroll(box.name, box.id); } catch { warn(`ledger enrollment skipped on ${box.name}; devbox enroll ${box.name} on the Mac repairs it`); }
  } else {
    await enroll(box.name, box.id);
  }
  // Re-link with the other boxes; links that expired while it was stopped are renewed.
  if (!(await sshBox(cfg, box.name, "devbox mesh")).ok) warn(`mesh with other boxes incomplete on ${box.name}; run devbox mesh there`);
  if (process.platform === "darwin") {
    log(`waiting for T3 desktop to reconnect to ${box.name}`);
    const host = tailnetHost(cfg, box.name);
    const socket = ["lsof", "-nP", "-a", "-c", "T3 Code", `-iTCP@${host}:${T3_PORT}`, "-sTCP:ESTABLISHED", "-Fc"];
    // Check the owning process on the Mac. SSH, curl and the T3 CLI can
    // all succeed while the desktop is still trying to reconnect.
    let attempt = 0;
    while (!(await succeeds(socket))) {
      if (++attempt >= 30) die(`T3 desktop did not reconnect to ${box.name}. Open T3 Code and check that the Mac proxy bypasses ${host}`);
      await pause(2);
    }
  }
  // A box whose stack was never started comes back without one.
  if (!(await sshBox(cfg, box.name, `[ ! -f "${STACK_OFF}" ]`, { stdout: "ignore", stderr: "ignore" })).ok) {
    log(`${box.name} ready in T3; its stack is not started: devbox stack ${box.name}`);
    return;
  }
  log("restarting the stack and warming the Portal");
  const restart =
    'set -e; [ ! -f "$HOME/.config/devbox/env" ] || . "$HOME/.config/devbox/env"; ' +
    'set -a; . "${DEVBOX_OP_TOKEN_FILE:-$HOME/.config/devbox/op.env}"; set +a; ' +
    "devbox prime vm && aomi-dev up vm --no-build --no-verify && " +
    "url=$(aomi-dev status vm --json 2>/dev/null | jq -r '.origins.portal // empty' 2>/dev/null || true) && " +
    `devbox warm "\${url:-${tailnetUrl(cfg, box.name)}}" && aomi-dev verify vm`;
  const restarted = await sshBox(cfg, box.name, restart);
  if (!restarted.ok) throw new Exit(restarted.code);
  log(`${box.name} ready: devbox open ${box.name}`);
}

/**
 * A box that keeps its Portal on loopback is reached through an SSH forward
 * of that one port, so the browser on this machine sees the same
 * http://localhost address whichever box is open. One box at a time.
 */
export async function open(cfg: Config, args: string[]): Promise<void> {
  if (wantsHelp(args[0])) return say("usage: devbox open <feature|name|id>");
  const box = await resolveBox(args[0] as string);
  if (isFeatureBox(cfg)) await trustMeshOn(cfg, box.id);
  // The Portal address in the box's saved plan.
  const plan = await sshBox(
    cfg, box.name,
    'cd "${DEVBOX_PRODUCT_MONO_DIR:-$HOME/code/product-mono}" && aomi-dev status vm --json 2>/dev/null | jq -r ".origins.portal // empty"',
    { stdout: "pipe" },
  );
  if (!plan.ok) die(`cannot reach ${box.name} over SSH; if it is stopped, run: devbox resume ${box.name}`);
  const url = plan.stdout;
  if (url === "") die(`${box.name} has no saved Portal plan`);
  const local = /^http:\/\/localhost:([^/]*)/.exec(url);
  if (!local) {
    log(`${box.name} publishes its Portal on the tailnet; nothing to forward`);
    say(`    Portal:  ${url}`);
    return;
  }
  const port = local[1] as string;
  log(`${box.name} Portal: ${url} (Ctrl-C closes it)`);
  const forward = await run([
    "ssh", "-N", "-o", "ExitOnForwardFailure=yes", ...sshOptions(cfg),
    "-L", `127.0.0.1:${port}:127.0.0.1:${port}`, `user@${tailnetHost(cfg, box.name)}`,
  ]);
  if (!forward.ok) die(`the forward to ${box.name} ended; if port ${port} is in use here, close the other box or local stack first`);
}

/**
 * The work lives in git, so a finished box is deleted, not kept. done pushes
 * what is on the box, refuses when something could not be pushed, and only
 * then deletes the box and its disk for good.
 */
export async function done(cfg: Config, args: string[]): Promise<void> {
  const usage = "usage: devbox done <feature|name|id> [--yes] [--force]";
  let arg = "";
  let yes = false;
  let force = false;
  for (const word of args) {
    if (word === "-y" || word === "--yes") yes = true;
    else if (word === "--force") force = true;
    else if (word === "-h" || word === "--help") {
      say(usage);
      say("Pushes the box's work with devbox handoff, then deletes the box and its disk.");
      say("--yes skips the question. --force deletes without checking for unpushed work.");
      return;
    } else if (word.startsWith("-")) die(`unknown done option: ${word}`);
    else arg = word;
  }
  if (arg === "") die(usage);
  const boxes = await listBoxes();
  if (!boxes) die("cannot list Boat boxes; nothing was deleted");
  const found = boxes.find((b) => b.id === arg || b.name === arg);
  const name = found?.name ?? arg;
  if (name === "devbox") die("'devbox' is the original VM; these commands leave it alone");
  if (!/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(name) || name.startsWith("bx_")) die("use the feature name to retry cleanup after the box is gone");
  if (!found) {
    if (!yes) die(`box is already absent; rerun down ${name} --yes to remove its external resources`);
    try { await cleanup(cfg, name); } finally { await refreshFleetAfter(cfg, `cleaning up ${name}`); }
    return;
  }
  const box = found;
  const info = await boxInfo(box.id);
  if (!info.reply.ok) die(`cannot read the state of ${box.name} from boat; nothing was deleted`);
  const stopped = info.state === "stopped" || info.state === "stopping";
  if (!stopped && !(await sshBox(cfg, box.name, "devbox check-active")).ok) die("active T3 work or unreadable state; nothing was deleted");

  // Check controller-side cleanup access before touching the box or its peers.
  await (await tailnet(cfg)).devices();

  if (force) {
    warn(`--force: not checking ${box.name} for unpushed work`);
  } else {
    if (stopped) {
      die(`${box.name} is ${info.state}, so its work cannot be checked; run devbox resume ${box.name} first, or pass --force to delete it unchecked`);
    }
    log(`pushing work on ${box.name}`);
    const ledger = await sshBox(cfg, box.name, 'd="$HOME/.local/share/cecilia-wallet-ledger/ledger"; [ ! -d "$d" ] || python3 "$d/ledger.py" sync');
    if (!ledger.ok) die("ledger has unsynced work or is unreachable; nothing was deleted");
    const pushed = await sshBox(cfg, box.name, "devbox handoff", { stdout: "pipe", stderr: "pipe" });
    const report = [pushed.stdout, pushed.stderr].filter(Boolean).join("\n");
    if (!pushed.ok) die(`devbox handoff failed on ${box.name}; nothing was deleted:\n${report}`);
    const unpushed = report.split("\n").filter((line) => /^ *REPORT /.test(line));
    if (unpushed.length > 0) {
      complain(unpushed.join("\n"));
      die(`${box.name} still holds work that is not pushed; nothing was deleted`);
    }
  }

  if (!yes) {
    if (!interactive()) die(`deleting ${box.name} is permanent; rerun with --yes`);
    ask(`Delete ${box.name} (${box.id}) and its disk for good? Type the box name to confirm: `);
    if ((await readLine()) !== box.name) die("not deleted");
  }

  // Peers drop their T3 links to this box while it can still reach them.
  if (!stopped && !(await sshBox(cfg, box.name, "devbox mesh --leave")).ok) warn(`peers may keep a stale T3 link to ${box.name}`);

  if (!(await run(["boat", "delete", box.id, "--yes"], { stdout: "ignore" })).ok) {
    die(`boat delete failed for ${box.name} (${box.id})`);
  }
  const remaining = await listBoxes();
  if (!remaining || remaining.some((b) => b.id === box.id)) die(`Boat deletion is not confirmed; retry devbox down ${box.name} --yes`);
  log(`${box.name} VM deleted; cleaning external resources`);
  try { await cleanup(cfg, box.name); } finally { await refreshFleetAfter(cfg, `deleting ${box.name}`); }
}

async function cleanup(cfg: Config, name: string): Promise<void> {
  const failed: string[] = [];
  const queue = cfg.get("DEVBOX_DESKTOP_QUEUE");
  if (queue && /^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) rmSync(`${queue}/${name}`, { force: true });
  // Independent steps: one failure must not prevent the other cleanup attempts.
  for (const [label, work] of [
    ["T3 environment", () => unlinkBox(cfg, name)],
    ["Ledger key", () => revokeLedger(name)],
    ["Boat key", () => revokeBoxKey(name)],
    ["SSH host key", async () => {
      const knownHosts = `${cfg.home}/.ssh/known_hosts`;
      if (!existsSync(knownHosts)) return;
      // Cosmetic: a stale entry only costs a host-key prompt, so a bad known_hosts must not fail cleanup.
      const removed = await run(["ssh-keygen", "-R", tailnetHost(cfg, name), "-f", knownHosts], { stdout: "ignore", stderr: "pipe" });
      if (!removed.ok) warn(`left ${tailnetHost(cfg, name)} in ${knownHosts}: ${removed.stderr.split("\n")[0] || `exit ${removed.code}`}`);
    }],
    ["Tailscale device", () => removeTailnetDevice(cfg, name)],
  ] as const) {
    try { await work(); } catch (error) { failed.push(`${label}: ${error instanceof Error ? error.message : error}`); }
  }
  if (failed.length) die(`cleanup incomplete for ${name}:\n${failed.join("\n")}\nRetry: devbox down ${name} --yes`);
  log(`${name}: VM, Boat key, Tailscale device and T3 environment removed`);
  say(`    T3 desktop: remove '${name}' under Settings > Connections. This T3 version has no desktop-unpair CLI.`);
}

/** Re-mint the fleet key so it matches the boxes that exist now. Never fails the command that called it. */
export async function refreshFleetAfter(cfg: Config, what: string): Promise<void> {
  try { await mintFleetKey(cfg); } catch (error) {
    warn(`fleet key not refreshed after ${what}: ${error instanceof Error ? error.message : String(error)}; run devbox fleet --mint`);
  }
}
