import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import setup from "../assets/skills.sh" with { type: "text" };
import { must } from "../core/proc";
import { say } from "../core/out";

interface Hook {
  type: string;
  command: string;
  timeout: number;
}
interface HookEntry {
  matcher?: string;
  hooks?: Partial<Hook>[];
}

/** Refresh memory on writes and skills at session start, as on the Mac. */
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

export async function sync(cfg: Config, args: string[]): Promise<void> {
  const usage = "usage: devbox sync [--status|--dry-run|--check]";
  if (args.includes("--help") || args.includes("-h")) return say(usage);
  const script = `${cfg.home}/.agents/bin/skills-sync`;
  if (args.length) {
    if (args.length !== 1 || !["--status", "--dry-run", "--check"].includes(args[0]!)) die(usage);
    await must(["python3", script, ...args]);
    return;
  }
  await must(["bash", "-c", setup]);
  hookSkillsSync(script, `${cfg.home}/.claude/settings.json`);
}
