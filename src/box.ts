import { existsSync, readFileSync } from "node:fs";
import { boat, boxIdByName, listBoxes } from "./boat";
import type { Config } from "./core/config";
import { T3_PORT } from "./core/config";
import { die } from "./core/errors";
import { log } from "./core/out";
import { have, now, pause, probe, run, shq, succeeds, type Result, type RunOptions } from "./core/proc";

// A box is a boat sandbox named after the feature it was made for and
// reached over the tailnet as <name>.<tailnet>.

export interface Box {
  id: string;
  name: string;
}

// Boxes made before feature names were called devbox-1 .. devbox-6, and a
// file on the host that made them maps each to its feature: "<name>
// <feature>" lines. It is only read now, so those boxes still answer to
// their feature.
function legacySlots(cfg: Config): [name: string, feature: string][] {
  const path = `${cfg.home}/.config/devbox/slots`;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((words): words is [string, string] => words.length >= 2 && words[0] !== "");
}

export const legacyBoxFor = (cfg: Config, feature: string): string | undefined =>
  legacySlots(cfg).find(([, slotFeature]) => slotFeature === feature)?.[0];

export const legacyFeatureOf = (cfg: Config, name: string): string | undefined =>
  legacySlots(cfg).find(([slotName]) => slotName === name)?.[1];

/** Find a box by feature, name or id. The original VM is never a match. */
export async function resolveBox(cfg: Config, arg: string): Promise<Box> {
  let id: string | undefined;
  let name: string | undefined;
  if (arg.startsWith("bx_")) {
    id = arg;
    name = (await listBoxes())?.find((box) => box.id === arg)?.name;
  } else {
    name = arg;
    id = await boxIdByName(arg);
    if (id === undefined) {
      name = legacyBoxFor(cfg, arg);
      if (name !== undefined) id = await boxIdByName(name);
    }
  }
  if (id === undefined) die(`no box for '${arg}' (try devbox list)`);
  if (name === "devbox") die("'devbox' is the original VM; these commands leave it alone");
  return { id, name: name ?? "" };
}

export const tailnetHost = (cfg: Config, name: string): string => `${name}.${cfg.tsDomain}`;
export const tailnetUrl = (cfg: Config, name: string): string => `https://${tailnetHost(cfg, name)}:${cfg.portalPort}`;

/** Where a box made now serves its Portal, as seen on the box. */
export function boxUrl(cfg: Config, name: string): string {
  if (cfg.expose === "local") return `http://localhost:${cfg.localPort}`;
  if (cfg.expose === "tailscale") return tailnetUrl(cfg, name);
  die(`DEVBOX_EXPOSE must be local or tailscale, not '${cfg.expose}'`);
}

/** ssh options for a tailnet connection to a box. */
export function sshOptions(cfg: Config): string[] {
  const options = ["-o", "ConnectTimeout=15", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];
  if (existsSync(cfg.sshKey)) options.push("-i", cfg.sshKey);
  // A feature box has no controller key; it reaches other boxes with the mesh key.
  else if (existsSync(`${cfg.home}/.ssh/devbox_mesh_ed25519`)) options.push("-i", `${cfg.home}/.ssh/devbox_mesh_ed25519`);
  return options;
}

/** Run a command on a box through the tailnet, in a login shell. */
export function sshBox(cfg: Config, name: string, command: string, options: RunOptions = {}): Promise<Result> {
  return run(["ssh", ...sshOptions(cfg), `user@${tailnetHost(cfg, name)}`, `bash -lc ${shq(command)}`], options);
}

export async function waitSsh(cfg: Config, name: string, budget = 600): Promise<void> {
  const start = now();
  while (!(await sshBox(cfg, name, "true", { stdout: "ignore", stderr: "ignore" })).ok) {
    if (now() - start >= budget) die(`${tailnetHost(cfg, name)} did not answer SSH within ${budget}s`);
    await pause(10);
  }
}

const BOX_PATH = 'export PATH="$HOME/.ascii/bin:$PATH"; ';

const keyName = (name: string): string => `devbox-${name}`;

/**
 * Boxes are created with no Boat login, so the idle timer could not extend
 * its own box. This makes a key that can read and update that one box and
 * nothing else, and signs the box's boat CLI in with it. The secret travels
 * on stdin over SSH, never on argv. False when the box ends up without a key.
 */
export async function grantBoxKey(cfg: Config, box: Box): Promise<boolean> {
  const reply = await boat([
    "api-key", "create", keyName(box.name),
    "--sandbox", box.id, "--actions", "sandbox.read,sandbox.update", "--ttl", "never",
  ]);
  const secret = reply.data?.secret;
  if (!reply.ok || typeof secret !== "string" || secret === "") return false;
  const install =
    `${BOX_PATH}boat --no-update login --key-stdin >/dev/null && mkdir -p "$HOME/.config/devbox" && ` +
    `{ grep -v '^DEVBOX_BOX_ID=' "$HOME/.config/devbox/env" 2>/dev/null; echo 'DEVBOX_BOX_ID=${box.id}'; } ` +
    `>"$HOME/.config/devbox/env.tmp" && mv "$HOME/.config/devbox/env.tmp" "$HOME/.config/devbox/env"`;
  if (!(await sshBox(cfg, box.name, install, { stdin: `${secret}\n` })).ok) return false;
  log(`${box.name} can extend its own lifetime (key ${keyName(box.name)}, this box only)`);
  return true;
}

export async function revokeBoxKey(name: string): Promise<void> {
  const listed = await boat(["api-key", "list"]);
  const keys = listed.data?.apiKeys;
  if (!listed.ok || !Array.isArray(keys)) die("cannot list Boat keys; retry teardown");
  for (const key of keys as { id?: unknown; name?: unknown }[]) {
    if (key?.name !== keyName(name) || typeof key.id !== "string") continue;
    if (!(await boat(["api-key", "revoke", key.id])).ok) die(`could not revoke boat key ${key.id}; retry teardown`);
  }
}

/** Whether the box's own boat CLI can see the box, which the idle timer needs. */
export function boxHasKey(cfg: Config, box: Box): Promise<boolean> {
  return succeeds(["ssh", ...sshOptions(cfg), `user@${tailnetHost(cfg, box.name)}`,
    `bash -lc ${shq(`${BOX_PATH}boat --no-update --json info ${box.id}`)}`]);
}

/**
 * Pair this host's T3 with the box, so threads here can delegate work
 * there. The pairing code moves over SSH and is used at once.
 */
export async function linkBox(cfg: Config, name: string): Promise<boolean> {
  if (!have("t3")) return false;
  const code = await pairingCode(cfg, name);
  if (code === undefined) return false;
  const linked = await succeeds([
    "t3", "environment", "link", `http://${tailnetHost(cfg, name)}:${T3_PORT}`,
    "--pairing-code", code, "--access", "full-access",
  ]);
  if (linked) log(`T3: ${name} linked as an environment`);
  return linked;
}

/** A one-time T3 pairing code minted on the box, or undefined. */
async function pairingCode(cfg: Config, name: string): Promise<string | undefined> {
  const created = await sshBox(cfg, name, "t3 auth pairing create --ttl 5m --json", { stdout: "pipe", stderr: "ignore" });
  try {
    const parsed = JSON.parse(created.stdout) as { credential?: unknown; token?: unknown };
    const code = parsed.credential ?? parsed.token;
    return typeof code === "string" && code !== "" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Make the box show up in the T3 desktop app on this Mac: give it a project
 * named after the feature, then hand the app a pairing link. Linking alone
 * only lets agents here delegate to the box; the app's project picker lists
 * backends the app itself is paired with.
 */
export async function pairApp(cfg: Config, name: string): Promise<boolean> {
  if (!(await sshBox(cfg, name, `t3 project add --title ${shq(name)} /home/user/code`, { stdout: "ignore", stderr: "ignore" })).ok) return false;
  if (process.platform !== "darwin" || !have("open")) return false;
  const code = await pairingCode(cfg, name);
  if (code === undefined) return false;
  const pairingUrl = `http://${tailnetHost(cfg, name)}:${T3_PORT}/pair#token=${code}`;
  const opened = await succeeds(["open", `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`]);
  if (opened) log(`T3 app: pairing requested for ${name}; complete the pairing in the app`);
  return opened;
}

/** Unlink every T3 environment on this host that points at the box. */
export async function unlinkBox(cfg: Config, name: string): Promise<void> {
  if (!have("t3")) die("t3 is required to remove the environment link");
  const listed = await probe(["t3", "environment", "list", "--json"]);
  let environments: unknown;
  try {
    environments = JSON.parse(listed.stdout);
  } catch {
    die("cannot read T3 environments; retry teardown");
  }
  if (!listed.ok || !Array.isArray(environments)) die("cannot list T3 environments; retry teardown");
  for (const environment of environments as { environmentId?: unknown; urls?: unknown }[]) {
    if (!pointsAt(environment.urls, tailnetHost(cfg, name)) || typeof environment.environmentId !== "string") continue;
    if (!(await succeeds(["t3", "environment", "unlink", environment.environmentId]))) {
      die(`could not unlink T3 environment ${environment.environmentId}; retry teardown`);
    }
  }
}

export function pointsAt(urls: unknown, hostname: string): boolean {
  return Array.isArray(urls) && urls.some((url) => {
    try { return typeof url === "string" && new URL(url).hostname === hostname; } catch { return false; }
  });
}
