import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { die } from "../core/errors";
import { readText } from "../core/files";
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

/** Routes tailnet names to MagicDNS; devbox-tailnet-dns.service runs it after every tailscaled start. */
export const TAILNET_DNS = "/usr/local/lib/devbox/tailnet-dns";
const TAILNET_DNS_UNIT = "/etc/systemd/system/devbox-tailnet-dns.service";

/**
 * MagicDNS answers tailnet names but has no upstream for public ones, so it
 * refuses github.com at random. Tailscale leaves the resolver alone
 * (accept-dns=false), and only names under the tailnet domain go to
 * 100.100.100.100. tailscaled resets its interface's DNS while it connects,
 * so the route goes on after it is up, and again whenever it restarts.
 */
async function splitTailnetDns(domain: string): Promise<void> {
  const script = `#!/bin/sh
for _ in $(seq 120); do tailscale status >/dev/null 2>&1 && break; sleep 1; done
sleep 2
resolvectl dns tailscale0 100.100.100.100 fd7a:115c:a1e0::53
resolvectl domain tailscale0 ${domain}
resolvectl default-route tailscale0 false
`;
  const unit = `[Unit]
Description=devbox: route tailnet names to MagicDNS
After=tailscaled.service
PartOf=tailscaled.service
[Service]
Type=oneshot
ExecStart=${TAILNET_DNS}
[Install]
WantedBy=tailscaled.service
`;
  mkdirSync("/usr/local/lib/devbox", { recursive: true });
  writeFileSync(TAILNET_DNS, script, { mode: 0o755 });
  if (readText(TAILNET_DNS_UNIT) !== unit) {
    writeFileSync(TAILNET_DNS_UNIT, unit);
    await succeeds(["systemctl", "daemon-reload"]);
    await succeeds(["systemctl", "enable", "--quiet", "devbox-tailnet-dns.service"]);
  }
  await succeeds(["tailscale", "set", "--accept-dns=false"]);
  // Before join's `tailscale up` there is nothing to route; join runs it then.
  if (await succeeds(["tailscale", "status"])) await succeeds([TAILNET_DNS]);
}

/**
 * Runs as root from devbox-boot.service at every start and resume, and
 * restores what boat snapshots drop.
 */
export async function boot(args: string[], tailnetDomain: string): Promise<void> {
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
  if (hasTun()) await splitTailnetDns(tailnetDomain);
}
