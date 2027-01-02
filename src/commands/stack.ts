import { existsSync, rmSync, writeFileSync } from "node:fs";
import { PG_PORT, type Config } from "../core/config";
import { readEnvFile } from "../core/envfile";
import { die } from "../core/errors";
import { log, say } from "../core/out";
import { have, must, probe, succeeds } from "../core/proc";

import envTemplate from "../../secrets/env.dev.op.tpl" with { type: "text" };

/** Start the workspace user's own PostgreSQL cluster on loopback, only on demand. */
async function database(cfg: Config): Promise<void> {
  const data = `${cfg.home}/.local/share/devbox/pgdata`;
  if (!existsSync(`${data}/PG_VERSION`)) {
    await must(["initdb", "-D", data, "-U", "postgres", "--auth-local=trust", "--auth-host=scram-sha-256",
      "--pwfile=/dev/stdin"], { stdin: "postgres\n" });
  }
  if (!(await succeeds(["pg_ctl", "-D", data, "status"]))) {
    await must(["pg_ctl", "-D", data, "-l", `${data}/postgres.log`, "-o",
      `-p ${PG_PORT} -h 127.0.0.1 -k ''`, "-w", "start"]);
  }
}

async function prepare(cfg: Config): Promise<void> {
  const cwd = cfg.productMonoDir;
  const frontend = cfg.get("DEVBOX_FRONTEND_DIR") ?? `${cfg.codeDir}/aomi`;
  if (!existsSync(`${cwd}/.git`) || !existsSync(`${frontend}/.git`)) {
    die("stack requires both product-mono and aomi checkouts");
  }
  if (!existsSync(`${cwd}/.env.dev`)) {
    writeFileSync(`${cwd}/.env.dev`, envTemplate.replaceAll("/home/<user>", cfg.home), { flag: "wx", mode: 0o600 });
  }
  if (!have("aomi-dev")) await must(["python3", `${cwd}/.agents/skills/aomi-workflow/scripts/install`], { cwd });
  const list = await probe(["aomi-dev", "workspace", "list"], { cwd });
  const workspaces = list.ok && list.stdout ? JSON.parse(list.stdout) as Record<string, { name: string }> : {};
  if (!Object.values(workspaces).some((workspace) => workspace.name === "vm")) {
    await must(["aomi-dev", "workspace", "adopt", "vm", "--repos", "both", "--backend", cwd, "--frontend", frontend], { cwd });
  }
  await database(cfg);
}

export async function stack(cfg: Config, args: string[]): Promise<void> {
  if (args[0] === "-h" || args[0] === "--help") return say("usage: devbox stack");
  if (args.length) die("run devbox stack inside the target sandbox");
  if (!/^\d+$/.test(cfg.localPort) || Number(cfg.localPort) < 1 || Number(cfg.localPort) > 65535) {
    die("invalid DEVBOX_LOCAL_PORT");
  }
  await prepare(cfg);
  const cwd = cfg.productMonoDir;
  const env = readEnvFile(cfg.opTokenFile, (name) => process.env[name]);
  await must(["aomi-dev", "plan", "--mode", "full", "--app", "portal", "--backend-target", "local",
    "--database", "shared", "--expose", "local", "--port", `portal_edge=${cfg.localPort}`, "--llm", "env", "vm"], { cwd, env });
  await must(["devbox", "prime", "vm"], { cwd, env });
  await must(["aomi-dev", "up", "vm", "--no-verify"], { cwd, env });
  await must(["devbox", "warm", `http://localhost:${cfg.localPort}`], { cwd });
  await must(["aomi-dev", "verify", "vm"], { cwd, env });
  rmSync(`${cfg.home}/.config/devbox/stack-off`, { force: true });
  log(`Portal ready on port ${cfg.localPort}`);
}
