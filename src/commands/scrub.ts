import { readdirSync, rmSync } from "node:fs";
import type { Config } from "../core/config";
import { prependPath } from "../core/host";
import { log } from "../core/out";
import { must, run, succeeds } from "../core/proc";

const gone = (...paths: string[]): void => {
  for (const path of paths) rmSync(path, { recursive: true, force: true });
};

/** Removes every credential before a golden snapshot. Run on the build box. */
export async function scrub(cfg: Config): Promise<void> {
  const home = cfg.home;
  prependPath(`${home}/.local/bin`);
  log("scrub: credentials off this box");
  for (const dir of [`${home}/.config/gh-devbox`, `${home}/.config/gh`]) {
    await succeeds(["gh", "auth", "logout", "--hostname", "github.com"], {
      env: { GITHUB_TOKEN: undefined, GH_TOKEN: undefined, GH_CONFIG_DIR: dir },
    });
  }
  gone(`${home}/.config/gh-devbox`, `${home}/.config/gh`, `${home}/.git-credentials`, `${home}/.devbox-golden`, `${home}/.devbox-new`);
  gone(cfg.opTokenFile, `${home}/.local/share/cecilia-wallet-ledger`);
  gone(`${cfg.codexHome}/auth.json`, `${home}/.codex/auth.json`);
  gone(`${home}/.claude/.credentials.json`, `${home}/.claude.json`, `${home}/.config/devbox/agents.env`);
  if (await succeeds(["tailscale", "status"])) await run(["sudo", "tailscale", "logout"]);
  await run(["sudo", "systemctl", "stop", "tailscaled"], { stderr: "ignore" });
  await must(["sudo", "rm", "-f", "/var/lib/tailscale/tailscaled.state"]);
  // The boot unit persists private host keys for resume, but golden children
  // must each receive a new identity instead of restoring the builder's keys.
  await must(["sudo", "rm", "-rf", `${home}/.local/state/devbox/ssh-host-keys`]);
  gone(`${home}/.config/devbox/ssh-identity-ready`);
  await run(["systemctl", "--user", "stop", "t3code.service"], { stderr: "ignore" });
  const userdata = `${home}/.t3/userdata`;
  gone(`${userdata}/secrets`);
  try {
    for (const entry of readdirSync(userdata)) {
      if (entry.startsWith("server-owner.sqlite")) gone(`${userdata}/${entry}`);
    }
  } catch {
    // no T3 data on this box
  }
  gone(`${home}/.bash_history`, `${home}/.python_history`, `${home}/.lesshst`);
  log("scrub done");
}
