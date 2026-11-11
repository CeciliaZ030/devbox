import { boxInfo, waitHydrated, waitStopped } from "../boat";
import { boxHasKey, grantBoxKey, resolveBox, revokeBoxKey, sshBox, sshOptions, tailnetHost, tailnetUrl, unlinkBox, waitSsh } from "../box";
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { withTempDir } from "../core/files";
import { interactive, readLine } from "../core/host";
import { ask, complain, log, say, warn } from "../core/out";
import { must, pause, run } from "../core/proc";
import { selfArtifact } from "../core/self";

const wantsHelp = (arg: string | undefined): boolean => arg === undefined || arg === "" || arg === "-h" || arg === "--help";

/** Snapshot a box. boat keeps its disk 14 days. */
export async function stop(cfg: Config, args: string[]): Promise<void> {
  if (wantsHelp(args[0])) return say("usage: devbox stop <feature|name|id>");
  const box = await resolveBox(cfg, args[0] as string);
  log(`stopping ${box.name} (${box.id}); the snapshot keeps its disk 14 days`);
  await sshBox(cfg, box.name, "aomi-dev down vm", { stdout: "ignore", stderr: "ignore" });
  await must(["boat", "stop", box.id, "--yes"]);
  await waitStopped(box.id);
  log(`${box.name} stopped`);
}

/** Bring a stopped box back, restart its stack and warm the Portal. */
export async function resume(cfg: Config, args: string[]): Promise<void> {
  if (wantsHelp(args[0])) return say("usage: devbox resume <feature|name|id>");
  const box = await resolveBox(cfg, args[0] as string);
  log(`resuming ${box.name} (${box.id})`);
  await must(["boat", "resume", box.id], { stdout: "ignore" });
  await waitHydrated(box.id);
  log(`waiting for ${tailnetHost(cfg, box.name)} over SSH`);
  await waitSsh(cfg, box.name, 900);
  log(`refreshing the installed devbox controller on ${box.name}`);
  await withTempDir(async (tmp) => {
    const refreshed = await sshBox(cfg, box.name, "sudo install -m0755 /dev/stdin /usr/local/bin/devbox", {
      stdin: { file: await selfArtifact(tmp) },
    });
    if (!refreshed.ok) throw new Exit(refreshed.code);
  });
  if (!(await sshBox(cfg, box.name, "devbox idle --install", { stdout: "ignore" })).ok) {
    warn(`could not install the idle timer on ${box.name}`);
  }
  // A box made before box keys, or whose key was revoked, cannot extend itself.
  if (!(await boxHasKey(cfg, box))) {
    await revokeBoxKey(box.name);
    if (!(await grantBoxKey(cfg, box))) warn(`${box.name} has no boat key, so it stops on boat's timer even while in use`);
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
  const box = await resolveBox(cfg, args[0] as string);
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
  const box = await resolveBox(cfg, arg);
  const info = await boxInfo(box.id);
  if (!info.reply.ok) die(`cannot read the state of ${box.name} from boat; nothing was deleted`);
  const stopped = info.state === "stopped" || info.state === "stopping";

  if (force) {
    warn(`--force: not checking ${box.name} for unpushed work`);
  } else {
    if (stopped) {
      die(`${box.name} is ${info.state}, so its work cannot be checked; run devbox resume ${box.name} first, or pass --force to delete it unchecked`);
    }
    log(`pushing work on ${box.name}`);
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

  // Free the tailnet name and the T3 link so the feature name can be used again.
  if (!stopped) {
    // The SSH session runs over the tailnet, so the logout is detached and
    // delayed: it would otherwise cut its own connection before finishing.
    await sshBox(cfg, box.name, 'nohup sh -c "sleep 2; sudo tailscale logout" >/dev/null 2>&1 &', {
      stdout: "ignore",
      stderr: "ignore",
    });
    await pause(5);
  }
  await unlinkBox(cfg, box.name);
  await revokeBoxKey(box.name);
  if (!(await run(["boat", "delete", box.id, "--yes"], { stdout: "ignore" })).ok) {
    die(`boat delete failed for ${box.name} (${box.id})`);
  }
  log(`${box.name} deleted`);
  say(`    Tailscale still lists '${box.name}' as an offline machine. Remove it in the admin console before making another box with this name.`);
}
