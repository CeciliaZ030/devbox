import { exportBrowserRoutes } from "./commands/browser-routes";
import { enrollNamed } from "./commands/personal";
import { boot } from "./commands/boot";
import { bootstrap } from "./commands/bootstrap";
import { doctor } from "./commands/doctor";
import { golden } from "./commands/golden";
import { handoff } from "./commands/handoff";
import archive from "./assets/archive.py" with { type: "text" };
import { selfPath } from "./core/self";
import { must } from "./core/proc";
import { idle } from "./commands/idle";
import { join } from "./commands/join";
import { done, open, resume, stop } from "./commands/lifecycle";
import { list } from "./commands/list";
import { create } from "./commands/new";
import { op } from "./commands/op";
import { prime } from "./commands/prime";
import { scrub } from "./commands/scrub";
import { sync } from "./commands/skills";
import { stack } from "./commands/stack";
import { warm } from "./commands/warm";
import { auth } from "./commands/auth";
import { mesh } from "./commands/mesh";
import { CONTROLLER_COMMANDS, FLEET_COMMANDS, fleet, isController, isFeatureBox, useFleet } from "./commands/fleet";
import { desktop, forward, gateCommand, reconcile } from "./commands/controller";
import { checkActive } from "./commands/active";
import { loadConfig, type Config } from "./core/config";
import { die, Exit, Fail } from "./core/errors";
import { removeTemps } from "./core/files";
import { fail, say } from "./core/out";
import { killLive } from "./core/proc";

const USAGE = `devbox: make and run boat.dev development boxes. The t3-gateway VM is the
controller: new, done and golden run there, and every other host sends them to it.

  devbox bootstrap        golden build box: install every tool (devbox golden runs it)
  devbox doctor           on a box: check tools, Tailscale, T3 and 1Password
  devbox archive <action> sync, find, show, page or verify archived T3 history
  devbox handoff [-n]     run on any host; commits WIP and pushes worktrees
  devbox op <args>        run on the VM; the 1Password CLI with the VM token
  devbox enroll <box>    provision ledger access
  devbox sync [box|--all] refresh skills from GitHub (--status, --dry-run, --check)
  devbox warm [url]       run on the VM; loads the Portal until Vite is warm
  devbox prime [workspace] warm the saved Vite frontend alone before startup
  devbox list             every box: state, size, hours and cost
  devbox golden [--warm]  build the credential-free snapshot new boxes start from
  devbox new <feature>    a box named after the feature, ready in T3, no stack yet
  devbox stack [feature]  build, start, warm and verify the full stack on a box
  devbox stop <feature>   snapshot a box; boat keeps its disk 14 days
  devbox resume <feature> bring a stopped box back; restart its stack if it had one
  devbox open <feature>   bring a box's Portal to http://localhost here
  devbox done <feature>   push the box's work, then delete the box
  devbox down <feature>   alias for done; retry remaining external cleanup
  devbox auth [--claude-token <file|->]
                          on the VM: repair agent logins (optionally install a new
                          claude setup-token) and restart T3 when idle
  devbox mesh [--links|--leave|--create-key]
                          on the VM: shared SSH key and two-way T3 links with every
                          other running box
  devbox fleet [--mint]   box: sign in with the fleet key so list|stop|resume|open work
                          on sibling boxes; controller: --mint it once (never expires)
  devbox desktop [--install]
                          Mac: pair T3 Code with every running box (--install: every minute)
  devbox reconcile        controller: repair box keys, T3 links and fleet keys (timer)
  devbox idle [--install] run on the VM; keeps the box on while it is in use

Optional settings live in ~/.config/devbox/env (plain KEY=value lines).
Runs on Bun, on the Mac and on every box.`;

type Command = (cfg: Config, args: string[]) => Promise<void> | void;

/** Every command, the documented ones first, then the ones devbox runs on a box by itself. */
const COMMANDS: Record<string, Command> = {
  archive: async (cfg, args) => {
    await must(["python3", "-I", "-c", archive, selfPath(), cfg.t3Home, cfg.codeDir, ...args],
      { env: { GH_CONFIG_DIR: cfg.ghConfigDir, PATH: `${cfg.home}/.local/bin:${process.env.PATH}` } });
  },
  enroll: enrollNamed,
  bootstrap,
  doctor,
  handoff,
  op,
  sync,
  warm,
  prime,
  list: () => list(),
  golden,
  new: create,
  stack,
  stop,
  resume,
  open,
  done,
  down: done,
  auth,
  mesh,
  fleet,
  desktop,
  reconcile,
  "browser-routes": exportBrowserRoutes,
  "check-active": checkActive,
  idle,
  join: (cfg) => join(cfg),
  scrub: (cfg) => scrub(cfg),
  boot: (cfg, args) => boot(args, cfg.tsDomain),
};

/** Run one devbox command and return the status to exit with. */
export async function main(argv: string[]): Promise<number> {
  let [name = "", ...args] = argv;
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
    // The controller's SSH forced command: run only what the gate allows.
    if (name === "gate") {
      if (!isController(cfg)) die("devbox gate runs on the controller");
      [name = "", ...args] = gateCommand(cfg, process.env.SSH_ORIGINAL_COMMAND ?? "") ?? die(`the controller does not run: devbox ${process.env.SSH_ORIGINAL_COMMAND ?? ""}`);
    }
    const command = (Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined) ?? die(`unknown command: ${name} (try devbox --help)`);
    // Lifecycle runs on the controller. A feature box handles its siblings with
    // the fleet key; every other host (the Mac) sends the whole lifecycle there.
    if (!isController(cfg) && !["-h", "--help"].includes(args[0] ?? "")) {
      if (CONTROLLER_COMMANDS.has(name)) await forward(cfg, [name, ...args]);
      if (FLEET_COMMANDS.has(name) && name !== "open") {
        if (isFeatureBox(cfg)) await useFleet(cfg);
        else await forward(cfg, [name, ...args]);
      }
    }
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
