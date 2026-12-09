import { existsSync } from "node:fs";
import { boat, boatError, boxIdByName, listBoxes } from "./boat";
import type { Config } from "./core/config";
import { T3_PORT } from "./core/config";
import { die } from "./core/errors";
import { log, warn } from "./core/out";
import { have, now, pause, probe, run, shq, succeeds, type Result, type RunOptions } from "./core/proc";

// A box is a boat sandbox named after the feature it was made for and
// reached over the tailnet as <name>.<tailnet>.

interface Box {
  id: string;
  name: string;
}

/** Find a box by name (its feature) or id. The original VM is never a match. */
export async function resolveBox(arg: string): Promise<Box> {
  let id: string | undefined;
  let name: string | undefined;
  if (arg.startsWith("bx_")) {
    id = arg;
    name = (await listBoxes())?.find((box) => box.id === arg)?.name;
  } else {
    name = arg;
    id = await boxIdByName(arg);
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

/**
 * ssh options for a tailnet connection. ssh tries each key: the host's own
 * key, which boxes it created trust, then the mesh key, which every box
 * trusts from tailnet addresses and the controller's gate accepts.
 */
export function sshOptions(cfg: Config): string[] {
  const keys = [cfg.sshKey, `${cfg.home}/.ssh/devbox_mesh_ed25519`].filter((key) => existsSync(key));
  return ["-o", "ConnectTimeout=15", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", ...keys.flatMap((key) => ["-i", key])];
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

export const keyName = (name: string): string => `devbox-${name}`;

/**
 * Boxes are created with no Boat login, so the idle timer could not extend
 * its own box. This makes a key that can read and update that one box and
 * nothing else, and signs the box's boat CLI in with it. It never expires,
 * which Boat allows only when the controller's own key never expires. The
 * secret travels on stdin over SSH, never on argv. False when the box ends
 * up without a key.
 */
export async function grantBoxKey(cfg: Config, box: Box): Promise<boolean> {
  const reply = await boat([
    "api-key", "create", keyName(box.name),
    "--sandbox", box.id, "--actions", "sandbox.read,sandbox.update", "--ttl", "never",
  ]);
  const secret = reply.data?.secret;
  if (!reply.ok || typeof secret !== "string" || secret === "") {
    warn(`boat would not make a key for ${box.name}: ${boatError(reply)}`);
    return false;
  }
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
 * Link the controller's T3 (the gateway that ChatGPT and Claude reach) with
 * the box, so threads there can run work here. The pairing code moves over
 * SSH and is used at once.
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

/** The code in `t3 auth pairing create --json` output, or undefined. */
export function pairingCodeFrom(json: string): string | undefined {
  try {
    const parsed = JSON.parse(json) as { credential?: unknown; token?: unknown };
    const code = parsed.credential ?? parsed.token;
    return typeof code === "string" && code !== "" ? code : undefined;
  } catch {
    return undefined;
  }
}

/** A one-time T3 pairing code minted on the box, or undefined. */
export async function pairingCode(cfg: Config, name: string): Promise<string | undefined> {
  const command = "t3 auth pairing create --ttl 5m --json";
  return pairingCodeFrom((await sshBox(cfg, name, command, { stdout: "pipe", stderr: "ignore", timeoutMs: 30_000 })).stdout);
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
