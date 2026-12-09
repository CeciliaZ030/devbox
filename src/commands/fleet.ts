import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { boat, boatError, listBoxes, type Sandbox } from "../boat";
import { sshBox } from "../box";
import type { Config } from "../core/config";
import { withSetting } from "../core/envfile";
import { die } from "../core/errors";
import { readText, writePrivate } from "../core/files";
import { prependPath } from "../core/host";
import { log, say, warn } from "../core/out";
import { run, which } from "../core/proc";

// The fleet key lets any feature box read, resume, stop, exec into and SSH
// into every other feature box. It cannot create or delete a box, mint keys
// or touch billing; those stay with the controller. The controller mints it
// once. It never expires and covers the Boat environment every new box is
// created in, plus the boxes made before that, so it never needs re-minting.
// Each box keeps it as DEVBOX_FLEET_KEY in its settings file and signs a
// separate boat config in with it, so its own key (lifetime extension) stays.

const FLEET_KEY_NAME = "devbox-fleet";
/** The Boat environment feature boxes are created in. It holds nothing; it only groups them. */
export const BOAT_ENVIRONMENT = "devbox";
export const FLEET_ACTIONS = ["sandbox.read", "sandbox.resume", "sandbox.stop", "exec", "ssh"];
/** Commands a feature box runs against its siblings itself, with the fleet key. */
export const FLEET_COMMANDS = new Set(["list", "stop", "resume", "open", "enroll"]);
/** Commands only the controller runs; every other host sends them to it. */
export const CONTROLLER_COMMANDS = new Set(["new", "done", "down", "golden"]);

const fleetDir = (cfg: Config): string => `${cfg.home}/.config/devbox/fleet`;
const fleetBin = (cfg: Config): string => `${fleetDir(cfg)}/bin`;

/** A feature box: made by devbox new, so it carries its name. */
export const isFeatureBox = (cfg: Config): boolean =>
  process.platform === "linux" && existsSync(`${cfg.home}/.devbox-new/name`);

/** The always-on gateway VM, the one host that creates, deletes and repairs boxes. */
export const isController = (cfg: Config): boolean => cfg.get("DEVBOX_ROLE") === "controller";

/** Boxes the fleet key covers: every feature box, not the snapshot builder, the appliances (VPN, T3 relay) or the original devbox. */
export function fleetMembers(cfg: Config, boxes: Sandbox[]): Sandbox[] {
  const appliances = new Set(["devbox", "t3-gateway", cfg.get("DEVBOX_VPN_NODE") ?? "china-vpn"]);
  return boxes.filter((box) => box.id !== "" && box.name !== "" && !appliances.has(box.name)
    && !box.name.startsWith(`${cfg.golden}-`) && !box.name.startsWith("archive-"));
}

/** The boat arguments that mint the fleet key: the environment for new boxes, `members` for older ones. */
export function mintArgs(environment: string, members: Sandbox[]): string[] {
  return ["api-key", "create", FLEET_KEY_NAME, "--ttl", "never", "--actions", FLEET_ACTIONS.join(","),
    "--env", environment, ...members.flatMap((box) => ["--sandbox", box.id])];
}

/** A shell shim that runs boat with the fleet key's config instead of the box's own. */
export function shim(boatPath: string, dir: string): string {
  return `#!/bin/sh\nXDG_CONFIG_HOME='${dir}' exec '${boatPath}' "$@"\n`;
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

/** On a feature box: sign the fleet config in with the key from settings, when it changed. False when there is none. */
export async function installFleetKey(cfg: Config, quiet = false): Promise<boolean> {
  const key = cfg.get("DEVBOX_FLEET_KEY") ?? "";
  if (key === "") {
    if (!quiet) warn("no fleet key on this box yet; the controller adds it within five minutes");
    return false;
  }
  const dir = fleetDir(cfg);
  mkdirSync(fleetBin(cfg), { recursive: true, mode: 0o700 });
  const boatPath = which("boat") ?? `${cfg.home}/.ascii/bin/boat`;
  writeFileSync(join(fleetBin(cfg), "boat"), shim(boatPath, dir), { mode: 0o755 });
  const stamp = join(dir, "key.sha256");
  if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === digest(key)) return true;
  const login = await run([boatPath, "--no-update", "login", "--key-stdin"], {
    env: { XDG_CONFIG_HOME: dir }, stdin: `${key}\n`, stdout: "ignore", stderr: "pipe",
  });
  if (!login.ok) {
    warn(`boat refused the fleet key: ${login.stderr.trim()}`);
    return false;
  }
  writePrivate(stamp, `${digest(key)}\n`);
  if (!quiet) log("fleet: this box can list, resume, stop and reach every other feature box");
  return true;
}

/** Before a sibling command on a feature box: make `boat` in this process mean the fleet one. */
export async function useFleet(cfg: Config): Promise<void> {
  if (!(await installFleetKey(cfg, true))) die("this box has no fleet key yet; the controller adds it within five minutes");
  prependPath(fleetBin(cfg));
}

/** From the controller: put the fleet key in a box's settings file. The key travels on stdin. */
export async function deliverFleetKey(cfg: Config, name: string, key: string): Promise<boolean> {
  const script = 'IFS= read -r k; f="$HOME/.config/devbox/env"; mkdir -p "${f%/*}"; ' +
    `{ grep -v '^DEVBOX_FLEET_KEY=' "$f" 2>/dev/null; printf 'DEVBOX_FLEET_KEY=%s\\n' "$k"; } >"$f.tmp" && chmod 600 "$f.tmp" && mv "$f.tmp" "$f"`;
  return (await sshBox(cfg, name, script, { stdin: `${key}\n`, stdout: "ignore", stderr: "ignore" })).ok;
}

/** The id of the Boat environment new boxes are created in. */
async function environmentId(): Promise<string> {
  const reply = await boat(["env", "list"]);
  let listed: unknown = reply.data;
  if (listed === undefined) try { listed = JSON.parse(reply.text); } catch {}
  const all = Array.isArray(listed) ? listed : Object.values(listed ?? {}).flatMap((value) => (Array.isArray(value) ? value : []));
  const found = all.find((env) => (env as { name?: unknown })?.name === BOAT_ENVIRONMENT) as { id?: unknown } | undefined;
  if (typeof found?.id !== "string") die(`no Boat environment '${BOAT_ENVIRONMENT}'; create it once: boat env new ${BOAT_ENVIRONMENT}`);
  return found.id;
}

/**
 * On the controller, once: mint a fleet key that never expires, keep it in
 * this host's settings, and revoke the keys it replaces. Running boxes get
 * it from the next reconcile, new boxes when they are created.
 */
export async function mintFleetKey(cfg: Config): Promise<void> {
  if (!isController(cfg)) die("the controller mints the fleet key");
  const boxes = (await listBoxes()) ?? die("boat list failed; run boat login");
  const before = await boat(["api-key", "list"]);
  const old = Array.isArray(before.data?.apiKeys)
    ? (before.data.apiKeys as { id?: unknown; name?: unknown }[]).filter((k) => k?.name === FLEET_KEY_NAME && typeof k.id === "string").map((k) => k.id as string)
    : [];
  const members = fleetMembers(cfg, boxes);
  const created = await boat(mintArgs(await environmentId(), members));
  const secret = created.data?.secret;
  if (!created.ok || typeof secret !== "string" || secret === "") die(`boat could not mint the fleet key: ${boatError(created)}`);
  writePrivate(cfg.configFile, withSetting(readText(cfg.configFile) ?? "", "DEVBOX_FLEET_KEY", secret));
  for (const id of old) {
    if (!(await boat(["api-key", "revoke", id])).ok) warn(`could not revoke the old fleet key ${id}`);
  }
  log(`fleet key covers environment ${BOAT_ENVIRONMENT} and ${members.length} older boxes; it never expires`);
}

export async function fleet(cfg: Config, args: string[]): Promise<void> {
  const option = args[0] ?? "";
  if (option === "-h" || option === "--help") {
    say("usage: devbox fleet [--mint]");
    say("  (none)   on a box: sign in with the fleet key so devbox list|stop|resume|open work on siblings");
    say("  --mint   on the controller, once: mint the fleet key (never expires) and keep it in its settings");
    return;
  }
  if (option === "--mint") return mintFleetKey(cfg);
  if (option !== "") die(`unknown fleet option: ${option}`);
  if (!isFeatureBox(cfg)) die("devbox fleet without --mint runs on a feature box");
  if (!(await installFleetKey(cfg))) die("no fleet key installed");
}
