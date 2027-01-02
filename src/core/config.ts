import { existsSync, readFileSync } from "node:fs";
import { die } from "./errors";
import { parseEnv } from "./envfile";
import { warn } from "./out";

/** Settings a user can change, each from DEVBOX_<NAME> in the config file or the environment. */
export interface Config {
  /** Any variable, config file first, then the environment. Empty counts as unset. */
  get(name: string): string | undefined;
  home: string;
  configFile: string;
  codeDir: string;
  productMonoDir: string;
  opTokenFile: string;
  opVault: string;
  localPort: string;
  ghConfigDir: string;
  codexHome: string;
  t3Home: string;
}

export const PG_MAJOR = "17";
/** aomi-dev's shared database port (aomi_dev/database.py). */
export const PG_PORT = "54322";
export const T3_PORT = "3773";

export function loadConfig(environment: Record<string, string | undefined> = process.env): Config {
  const home = environment.HOME || die("HOME is not set");
  const configFile = environment.DEVBOX_CONFIG || `${home}/.config/devbox/env`;
  let fromFile: Record<string, string> = {};
  if (existsSync(configFile)) {
    const parsed = parseEnv(readFileSync(configFile, "utf8"), (name) => environment[name], configFile);
    fromFile = parsed.values;
    for (const problem of parsed.problems) warn(problem);
    // What the file exports, and what it changes of the environment it was
    // given, reaches the commands devbox runs, as when a shell sourced it.
    for (const [name, value] of Object.entries(fromFile)) {
      if (parsed.exported.has(name) || name in environment) environment[name] = value;
    }
  }
  // The config file is read after the environment, so it wins, as it did
  // when the file was sourced by the shell.
  const get = (name: string): string | undefined => (name in fromFile ? fromFile[name] : environment[name]) || undefined;
  const or = (name: string, fallback: string): string => get(name) ?? fallback;

  const codeDir = or("DEVBOX_CODE_DIR", `${home}/code`);
  return {
    get,
    home,
    configFile,
    codeDir,
    productMonoDir: or("DEVBOX_PRODUCT_MONO_DIR", `${codeDir}/product-mono`),
    opTokenFile: or("DEVBOX_OP_TOKEN_FILE", `${home}/.config/devbox/op.env`),
    opVault: or("DEVBOX_OP_VAULT", "Routine"),
    localPort: or("DEVBOX_LOCAL_PORT", "8078"),
    ghConfigDir: or("GH_CONFIG_DIR", `${home}/.config/gh-devbox`),
    codexHome: or("CODEX_HOME", `${home}/.codex`),
    t3Home: or("T3CODE_HOME", `${home}/.t3`),
  };
}
