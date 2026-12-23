import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { boat, boatError } from "../boat";
import { IDLE_TIMER, IDLE_UNIT, T3_PORT, type Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { readText } from "../core/files";
import { osName, prependPath, userId, userName } from "../core/host";
import { log, say, skip } from "../core/out";
import { have, must, probe, succeeds } from "../core/proc";
import { relinkIfDue } from "./mesh";

// boat stops a box when its lifetime runs out, and the lifetime counts from
// the last start, not from the last activity. A timer runs `devbox idle`
// every five minutes: while the box is in use it sets the remaining lifetime
// back to the idle window, and when nothing is happening it does nothing, so
// the box stops that long after it was last used and never in the middle of
// work.

/** Write a root-owned file through sudo when its content differs. True when it changed. */
export async function installSystemFile(path: string, content: string): Promise<boolean> {
  if ((readText(path) ?? "").replace(/\n+$/, "") === content) return false;
  await must(["sudo", "tee", path], { stdin: `${content}\n`, stdout: "ignore" });
  return true;
}

export async function installIdleTimer(): Promise<void> {
  // Share the five-minute trigger. Archive failures must never block idle checks.
  const archiveChanged = await installSystemFile("/etc/systemd/system/devbox-archive.service", `[Unit]
Description=devbox: archive sanitized T3 history
ConditionPathExists=${homedir()}/.config/devbox/archive-enabled

[Service]
Type=oneshot
User=${await userName()}
ExecStart=/usr/local/bin/devbox archive sync --if-enabled
TimeoutStartSec=15min`);
  const service = `[Unit]
Wants=devbox-archive.service
Description=devbox: keep this box on while it is in use

[Service]
Type=oneshot
User=${await userName()}
ExecStart=/usr/local/bin/devbox idle`;
  const timer = `[Unit]
Description=devbox: check for activity every five minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target`;
  const serviceChanged = await installSystemFile(IDLE_UNIT, service);
  const timerChanged = await installSystemFile(IDLE_TIMER, timer);
  if (serviceChanged || timerChanged || archiveChanged) await must(["sudo", "systemctl", "daemon-reload"]);
  else skip("idle timer up to date");
  await must(["sudo", "systemctl", "enable", "--quiet", "--now", "devbox-idle.timer"]);
}

/** True when a .log file under `dir` changed within the last `minutes`. */
function recentLog(dir: string, minutes: number): boolean {
  const cutoff = Date.now() - minutes * 60_000;
  const walk = (path: string): boolean => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.some((entry) => {
      const child = join(path, entry.name);
      if (entry.isDirectory()) return walk(child);
      try {
        return entry.name.endsWith(".log") && statSync(child).mtimeMs > cutoff;
      } catch {
        return false;
      }
    });
  };
  return walk(dir);
}

const SIGNALS: Record<string, (cfg: Config) => Promise<boolean>> = {
  /** A T3 client holds a connection to this box's T3 server. */
  t3: async () => (await probe(["ss", "-Htn", "state", "established", `( sport = :${T3_PORT} )`])).stdout !== "",
  /** A T3 agent turn wrote an event in the last ten minutes. */
  agent: async (cfg) => recentLog(`${cfg.t3Home}/userdata/logs/provider`, 10),
  /** An SSH session for this user is open. */
  ssh: async () => succeeds(["pgrep", "-u", await userId(), "-x", "sshd"]),
};

/** The kinds of activity seen right now, in the order they are configured. */
export async function activity(cfg: Config): Promise<string[]> {
  const seen: string[] = [];
  for (const signal of cfg.idleSignals) {
    const present = SIGNALS[signal] ?? die(`unknown idle signal '${signal}' (DEVBOX_IDLE_SIGNALS takes: t3 agent ssh)`);
    if (await present(cfg)) seen.push(signal);
  }
  return seen;
}

export async function idle(cfg: Config, args: string[]): Promise<void> {
  let dry = false;
  const option = args[0] ?? "";
  if (option === "--install") return installIdleTimer();
  if (option === "-n" || option === "--dry-run") dry = true;
  else if (option !== "") {
    say("usage: devbox idle [--install | --dry-run]");
    say(`settings: DEVBOX_IDLE_SECONDS (${cfg.idleSeconds}), DEVBOX_IDLE_SIGNALS (${cfg.idleSignals.join(" ")}), DEVBOX_BOX_ID`);
    if (option === "-h" || option === "--help") return;
    throw new Exit(1);
  }
  if ((await osName()) !== "Linux") die("idle runs on the Linux VM only");
  prependPath(`${cfg.home}/.ascii/bin`, `${cfg.home}/.local/bin`);
  // T3 links between boxes expire after about 30 days; renew them before then.
  if (!dry) await relinkIfDue(cfg);
  const seen = (await activity(cfg)).join(" ");
  if (seen === "") {
    log("idle: no activity; boat stops this box when its time runs out");
    return;
  }
  if (dry) {
    log(`in use (${seen}); dry run, stop time unchanged`);
    return;
  }
  if (!have("boat")) die("boat is not installed");
  const id = cfg.get("DEVBOX_BOX_ID") ?? cfg.get("BOAT_ID") ?? die(`no box id; set DEVBOX_BOX_ID in ${cfg.configFile}`);
  const reply = await boat(["extend", id, "--ttl", cfg.idleSeconds]);
  if (!reply.ok) die(`in use (${seen}) but boat extend failed: ${boatError(reply)}`);
  log(`in use (${seen}); this box now stops ${cfg.idleSeconds}s after its last activity`);
}
