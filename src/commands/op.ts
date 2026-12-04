import { existsSync } from "node:fs";
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { readEnvFile } from "../core/envfile";
import { have, run, type Result, type RunOptions } from "../core/proc";

/** The 1Password CLI, signed in with this host's service account token file. */
export function opWithToken(cfg: Config, args: string[], options: RunOptions = {}): Promise<Result> {
  if (!have("op")) die("op is not installed; run devbox bootstrap");
  if (!existsSync(cfg.opTokenFile)) die(`no 1Password token file at ${cfg.opTokenFile}`);
  const token = readEnvFile(cfg.opTokenFile, (name) => process.env[name]);
  return run(["op", ...args], { ...options, env: { ...token, ...options.env } });
}

/** The 1Password CLI as the person signed in on this host (the Mac's app or `op signin`), for writes the service account cannot make. */
export function opAsUser(args: string[], options: RunOptions = {}): Promise<Result> {
  if (!have("op")) die("op is not installed");
  return run(["op", ...args], { ...options, env: { OP_SERVICE_ACCOUNT_TOKEN: undefined, ...options.env } });
}

export async function op(cfg: Config, args: string[]): Promise<void> {
  const result = await opWithToken(cfg, args);
  if (!result.ok) throw new Exit(result.code);
}
