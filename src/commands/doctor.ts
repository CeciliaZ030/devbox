import { existsSync, statSync } from "node:fs";
import { PG_MAJOR, PG_PORT, type Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { say } from "../core/out";
import { probe, succeeds } from "../core/proc";
import { checkAgents } from "./auth";
import { opWithToken } from "./op";

/** A bare probe has only T3. Check integrations once their configuration exists. */
export async function doctor(cfg: Config, args: string[]): Promise<void> {
  const usage = "usage: devbox doctor [--stack]";
  if (args[0] === "--help" || args[0] === "-h") return say(usage);
  if (args.length > 1 || (args.length && args[0] !== "--stack")) die(usage);
  let failed = false;
  function report(label: string, passed: boolean) {
    say(`  ${passed ? "ok  " : "FAIL"}  ${label}`);
    if (!passed) failed = true;
  }
  report("T3 ready with pairing required", await succeeds(["/usr/local/bin/ready"]));
  const sync = `${cfg.home}/.agents/bin/skills-sync`;
  if (existsSync(sync)) report("managed skills match GitHub", await succeeds(["python3", sync, "--check"]));
  if (existsSync(cfg.ghConfigDir)) {
    report("GitHub login", await succeeds(["gh", "auth", "status", "--hostname", "github.com"], {
      env: { GH_CONFIG_DIR: cfg.ghConfigDir, GH_TOKEN: undefined, GITHUB_TOKEN: undefined },
    }));
  }
  if (existsSync(cfg.opTokenFile)) {
    const file = statSync(cfg.opTokenFile);
    report("private 1Password token", file.uid === process.getuid?.() && (file.mode & 0o777) === 0o600);
    const listed = await opWithToken(cfg, ["vault", "list", "--format", "json"], { stdout: "pipe", stderr: "ignore" });
    let vaults;
    try { vaults = JSON.parse(listed.stdout); } catch {}
    report(`only ${cfg.opVault} is readable`, listed.ok && Array.isArray(vaults) && vaults.length === 1 && vaults[0]?.name === cfg.opVault);
  }
  await checkAgents(cfg);
  if (args[0] === "--stack") {
    report("git fetches product-mono", await succeeds(["git", "-C", cfg.productMonoDir, "ls-remote", "-q", "origin", "HEAD"]));
    report("Rust toolchain", await succeeds(["rustup", "show", "active-toolchain"], { cwd: cfg.productMonoDir }));
    const pg = await probe(["psql", "-h", "127.0.0.1", "-p", PG_PORT, "-U", "postgres", "-d", "postgres",
      "-tAc", "show server_version"], { env: { PGPASSWORD: "postgres" } });
    report(`PostgreSQL ${PG_MAJOR}`, pg.ok && pg.stdout.split(".")[0] === PG_MAJOR);
    report("aomi-dev stack", await succeeds(["aomi-dev", "verify", "vm"], { cwd: cfg.productMonoDir }));
  }
  if (failed) throw new Exit(1);
}
