import { existsSync, readFileSync } from "node:fs";
import { boxUrl, resolveBox, sshBox } from "../box";
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { log, say } from "../core/out";
import { run } from "../core/proc";

/**
 * `devbox new` leaves this file on a box whose stack has never been started.
 * `devbox stack` removes it once the stack is up, and `resume` and `stop`
 * skip the stack while it is present. Boxes made before the split have no
 * marker, so they keep restarting their stack as they always did.
 */
export const STACK_OFF = "$HOME/.config/devbox/stack-off";

/** Shell that builds, starts, warms and verifies the full stack on a box. */
export function stackScript(cfg: Config, portal: string): string {
  const expose =
    cfg.expose === "local"
      ? `--expose local --port portal_edge=${cfg.localPort}`
      : `--expose tailscale --port https=${cfg.portalPort}`;
  return [
    "set -e",
    '[ ! -f "$HOME/.config/devbox/env" ] || . "$HOME/.config/devbox/env"',
    'set -a; . "${DEVBOX_OP_TOKEN_FILE:-$HOME/.config/devbox/op.env}"; set +a',
    'cd "${DEVBOX_PRODUCT_MONO_DIR:-${DEVBOX_CODE_DIR:-$HOME/code}/product-mono}"',
    // Already-provisioned boxes retain the old template across resumes.
    // Repair retired provider references while preserving explicit overrides.
    "if grep -qE 'op://(Aomi[ ]Dev/(Para Staging|Privy|snazn7v2afgth73kgk2wcgzpxu|nhus63c2tcyatfpugumjwilagi)|Routine/(Para Staging|Privy|snazn7v2afgth73kgk2wcgzpxu))/' .env.dev 2>/dev/null; then " +
      "sed -i --follow-symlinks -E " +
      "-e 's#op://(Aomi[ ]Dev|Routine)/(Para Staging|snazn7v2afgth73kgk2wcgzpxu)/#op://Routine/sdtwrrawzuekunpqjhxak3ukda/#g' " +
      "-e 's#op://((Aomi[ ]Dev|Routine)/Privy|Aomi[ ]Dev/nhus63c2tcyatfpugumjwilagi)/#op://Routine/nhus63c2tcyatfpugumjwilagi/#g' .env.dev; fi",
    `aomi-dev plan --mode full --app portal --backend-target local --database shared ${expose} --llm env vm`,
    "devbox prime vm",
    "aomi-dev up vm --no-verify",
    `devbox warm "${portal}"`,
    "aomi-dev verify vm",
    `rm -f "${STACK_OFF}"`,
  ].join("; ");
}

/** The feature name of the box this runs on, or undefined off a feature box. */
function localBoxName(cfg: Config): string | undefined {
  const file = `${cfg.home}/.devbox-new/name`;
  if (!existsSync(file)) return undefined;
  const name = readFileSync(file, "utf8").trim();
  return name === "" ? undefined : name;
}

/** Start the full stack on a box: here with no name, over SSH with one. */
export async function stack(cfg: Config, args: string[]): Promise<void> {
  const arg = args[0];
  if (arg === "-h" || arg === "--help") {
    say("usage: devbox stack [<feature>]");
    say("on a feature box: build, start, warm and verify its stack here");
    say("elsewhere: do the same on the named box over SSH");
    return;
  }
  if (arg === undefined || arg === "") {
    const name = localBoxName(cfg) ?? die("run devbox stack on a feature box, or name one: devbox stack <feature>");
    log(`${name}: building and starting the full stack`);
    const result = await run(["bash", "-c", stackScript(cfg, boxUrl(cfg, name))]);
    if (!result.ok) throw new Exit(result.code);
    log(`${name} stack ready`);
    return;
  }
  const box = await resolveBox(cfg, arg);
  log(`${box.name}: building and starting the full stack`);
  const result = await sshBox(cfg, box.name, stackScript(cfg, boxUrl(cfg, box.name)));
  if (!result.ok) throw new Exit(result.code);
  log(`${box.name} stack ready: devbox open ${box.name}`);
}
