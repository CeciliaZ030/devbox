import { doctor } from "./commands/doctor";
import { handoff } from "./commands/handoff";
import archive from "./assets/archive.py" with { type: "text" };
import { selfPath } from "./core/self";
import { must } from "./core/proc";
import { op } from "./commands/op";
import { prime } from "./commands/prime";
import { sync } from "./commands/skills";
import { stack } from "./commands/stack";
import { warm } from "./commands/warm";
import { auth } from "./commands/auth";
import { checkActive } from "./commands/active";
import { notify } from "./commands/notify";
import { loadConfig, type Config } from "./core/config";
import { die, Exit, Fail } from "./core/errors";
import { removeTemps } from "./core/files";
import { fail, say } from "./core/out";
import { killLive } from "./core/proc";

import { cloud, cloudUsage } from "./daytona/cloud";

const USAGE = `devbox: Daytona development workspaces

${cloudUsage}

Inside a workspace:
  devbox doctor | check-active | handoff [-n]
  devbox archive <action> | op <args> | auth
  devbox sync [--status|--dry-run|--check]
  devbox stack | prime [workspace] | warm [url]
  devbox notify [--subject <text>] [--body <text> | stdin] [--to <addr>] [--dry-run]`;

type Command = (cfg: Config, args: string[]) => Promise<void> | void;

/** Every command, the documented ones first, then the ones devbox runs on a box by itself. */
const COMMANDS: Record<string, Command> = {
  archive: async (cfg, args) => {
    await must(["python3", "-I", "-c", archive, selfPath(), cfg.t3Home, cfg.codeDir, ...args],
      { env: { GH_CONFIG_DIR: cfg.ghConfigDir, PATH: `${cfg.home}/.local/bin:${process.env.PATH}` } });
  },
  doctor, handoff, op, sync, warm, prime, stack, auth, notify,
  "check-active": checkActive,
  list: cloud("list"), new: cloud("new"), stop: cloud("stop"),
  resume: cloud("resume"), done: cloud("done"), down: cloud("done"),
};

/** Run one devbox command and return the status to exit with. */
export async function main(argv: string[]): Promise<number> {
  const [name = "", ...args] = argv;
  // A signal ends devbox at once, but never with a credential temp dir left behind.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      killLive(signal);
      removeTemps();
      process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129);
    });
  }
  try {
    if (["", "-h", "--help", "help"].includes(name)) {
      say(USAGE);
      return 0;
    }
    const cfg = loadConfig();
    const command = (Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined) ?? die(`unknown command: ${name} (try devbox --help)`);
    await command(cfg, args);
    return 0;
  } catch (error) {
    if (error instanceof Exit) return error.code;
    if (error instanceof Fail) {
      fail(error.message);
      return error.code;
    }
    throw error;
  } finally {
    removeTemps();
  }
}
