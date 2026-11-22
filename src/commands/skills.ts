import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { withTempDir } from "../core/files";
import { osName } from "../core/host";
import { log, say } from "../core/out";
import { have, must } from "../core/proc";
import { selfArtifact } from "../core/self";

// Every skill Claude Code, Codex and T3 Code see on the Mac comes from one
// home, ~/.agents (personal skills, repo snapshots, the skills-sync script).
// On the Mac this pushes that home to the VM and relinks there. On the VM it
// relinks ~/.claude/skills and ~/.codex/skills from the pushed home and hooks
// skills-sync into Claude's settings. T3 Code runs Claude and Codex, so it
// reads the same two directories. T3's own bundle (~/.claude/skills/synced)
// is left alone.

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const entries = (dir: string): number => {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith(".")).length;
  } catch {
    return 0;
  }
};

interface Hook {
  type: string;
  command: string;
  timeout: number;
}
interface HookEntry {
  matcher?: string;
  hooks?: Partial<Hook>[];
}

/** Relink after every SKILL.md write and at session start, as on the Mac. */
function hookSkillsSync(sync: string, settingsPath: string): void {
  const hook: Hook = { type: "command", command: `${sync} --hook`, timeout: 10 };
  const settings = (existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {}) as {
    hooks?: Record<string, HookEntry[]>;
  };
  const hooks = (settings.hooks ??= {});
  let changed = false;
  for (const [event, matcher] of [["SessionStart", undefined], ["PostToolUse", "Write|Edit|MultiEdit"]] as const) {
    const list = (hooks[event] ??= []);
    if (list.some((entry) => (entry.hooks ?? []).some((existing) => existing.command === hook.command))) continue;
    list.push(matcher === undefined ? { hooks: [hook] } : { matcher, hooks: [hook] });
    changed = true;
  }
  if (!changed) return;
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  say(`hooked skills-sync into ${settingsPath}`);
}

async function pushFromMac(cfg: Config, sync: string, dry: boolean): Promise<void> {
  if (!executable(sync)) die(`${sync} missing; it is the one place skills are resolved from`);
  if (!have("rsync")) die("rsync missing");
  const ssh = ["-o", "ConnectTimeout=15", "-o", "BatchMode=yes", ...(existsSync(cfg.sshKey) ? ["-i", cfg.sshKey] : [])];
  const transport = ["-e", `ssh ${ssh.join(" ")}`];
  const mirror = ["-az", "--delete", "--exclude", "*.old", "--exclude", "*.tmp", "--exclude", ".skills-sync.lock", ...(dry ? ["-n", "-v"] : [])];
  const target = cfg.sshTarget;
  log(`pushing ~/.agents/{skills,sources,bin/skills-sync} to ${target}`);
  await must(["ssh", ...ssh, target, "mkdir -p ~/.agents/skills ~/.agents/sources ~/.agents/bin"]);
  const remote = await must(["ssh", ...ssh, target, 'for f in "$HOME"/code/agent-skills/skills/*/SKILL.md; do [ -f "$f" ] && basename "$(dirname "$f")"; done; true'], { stdout: "pipe" });
  const local = `${cfg.home}/Code/agent-skills/skills`;
  const managed = new Set([...remote.stdout.split("\n"), ...(existsSync(local) ? readdirSync(local) : [])]);
  const filters = [...managed].filter(n => /^[\w.-]+$/.test(n)).flatMap(n => ["--exclude", `/${n}`]);
  await must(["rsync", ...mirror, ...filters, ...transport, `${cfg.home}/.agents/skills/`, `${target}:.agents/skills/`]);
  if (!remote.stdout && existsSync(local)) {
    await must(["rsync", "-az", ...(dry ? ["-n"] : []), ...transport, `${local}/`, `${target}:.agents/skills/`]);
  }
  await must(["rsync", ...mirror, ...transport, `${cfg.home}/.agents/sources/`, `${target}:.agents/sources/`]);
  if (!remote.stdout && !dry) await must(["rsync", "-azL", ...transport, sync, `${target}:.agents/bin/skills-sync`]);
  if (dry) return log("dry run: VM relink skipped");
  // The VM's installed devbox may be older than this one, so run this copy there.
  log("relinking on the VM");
  await withTempDir(async (tmp) => {
    await must(["rsync", "-az", ...transport, await selfArtifact(tmp), `${target}:.agents/bin/devbox-skills`]);
  });
  await must(["ssh", ...ssh, target, 'bash -lc "~/.agents/bin/devbox-skills skills"']);
}

export async function skills(cfg: Config, args: string[]): Promise<void> {
  let dry = false;
  for (const arg of args) {
    if (arg === "-n" || arg === "--dry-run") dry = true;
    else if (arg === "-h" || arg === "--help") {
      say("usage: devbox skills [--dry-run]");
      say("settings: DEVBOX_SSH_TARGET, DEVBOX_SSH_KEY");
      return;
    } else die(`unknown skills option: ${arg}`);
  }
  const sync = `${cfg.home}/.agents/bin/skills-sync`;
  if ((await osName()) === "Darwin") return pushFromMac(cfg, sync, dry);

  if (!executable(sync)) die(`${sync} missing; run 'devbox skills' on the Mac first`);
  if (dry) {
    await must(["python3", sync, "--dry-run"]);
    return;
  }
  await must(["python3", sync]);
  hookSkillsSync(sync, `${cfg.home}/.claude/settings.json`);
  log(`claude: ${entries(`${cfg.home}/.claude/skills`)} entries, codex: ${entries(`${cfg.home}/.codex/skills`)} entries`);
}
