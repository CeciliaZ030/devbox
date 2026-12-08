import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { boat, createBoatKey, listBoxes, type Sandbox } from "../boat";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { withTempDir, writePrivate } from "../core/files";
import { prependPath } from "../core/host";
import { log, say, warn } from "../core/out";
import { run, which } from "../core/proc";
import { opAsUser, opWithToken } from "./op";

// The fleet key lets any feature box read, resume, stop, exec into and SSH
// into every other feature box. It cannot create or delete a box, mint keys
// or touch billing; those stay with the Mac. The Mac mints it, scoped to the
// current feature boxes, and stores it in 1Password; each box reads it from
// there. A box keeps its own key (lifetime extension) in boat's default
// config, and the fleet key in a separate one, so neither replaces the other.

const FLEET_KEY_NAME = "devbox-fleet";
export const FLEET_ACTIONS = ["sandbox.read", "sandbox.resume", "sandbox.stop", "exec", "ssh"];
/** Commands a feature box may run against its siblings with the fleet key. */
export const FLEET_COMMANDS = new Set(["list", "stop", "resume", "open", "enroll"]);
/** Commands that need the Mac's admin credentials. */
export const CONTROLLER_COMMANDS = new Set(["new", "done", "down", "golden"]);

const fleetDir = (cfg: Config): string => `${cfg.home}/.config/devbox/fleet`;
const fleetBin = (cfg: Config): string => `${fleetDir(cfg)}/bin`;
const fleetKeyRef = (cfg: Config): string =>
  cfg.get("DEVBOX_FLEET_KEY_REF") ?? `op://${cfg.opVault}/devbox fleet boat key/credential`;
const fleetItem = (cfg: Config): string => cfg.get("DEVBOX_FLEET_KEY_ITEM") ?? "devbox fleet boat key";

/** A feature box: made by devbox new, so it carries its name. The Mac and the original devbox never do. */
export const isFeatureBox = (cfg: Config): boolean =>
  process.platform === "linux" && existsSync(`${cfg.home}/.devbox-new/name`);

/** Boxes the fleet key covers: every feature box, not the snapshot builder, the appliances (VPN, T3 relay) or the original devbox. */
export function fleetMembers(cfg: Config, boxes: Sandbox[]): Sandbox[] {
  const appliances = new Set(["devbox", "t3-gateway", cfg.get("DEVBOX_VPN_NODE") ?? "china-vpn"]);
  return boxes.filter((box) => box.id !== "" && box.name !== "" && !appliances.has(box.name)
    && !box.name.startsWith(`${cfg.golden}-`) && !box.name.startsWith("archive-"));
}

/** The boat arguments that mint a fleet key for `members`. */
export function mintArgs(members: Sandbox[], ttl = "365d"): string[] {
  return ["api-key", "create", FLEET_KEY_NAME, "--ttl", ttl, "--actions", FLEET_ACTIONS.join(","),
    ...members.flatMap((box) => ["--sandbox", box.id])];
}

/** A shell shim that runs boat with the fleet key's config instead of the box's own. */
export function shim(boatPath: string, dir: string): string {
  return `#!/bin/sh\nXDG_CONFIG_HOME='${dir}' exec '${boatPath}' "$@"\n`;
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * On a feature box: read the fleet key from 1Password and sign the fleet
 * config in with it, when it changed. False when there is no key yet.
 */
export async function installFleetKey(cfg: Config, quiet = false): Promise<boolean> {
  const read = await opWithToken(cfg, ["read", fleetKeyRef(cfg)], { stdout: "pipe", stderr: "pipe" });
  const key = read.ok ? read.stdout.trim() : "";
  if (key === "") {
    if (!quiet) warn(`no fleet key at ${fleetKeyRef(cfg)}; run devbox fleet --mint on the Mac`);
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

/**
 * Before a sibling command on a feature box: refresh the fleet key and make
 * `boat` in this process mean the fleet one. Dies with a clear next step
 * when the box has no key.
 */
export async function useFleet(cfg: Config): Promise<void> {
  if (!(await installFleetKey(cfg, true)) && !existsSync(join(fleetDir(cfg), "key.sha256"))) {
    die(`this box has no fleet key yet; run devbox fleet --mint on the Mac, then devbox fleet here`);
  }
  prependPath(fleetBin(cfg));
}

/**
 * On the Mac: mint a fleet key that covers every current feature box,
 * store it in 1Password, then revoke the keys it replaces. Boxes pick the
 * new key up the next time they act on a sibling.
 */
export async function mintFleetKey(cfg: Config): Promise<void> {
  if (isFeatureBox(cfg)) die("mint the fleet key on the Mac; feature boxes cannot create keys");
  if (!(await opAsUser(["whoami"], { stdout: "ignore", stderr: "ignore" })).ok) {
    die("sign in to 1Password first (enable the app's CLI integration, or run: eval $(op signin)); nothing was minted");
  }
  const boxes = (await listBoxes()) ?? die("boat list failed; run boat login");
  const members = fleetMembers(cfg, boxes);
  if (members.length === 0) die("no feature boxes to cover");
  const before = await boat(["api-key", "list"]);
  const old = Array.isArray(before.data?.apiKeys)
    ? (before.data.apiKeys as { id?: unknown; name?: unknown }[]).filter((k) => k?.name === FLEET_KEY_NAME && typeof k.id === "string").map((k) => k.id as string)
    : [];
  const created = await createBoatKey(mintArgs(members));
  const secret = created.data?.secret;
  if (!created.ok || typeof secret !== "string" || secret === "") die(`boat could not mint the fleet key: ${created.text}`);
  await withTempDir(async (tmp) => {
    const template = join(tmp, "item.json");
    writePrivate(template, JSON.stringify({
      title: fleetItem(cfg), category: "API_CREDENTIAL",
      fields: [{ id: "credential", label: "credential", type: "CONCEALED", value: secret },
        { id: "notesPlain", label: "notesPlain", type: "STRING", purpose: "NOTES",
          value: `Boat key ${FLEET_KEY_NAME}: ${FLEET_ACTIONS.join(", ")} on ${members.map((b) => b.name).join(", ")}. Minted by devbox fleet --mint.` }],
    }));
    const exists = await opAsUser(["item", "get", fleetItem(cfg), "--vault", cfg.opVault], { stdout: "ignore", stderr: "ignore" });
    if (exists.ok && !(await opAsUser(["item", "delete", fleetItem(cfg), "--vault", cfg.opVault], { stdout: "ignore" })).ok) {
      die(`could not replace ${fleetItem(cfg)} in vault ${cfg.opVault}; the new Boat key is live but not stored`);
    }
    const stored = await opAsUser(["item", "create", "--vault", cfg.opVault, "--template", template], { stdout: "ignore" });
    if (!stored.ok) die(`could not store the fleet key in vault ${cfg.opVault}; it needs write access there`);
  });
  for (const id of old) {
    if (!(await boat(["api-key", "revoke", id])).ok) warn(`could not revoke the old fleet key ${id}`);
  }
  log(`fleet key covers ${members.length} boxes: ${members.map((b) => b.name).join(", ")}`);
}

export async function fleet(cfg: Config, args: string[]): Promise<void> {
  const option = args[0] ?? "";
  if (option === "-h" || option === "--help") {
    say("usage: devbox fleet [--mint]");
    say("  (none)   on a box: read the fleet key from 1Password so devbox list|stop|resume|open work on siblings");
    say("  --mint   on the Mac: mint a key for every current feature box, store it, revoke the old one");
    say(`settings: DEVBOX_FLEET_KEY_REF (${fleetKeyRef(cfg)})`);
    return;
  }
  if (option === "--mint") return mintFleetKey(cfg);
  if (option !== "") die(`unknown fleet option: ${option}`);
  if (!isFeatureBox(cfg)) die("devbox fleet without --mint runs on a feature box");
  if (!(await installFleetKey(cfg))) die("no fleet key installed");
}
