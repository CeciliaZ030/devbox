import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import skillCodex from "../../skills/devbox/agents/openai.yaml" with { type: "text" };
import skillText from "../../skills/devbox/SKILL.md" with { type: "text" };
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { hasContent, isDir, isFile, readText, writePrivate } from "../core/files";
import { prependPath, userName } from "../core/host";
import { log, skip, warn } from "../core/out";
import { bash, have, must, run, succeeds } from "../core/proc";
import { opWithToken } from "./op";
import { tailscaleName } from "./warm";

const CODEX_ENV = { OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined };

/**
 * Peer registration is off by default, independently of LAN binding. Turn
 * it on in T3's settings file before the service starts, keeping every
 * other setting.
 */
function enableLinkedEnvironments(path: string): void {
  const settings: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) die("T3 settings must be a JSON object");
  const record = settings as Record<string, unknown>;
  if (record.linkedEnvironmentsEnabled === true) return;
  record.linkedEnvironmentsEnabled = true;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Runs on a fresh box made from the golden snapshot. Reads the credential
 * files `devbox new` wrote, signs in, and deletes them.
 */
export async function join(cfg: Config): Promise<void> {
  const dir = `${cfg.home}/.devbox-new`;
  if (!isDir(dir)) die(`${dir} missing; this runs on a box created by devbox new`);
  prependPath(`${cfg.home}/.local/bin`);
  const name = (readText(`${dir}/name`) ?? "").trim();
  if (name === "") die(`no box name in ${dir}/name`);
  const user = await userName();
  const ownEnv = `${cfg.home}/.config/devbox/env`;

  log("join: config and 1Password token");
  mkdirSync(`${cfg.home}/.config/devbox`, { recursive: true });
  writePrivate(cfg.opTokenFile, readFileSync(`${dir}/op.env`, "utf8"));
  if (!/^DEVBOX_TS_HOSTNAME=/m.test(readText(ownEnv) ?? "")) appendFileSync(ownEnv, `DEVBOX_TS_HOSTNAME=${name}\n`);

  // The golden image trusts only the host that built it. Trust the host that
  // ran `devbox new` too, or it could not reach its own box over SSH.
  if (hasContent(`${dir}/controller.pub`)) {
    log("join: trust the creating host's SSH key");
    const authorized = `${cfg.home}/.ssh/authorized_keys`;
    mkdirSync(`${cfg.home}/.ssh`, { recursive: true });
    chmodSync(`${cfg.home}/.ssh`, 0o700);
    const key = readFileSync(`${dir}/controller.pub`, "utf8").replace(/\n+$/, "");
    const known = readText(authorized) ?? "";
    if (!known.split("\n").includes(key)) appendFileSync(authorized, `${key}\n`);
    chmodSync(authorized, 0o600);
  }

  log("join: GitHub");
  mkdirSync(`${cfg.home}/.config/gh-devbox`, { recursive: true });
  await must(["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"], {
    stdin: { file: `${dir}/gh-token` },
    env: { GITHUB_TOKEN: undefined, GH_CONFIG_DIR: `${cfg.home}/.config/gh-devbox` },
  });

  const marker = `${cfg.home}/.config/devbox/ssh-identity-ready`;
  if (!isFile(marker)) {
    log("join: fresh SSH host identity");
    await must(["sudo", "rm", "-rf", `${cfg.home}/.local/state/devbox/ssh-host-keys`]);
    const removed = await bash("sudo rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub");
    if (!removed.ok) throw new Exit(removed.code);
    await must(["sudo", "ssh-keygen", "-A"]);
    if (!(await run(["sudo", "systemctl", "restart", "ssh"])).ok) await must(["sudo", "systemctl", "restart", "sshd"]);
    await must(["sudo", "systemctl", "restart", "devbox-boot.service"]);
    writePrivate(marker, `${name}\n`);
  } else {
    await must(["sudo", "systemctl", "start", "devbox-boot.service"]);
  }

  log(`join: Tailscale as ${name}`);
  await must(["sudo", "systemctl", "start", "tailscaled"]);
  await must(["sudo", "tailscale", "up", "--auth-key", `file:${dir}/ts-authkey`, `--hostname=${name}`, `--operator=${user}`, "--accept-dns"]);
  await must(["sudo", "tailscale", "set", `--hostname=${name}`, `--operator=${user}`]);
  // Tailscale appends -1 when an old machine still holds the name, and every
  // devbox command reaches the box as <name>.<tailnet>. Fail here, clearly.
  const dns = await tailscaleName();
  if (dns !== "" && dns !== `${name}.${cfg.tsDomain}`) {
    die(`this box joined the tailnet as ${dns}, not ${name}.${cfg.tsDomain}; remove the old '${name}' machine in the Tailscale admin console, then run devbox join again`);
  }

  log("join: Codex agent authentication");
  if (!have("codex")) die("codex is not installed; install Codex CLI before joining");
  mkdirSync(cfg.codexHome, { recursive: true });
  chmodSync(cfg.codexHome, 0o700);
  const codexEnv = { ...CODEX_ENV, CODEX_HOME: cfg.codexHome };
  const signedIn = () => succeeds(["codex", "login", "status"], { env: codexEnv });
  if (await signedIn()) {
    skip("Codex already signed in");
  } else {
    // Provider auth is installed only after cloning the credential-free
    // golden. The key goes to codex on stdin; neither argv nor the setup log
    // holds its value.
    const key = await opWithToken(cfg, ["read", "op://Aomi Dev/OpenAI/credential"], { stdout: "pipe", stderr: "ignore" });
    const login =
      key.ok && (await succeeds(["codex", "login", "--with-api-key"], { stdin: `${key.stdout}\n`, env: codexEnv }));
    if (!login) die("Codex sign-in failed; check the Aomi Dev OpenAI credential and op access");
    if (!(await signedIn())) die("Codex sign-in did not persist; check its credential store");
  }
  if (isFile(`${cfg.codexHome}/auth.json`)) chmodSync(`${cfg.codexHome}/auth.json`, 0o600);

  // T3 shows the OS hostname as this environment's name, and boat gives every
  // VM a random one. Name the box after its feature before T3 starts.
  // Every agent on the box gets the devbox skill, so it knows it is on a
  // feature box and how the work leaves it.
  log("join: devbox skill for Claude and Codex");
  const skillHome = `${cfg.home}/.agents/skills/devbox`;
  mkdirSync(`${skillHome}/agents`, { recursive: true });
  writeFileSync(`${skillHome}/SKILL.md`, skillText);
  writeFileSync(`${skillHome}/agents/openai.yaml`, skillCodex);
  for (const skills of [`${cfg.home}/.claude/skills`, `${cfg.codexHome}/skills`]) {
    mkdirSync(skills, { recursive: true });
    rmSync(`${skills}/devbox`, { recursive: true, force: true });
    symlinkSync(skillHome, `${skills}/devbox`);
  }

  log(`join: hostname ${name}`);
  if (!(await succeeds(["sudo", "hostnamectl", "set-hostname", name]))) warn(`could not set the hostname; T3 will show this box under its boat name`);
  await succeeds(["sudo", "sh", "-c", `grep -q ' ${name}$' /etc/hosts || echo '127.0.1.1 ${name}' >> /etc/hosts`]);

  log("join: T3 with tailnet access");
  enableLinkedEnvironments(`${cfg.t3Home}/userdata/settings.json`);
  if (!(await succeeds(["t3", "up", "--lan", "--no-connect", "--yes"]))) await must(["t3", "up", "--lan", "--yes"]);

  for (const file of ["op.env", "gh-token", "ts-authkey"]) rmSync(`${dir}/${file}`, { force: true });
  log(`join done: ${name}.${cfg.tsDomain}`);
}
