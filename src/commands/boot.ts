import { readdirSync, readFileSync, statSync } from "node:fs";
import { die } from "../core/errors";
import { capture, must, probe, shq, succeeds } from "../core/proc";

const hostKeys = (dir: string, suffix: string): string[] => {
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith("ssh_host_") && name.endsWith(suffix))
      .map((name) => `${dir}/${name}`);
  } catch {
    return [];
  }
};

const isCharDevice = (path: string): boolean => {
  try {
    return statSync(path).isCharacterDevice();
  } catch {
    return false;
  }
};

/** Whether this host has kernel networking for Tailscale. */
export const hasTun = (): boolean => isCharDevice("/dev/net/tun");

/**
 * Runs as root from devbox-boot.service at every start and resume, and
 * restores what boat snapshots drop.
 */
export async function boot(args: string[]): Promise<void> {
  const user = args[0] || die("usage: devbox boot <user>");
  const home = (await capture(["getent", "passwd", user])).stdout.split(":")[5] ?? "";
  if (home === "") die(`no home directory for ${user}`);
  // ~/.cache is dropped, so aomi-dev's host directory lives in ~/.local/state
  // and is linked back.
  await must([
    "runuser", "-u", user, "--", "sh", "-c",
    `mkdir -p ${shq(`${home}/.cache`)} ${shq(`${home}/.local/state/aomi-dev`)} && ` +
      `{ [ -e ${shq(`${home}/.cache/aomi-dev`)} ] || ln -s ${shq(`${home}/.local/state/aomi-dev`)} ${shq(`${home}/.cache/aomi-dev`)}; }`,
  ]);

  // boat resets the OS hostname on every resume. A box made by `devbox new`
  // recorded its name at join; put it back so T3 keeps showing that name.
  let ownEnv = "";
  try {
    ownEnv = readFileSync(`${home}/.config/devbox/env`, "utf8");
  } catch {}
  const named = /^DEVBOX_TS_HOSTNAME=([a-z0-9-]+)$/m.exec(ownEnv)?.[1];
  if (named !== undefined) await succeeds(["hostnamectl", "set-hostname", named]);

  // boat regenerates SSH host keys on every resume, which trips known_hosts
  // on every client. Keep the first set in the persistent home and restore it.
  const keys = `${home}/.local/state/devbox/ssh-host-keys`;
  const install = (mode: string, files: string[], to: string) =>
    must(["install", "-o", "root", "-g", "root", "-m", mode, ...files, to]);
  if (hostKeys(keys, "_key").length > 0) {
    if (!(await succeeds(["cmp", "-s", `${keys}/ssh_host_ed25519_key`, "/etc/ssh/ssh_host_ed25519_key"]))) {
      await install("600", hostKeys(keys, "_key"), "/etc/ssh/");
      await install("644", hostKeys(keys, "_key.pub"), "/etc/ssh/");
      if (!(await succeeds(["systemctl", "reload-or-restart", "ssh"]))) await succeeds(["systemctl", "reload-or-restart", "sshd"]);
    }
  } else {
    await must(["install", "-d", "-o", "root", "-g", "root", "-m", "700", keys]);
    await install("600", hostKeys("/etc/ssh", "_key"), `${keys}/`);
    await install("644", hostKeys("/etc/ssh", "_key.pub"), `${keys}/`);
  }

  // Kernel networking only: let tailnet peers reach VM ports. boat's own
  // rules (wg0, TCP 8911, SSH) stay untouched. ufw matches the interface by
  // name, so the rule works before tailscaled creates tailscale0.
  if (hasTun() && (await probe(["ufw", "status"])).stdout.includes("Status: active")) {
    await must(["ufw", "allow", "in", "on", "tailscale0"], { stdout: "ignore" });
  }
}
