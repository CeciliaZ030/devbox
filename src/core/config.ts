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
  productMonoUrl: string;
  frontendDir: string;
  frontendUrl: string;
  tsHostname: string;
  tsDomain: string;
  opTokenFile: string;
  opVault: string;
  /** op:// ref of the token a new box gets, or empty to copy this host's token file. */
  opTokenRef: string;
  tsAuthkeyRef: string;
  sshTarget: string;
  sshKey: string;
  portalPort: string;
  /** "local" serves the Portal on the box's loopback; "tailscale" publishes it per box. */
  expose: string;
  localPort: string;
  boxType: string;
  /** A box stops this many seconds after its last activity. */
  idleSeconds: string;
  idleSignals: string[];
  /** The lifetime a new box starts with, before its idle timer has run. */
  boxTtl: string;
  golden: string;
  /** The devbox branch the golden build box clones and bootstraps from. */
  goldenRef: string;
  branchPrefix: string;
  ghConfigDir: string;
  codexHome: string;
  t3Home: string;
}

export const DEFAULT_PRODUCT_MONO_URL = "https://github.com/aomi-labs/product-mono.git";
export const DEVBOX_REPO_URL = "https://github.com/CeciliaZ030/devbox";
export const PG_MAJOR = "17";
/** aomi-dev's shared database port (aomi_dev/database.py). */
export const PG_PORT = "54322";
export const BOOT_UNIT = "/etc/systemd/system/devbox-boot.service";
export const IDLE_UNIT = "/etc/systemd/system/devbox-idle.service";
export const IDLE_TIMER = "/etc/systemd/system/devbox-idle.timer";
export const INSTALLED = "/usr/local/bin/devbox";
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
  const idleSeconds = or("DEVBOX_IDLE_SECONDS", "7200");
  return {
    get,
    home,
    configFile,
    codeDir,
    productMonoDir: or("DEVBOX_PRODUCT_MONO_DIR", `${codeDir}/product-mono`),
    productMonoUrl: or("DEVBOX_PRODUCT_MONO_URL", DEFAULT_PRODUCT_MONO_URL),
    frontendDir: or("DEVBOX_FRONTEND_DIR", `${codeDir}/aomi`),
    frontendUrl: or("DEVBOX_FRONTEND_URL", "https://github.com/aomi-labs/aomi.git"),
    tsHostname: or("DEVBOX_TS_HOSTNAME", "devbox"),
    tsDomain: or("DEVBOX_TS_DOMAIN", "ratfish-drum.ts.net"),
    opTokenFile: or("DEVBOX_OP_TOKEN_FILE", `${home}/.config/devbox/op.env`),
    opVault: or("DEVBOX_OP_VAULT", "Aomi Dev"),
    opTokenRef: or("DEVBOX_OP_TOKEN_REF", ""),
    tsAuthkeyRef: or("DEVBOX_TS_AUTHKEY_REF", "op://Aomi Dev/Tailscale devbox auth key/credential"),
    sshTarget: or("DEVBOX_SSH_TARGET", "user@devbox.ratfish-drum.ts.net"),
    sshKey: or("DEVBOX_SSH_KEY", `${home}/.ssh/ascii_box_ed25519`),
    portalPort: or("DEVBOX_PORTAL_PORT", "3443"),
    expose: or("DEVBOX_EXPOSE", "local"),
    localPort: or("DEVBOX_LOCAL_PORT", "8078"),
    boxType: or("DEVBOX_TYPE", "large"),
    idleSeconds,
    idleSignals: or("DEVBOX_IDLE_SIGNALS", "t3 agent ssh").split(/\s+/).filter(Boolean),
    boxTtl: or("DEVBOX_TTL", idleSeconds),
    golden: or("DEVBOX_GOLDEN", "golden"),
    goldenRef: or("DEVBOX_GOLDEN_REF", "main"),
    branchPrefix: or("DEVBOX_BRANCH_PREFIX", "cecilia/claude"),
    ghConfigDir: or("GH_CONFIG_DIR", `${home}/.config/gh-devbox`),
    codexHome: or("CODEX_HOME", `${home}/.codex`),
    t3Home: or("T3CODE_HOME", `${home}/.t3`),
  };
}
