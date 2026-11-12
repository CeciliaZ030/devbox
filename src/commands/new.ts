import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import setupTemplate from "../assets/new-setup.sh" with { type: "text" };
import { boat, boatError, boxIdByName, boxInfo, createdId, waitHydrated, waitSetup } from "../boat";
import { boxUrl, grantBoxKey, legacyBoxFor, linkBox, pairApp, tailnetHost } from "../box";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { hasContent, withTempDir, writePrivate } from "../core/files";
import { log, say, warn } from "../core/out";
import { capture, have, probe, run } from "../core/proc";
import { selfArtifact } from "../core/self";
import { opWithToken } from "./op";

/** A gh token for this host: the devbox login first, then gh's default login. */
export async function ghToken(cfg: Config): Promise<string> {
  const own = await probe(["gh", "auth", "token"], { env: { GITHUB_TOKEN: undefined, GH_CONFIG_DIR: cfg.ghConfigDir } });
  if (own.ok && own.stdout !== "") return own.stdout;
  const fallback = await capture(["gh", "auth", "token"]);
  if (fallback.ok && fallback.stdout !== "") return fallback.stdout;
  die("gh has no token; run gh auth login");
}

/**
 * Credentials for a new box, as 0600 files in a private temp dir. They are
 * handed to boat with --file so they never appear on argv or in boat's
 * stored environment.
 */
async function writeCredentials(cfg: Config, tmp: string): Promise<void> {
  const opEnv = join(tmp, "op.env");
  if (cfg.opTokenRef !== "") {
    writePrivate(opEnv, `OP_SERVICE_ACCOUNT_TOKEN=${(await capture(["op", "read", cfg.opTokenRef])).stdout}\n`);
  } else if (hasContent(cfg.opTokenFile)) {
    writePrivate(opEnv, readFileSync(cfg.opTokenFile, "utf8"));
  } else {
    die("set DEVBOX_OP_TOKEN_REF to the op:// ref of the box's service account token");
  }
  if (!/^OP_SERVICE_ACCOUNT_TOKEN=./m.test(readFileSync(opEnv, "utf8"))) die("empty 1Password token");

  // The Tailscale key sits in the dev vault, which this host's service
  // account reads when it has one; otherwise the caller's own op sign-in.
  const read = ["read", cfg.tsAuthkeyRef];
  const key = hasContent(cfg.opTokenFile)
    ? await opWithToken(cfg, read, { stdout: "pipe" })
    : await capture(["op", ...read]);
  if (!key.ok) die(`cannot read the Tailscale auth key at ${cfg.tsAuthkeyRef}`);
  if (!/^tskey-/m.test(key.stdout)) die(`the value at ${cfg.tsAuthkeyRef} is not a Tailscale auth key`);
  writePrivate(join(tmp, "ts-authkey"), `${key.stdout}\n`);

  writePrivate(join(tmp, "gh-token"), `${await ghToken(cfg)}\n`);
}

/** The script boat runs on the box once it is up. */
function setupScript(cfg: Config, feature: string, portal: string): string {
  const expose =
    cfg.expose === "local"
      ? `--expose local --port portal_edge=${cfg.localPort}`
      : `--expose tailscale --port https=${cfg.portalPort}`;
  return setupTemplate
    .replaceAll("@@BRANCH@@", `${cfg.branchPrefix}/${feature}`)
    .replaceAll("@@EXPOSE_FLAGS@@", expose)
    .replaceAll("@@PORTAL@@", portal);
}

/** A box named after the feature, with the full stack. */
export async function create(cfg: Config, args: string[]): Promise<void> {
  const feature = args[0] ?? "";
  if (feature === "" || feature === "-h" || feature === "--help") {
    say("usage: devbox new <feature>");
    say(`settings: DEVBOX_OP_TOKEN_REF, DEVBOX_TS_AUTHKEY_REF, DEVBOX_TYPE (${cfg.boxType}), DEVBOX_TTL (${cfg.boxTtl}), DEVBOX_IDLE_SECONDS (${cfg.idleSeconds})`);
    return;
  }
  // The feature is the box's name and its tailnet hostname, so it must be one DNS label.
  if (!/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(feature)) {
    die("feature must be a short lowercase name of letters, digits and dashes, like para-key");
  }
  if (feature === "devbox" || feature === `${cfg.golden}-build`) die(`'${feature}' is reserved; pick another feature name`);
  if (!have("boat")) die("boat is not installed");
  // One box per feature, stopped boxes included: a second box with the same
  // name would make resume and done ambiguous.
  const legacy = legacyBoxFor(cfg, feature);
  if (legacy !== undefined && (await boxIdByName(legacy)) !== undefined) {
    die(`feature '${feature}' already has box ${legacy}; run: devbox resume ${feature}`);
  }
  const name = feature;
  const portal = boxUrl(cfg, name);
  const existing = await boxIdByName(name);
  if (existing !== undefined) {
    die(`box '${name}' already exists (${existing}, ${(await boxInfo(existing)).state}); run: devbox resume ${name}`);
  }

  const id = await withTempDir(async (tmp) => {
    log(`${name} for '${feature}': reading credentials`);
    await writeCredentials(cfg, tmp);
    writeFileSync(join(tmp, "name"), `${name}\n`);
    writeFileSync(join(tmp, "feature"), `${feature}\n`);
    // This host's public SSH key, so the box lets it in. One line, not a secret.
    const publicKey = hasContent(`${cfg.sshKey}.pub`) ? readFileSync(`${cfg.sshKey}.pub`, "utf8").split("\n")[0] : undefined;
    writeFileSync(join(tmp, "controller.pub"), publicKey === undefined ? "" : `${publicKey}\n`);
    writeFileSync(join(tmp, "setup.sh"), setupScript(cfg, feature, portal));
    const tool = await selfArtifact(tmp);

    log(`creating ${name} from snapshot '${cfg.golden}' (${cfg.boxType}, ttl ${cfg.boxTtl}s)`);
    const created = await boat([
      "new", "--from", cfg.golden, "--no-env", "--type", cfg.boxType, "--ttl", cfg.boxTtl, "--name", name,
      "--file", `.devbox-new/devbox=${tool}`,
      "--file", `.devbox-new/op.env=${join(tmp, "op.env")}`,
      "--file", `.devbox-new/ts-authkey=${join(tmp, "ts-authkey")}`,
      "--file", `.devbox-new/gh-token=${join(tmp, "gh-token")}`,
      "--file", `.devbox-new/name=${join(tmp, "name")}`,
      "--file", `.devbox-new/feature=${join(tmp, "feature")}`,
      "--file", `.devbox-new/controller.pub=${join(tmp, "controller.pub")}`,
      "--setup-file", join(tmp, "setup.sh"),
    ]);
    if (!created.ok) die(`boat new failed: ${boatError(created)}`);
    return createdId(created) ?? die(`boat new printed no id: ${created.text}`);
  });

  await waitHydrated(id);
  const released = await boat(["exec", id, "touch /home/user/.devbox-new/hydrated"]);
  if (!released.ok) die(`cannot release hydrated setup on ${id}`);
  if (released.data?.success !== true || released.data.exitCode !== 0) die(`hydration release command failed on ${id}`);
  log(`${name} is ${id}; waiting for setup (join, branches, full stack, warm)`);
  if (!(await waitSetup(id, 3600))) {
    await run(["boat", "ssh", id, "tail -40 ~/.devbox-new/setup.log"], { stderr: "ignore" });
    die(`setup failed on ${name} (${id}); it stays up for inspection`);
  }
  if (!(await grantBoxKey(cfg, { id, name }))) {
    warn(`${name} has no boat key, so it stops ${cfg.boxTtl}s after each start even while in use`);
  }
  if (!(await linkBox(cfg, name))) warn(`T3 link skipped; link ${name} by hand with t3 environment link`);
  if (!(await pairApp(cfg, name)) && process.platform === "darwin") warn(`T3 app not paired; add ${name} under Settings > Connections`);

  say();
  log(`${name} ready`);
  say(cfg.expose === "local" ? `    Portal:  devbox open ${name}, then ${portal}` : `    Portal:  ${portal}`);
  say(`    SSH:     ssh user@${tailnetHost(cfg, name)}`);
  say(`    Branch:  ${cfg.branchPrefix}/${feature}`);
  say("    Log:     ~/.devbox-new/setup.log on the box");
}
