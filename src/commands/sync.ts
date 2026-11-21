import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import applySync from "../assets/sync.py" with { type: "text" };
import { sshBox } from "../box";
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { withTempDir } from "../core/files";
import { log, say } from "../core/out";
import { shq } from "../core/proc";
import { selfArtifact } from "../core/self";

export interface Selection { skills: boolean; env: boolean; names: string[]; paths: string[]; }
interface PayloadFile { path: string; data: string; executable: boolean; }
export interface Payload { version: 1; skills: string[]; files: PayloadFile[]; }
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const excluded = new Set([".git", "node_modules", "__pycache__", ".DS_Store"]);

function boxName(name: string, destination = true): string {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) die("sync target/source must be a box name (lowercase, digits and hyphens)");
  if (destination && name === "devbox") die("'devbox' is the original VM; sync leaves it alone");
  return name;
}

export function parseSelection(args: string[]): { selection: Selection; dry: boolean; from?: string; target?: string } {
  const selection: Selection = { skills: false, env: false, names: [], paths: [] };
  let dry = false, from: string | undefined, target: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = (): string => {
      const next = args[++i];
      if (!next || next.startsWith("--")) die(`${arg} needs a value`);
      return next;
    };
    if (arg === "--skills") selection.skills = true;
    else if (arg === "--env") selection.env = true;
    else if (arg === "--skill") selection.names.push(value());
    else if (arg === "--skill-path") selection.paths.push(resolve(value()));
    else if (arg === "--from") from = boxName(value(), false);
    else if (arg === "--dry-run" || arg === "-n") dry = true;
    else if (arg.startsWith("-")) die(`unknown sync option: ${arg}`);
    else if (target) die("sync accepts one destination box");
    else target = boxName(arg);
  }
  if (!selection.skills && !selection.env && !selection.names.length && !selection.paths.length) {
    selection.skills = selection.env = true;
  }
  return { selection, dry, from, target };
}

/** Snapshot actual skill contents, including symlinked repo/installed skills. */
export function collect(cfg: Config, selection: Selection): Payload {
  const payload: Payload = { version: 1, skills: [], files: [] };
  const roots = [`${cfg.codexHome}/skills`, `${cfg.home}/.claude/skills`, `${cfg.home}/.agents/skills`];
  const candidates = new Map<string, string>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).sort()) {
      if (!namePattern.test(name) || name === "synced" || !existsSync(join(root, name, "SKILL.md"))) continue;
      if (!candidates.has(name)) candidates.set(name, join(root, name));
    }
  }
  const chosen = new Map<string, string>();
  if (selection.skills) for (const [name, path] of candidates) chosen.set(name, path);
  for (const name of selection.names) {
    const path = candidates.get(name) ?? die(`skill '${name}' not found; use --skill-path for a checkout`);
    chosen.set(name, path);
  }
  for (const path of selection.paths) {
    const name = basename(path);
    if (!namePattern.test(name) || !existsSync(join(path, "SKILL.md"))) die(`${path} is not a skill directory`);
    chosen.set(name, path);
  }
  function add(path: string, dest: string, ancestors = new Set<string>()): void {
    const actual = realpathSync(path);
    if (ancestors.has(actual)) die(`symlink cycle in ${path}`);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      const chain = new Set([...ancestors, actual]);
      for (const child of readdirSync(path).sort()) {
        if (!excluded.has(child) && !child.endsWith(".pyc")) add(join(path, child), `${dest}/${child}`, chain);
      }
    } else if (stat.isFile()) {
      payload.files.push({ path: dest, data: readFileSync(path).toString("base64"), executable: Boolean(stat.mode & 0o111) });
    } else die(`unsupported skill file: ${path}`);
  }
  for (const [name, path] of chosen) {
    payload.skills.push(name);
    add(path, `skills/${name}`);
  }
  if (selection.env) {
    const manifest = join(cfg.home, ".config/1password-terminal/api-keys.env");
    if (existsSync(manifest)) {
      const data = readFileSync(manifest);
      const entry = /^[A-Z_][A-Z0-9_]*=op:\/\/[A-Za-z0-9_. -]+(?:\/[A-Za-z0-9_. -]+){2,3}$/;
      if (data.toString("utf8").split(/\r?\n/).some(line => line !== "" && !entry.test(line))) {
        die("api-keys.env must contain only NAME=op:// references");
      }
      payload.files.push({ path: "terminal/api-keys.env", data: data.toString("base64"), executable: false });
    }
    for (const [root, prefix] of [[cfg.productMonoDir, "product-mono"], [cfg.frontendDir, "aomi"]] as const) {
      for (const rel of [".env", ".env.local", ".env.dev", ".env.development", ".env.development.local",
        ...(prefix === "aomi" ? ["apps/portal/.env.local", "apps/portal/.env.development.local"] : [])]) {
        const path = join(root, rel);
        if (existsSync(path)) add(path, `env/${prefix}/${rel}`);
      }
    }
  }
  if (!payload.files.length) die("nothing to sync: no selected skills or environment files found");
  return payload;
}

// Internal command: stdout is only the payload, allowing a controller to relay
// A -> B without installing management credentials or SSH keys on A.
export async function syncExport(cfg: Config, args: string[]): Promise<void> {
  const { selection } = parseSelection(args);
  await Bun.write(Bun.stdout, JSON.stringify(collect(cfg, selection)));
}

export async function sync(cfg: Config, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    say("usage: devbox sync <box> [--from <box>] [--skills | --skill <name> | --skill-path <dir>] [--env] [--dry-run]");
    say("Default: visible skills, development env files, and terminal API key references. No restart. Overwrites are backed up.");
    return;
  }
  const { selection, dry, from, target } = parseSelection(args);
  if (!target) die("usage: devbox sync <box> [--from <box>] [--skill <name>] [--env] [--dry-run]");
  if (from === target || (!from && target === cfg.tsHostname)) die("sync source and destination must differ");
  let payload: string;
  if (from) {
    // Explicit paths belong to the source host; do not resolve them on the controller.
    if (selection.paths.length) die("--skill-path is local only; use --skill with --from");
    payload = await withTempDir(async (tmp) => {
      const exportArgs = [
        ...(selection.skills ? ["--skills"] : []), ...(selection.env ? ["--env"] : []),
        ...selection.names.flatMap(name => ["--skill", name]),
      ];
      const result = await sshBox(cfg, from,
        `set -eu; d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; cat > "$d/devbox"; chmod 700 "$d/devbox"; "$d/devbox" sync-export ${exportArgs.map(shq).join(" ")}`,
        { stdin: { file: await selfArtifact(tmp) }, stdout: "pipe" });
      if (!result.ok) die(`cannot read sync source ${from}; check SSH access from this controller`);
      // Reject shell banners or a broken exporter before contacting the destination.
      JSON.parse(result.stdout);
      return result.stdout;
    });
  } else payload = JSON.stringify(collect(cfg, selection));
  log(`${dry ? "previewing" : "syncing"} ${from ?? "local files"} -> ${target}`);
  const result = await sshBox(cfg, target, `python3 -c ${shq(applySync)} ${shq(target)} ${dry ? "dry" : "apply"}`,
    { stdin: payload });
  if (!result.ok) {
    if (result.code === 255) die(`SSH to ${target} failed; use a controller with access: devbox sync ${target} --from <source-box>`);
    throw new Exit(result.code);
  }
}
