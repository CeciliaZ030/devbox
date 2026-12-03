import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { osName } from "../core/host";
import { log, say } from "../core/out";
import { must } from "../core/proc";

// On a box: relink ~/.claude/skills and ~/.codex/skills through
// skills-sync (from the agent-skills checkout) and hook it into Claude's
// settings. T3 Code runs Claude and Codex, so it reads the same two
// directories. T3's own bundle (~/.claude/skills/synced) is left alone.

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

export async function skills(cfg: Config, args: string[]): Promise<void> {
  let dry = false;
  for (const arg of args) {
    if (arg === "-n" || arg === "--dry-run") dry = true;
    else if (arg === "-h" || arg === "--help") {
      say("usage: devbox skills [--dry-run]   (on a box: relink skills and hook skills-sync)");
      return;
    } else die(`unknown skills option: ${arg}`);
  }
  const sync = `${cfg.home}/.agents/bin/skills-sync`;
  if ((await osName()) === "Darwin") die("on the Mac, skills-sync keeps skills linked; devbox skills runs on a box");
  if (!executable(sync)) die(`${sync} missing; clone agent-skills and run its bin/skills-sync`);
  if (dry) {
    await must(["python3", sync, "--dry-run"]);
    return;
  }
  await must(["python3", sync]);
  hookSkillsSync(sync, `${cfg.home}/.claude/settings.json`);
  log(`claude: ${entries(`${cfg.home}/.claude/skills`)} entries, codex: ${entries(`${cfg.home}/.codex/skills`)} entries`);
}
