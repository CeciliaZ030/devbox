import { resolveBox } from "./box";
import { enrollNamed } from "./commands/personal";
import { boot } from "./commands/boot";
import { bootstrap } from "./commands/bootstrap";
import { doctor } from "./commands/doctor";
import { golden } from "./commands/golden";
import { handoff } from "./commands/handoff";
import { idle } from "./commands/idle";
import { join } from "./commands/join";
import { done, open, resume, stop } from "./commands/lifecycle";
import { list } from "./commands/list";
import { create, registerConnections } from "./commands/new";
import { op } from "./commands/op";
import { prime } from "./commands/prime";
import { scrub } from "./commands/scrub";
import { skills } from "./commands/skills";
import { sync, syncExport } from "./commands/sync";
import { stack } from "./commands/stack";
import { warm } from "./commands/warm";
import { auth } from "./commands/auth";
import { mesh } from "./commands/mesh";
import { CONTROLLER_COMMANDS, FLEET_COMMANDS, fleet, isFeatureBox, useFleet } from "./commands/fleet";
import { checkActive } from "./commands/active";
import { loadConfig, type Config } from "./core/config";
import { die, Exit, Fail } from "./core/errors";
import { removeTemps } from "./core/files";
import { fail, say } from "./core/out";
import { killLive } from "./core/proc";

const USAGE = `devbox: set up the boat.dev Rust build host and hand work between hosts.

  devbox bootstrap        golden build box: install every tool (devbox golden runs it)
  devbox doctor           on a box: check tools, Tailscale, T3 and 1Password
  devbox handoff [-n]     run on any host; commits WIP and pushes worktrees
  devbox op <args>        run on the VM; the 1Password CLI with the VM token
  devbox enroll <box>    install personal skills and provision ledger access
  devbox sync <box>      sync local skills and env; --from <box> relays through here
  devbox skills [-n]      on a box: relink agent skills and hook skills-sync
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
  devbox fleet [--mint]   box: install the fleet key so list|stop|resume|open work on
                          sibling boxes; Mac: --mint a key covering every feature box
  devbox idle [--install] run on the VM; keeps the box on while it is in use

Optional settings live in ~/.config/devbox/env (plain KEY=value lines).
Runs on Bun, on the Mac and on every box.`;

type Command = (cfg: Config, args: string[]) => Promise<void> | void;

/** Every command, the documented ones first, then the ones devbox runs on a box by itself. */
const COMMANDS: Record<string, Command> = {
  enroll: enrollNamed,
  bootstrap,
  doctor,
  handoff,
  op,
  skills,
  sync,
  "sync-export": syncExport,
  warm,
  prime,
  list: () => list(),
  golden,
  new: create,
  "register-t3": async (cfg, args) => {
    if (args.length !== 1 || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(args[0] ?? "")) die("usage: devbox register-t3 <feature>");
    const box = await resolveBox(args[0]!);
    await registerConnections(cfg, box.name, box.id);
  },
  stack,
  stop,
  resume,
  open,
  done,
  down: done,
  auth,
  mesh,
  fleet,
  "check-active": checkActive,
  idle,
  join: (cfg) => join(cfg),
  scrub: (cfg) => scrub(cfg),
  boot: (_cfg, args) => boot(args),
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
    const command = (Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined) ?? die(`unknown command: ${name} (try devbox --help)`);
    const cfg = loadConfig();
    // On a feature box, sibling commands use the fleet key; admin ones stay on the Mac.
    if (isFeatureBox(cfg)) {
      if (CONTROLLER_COMMANDS.has(name)) die(`devbox ${name} needs the Mac's admin credentials; run it on the Mac`);
      if (FLEET_COMMANDS.has(name)) await useFleet(cfg);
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
