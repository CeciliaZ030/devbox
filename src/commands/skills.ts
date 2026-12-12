import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import setup from "../assets/skills.sh" with { type: "text" };
import { listBoxes } from "../boat";
import { sshBox } from "../box";
import { must } from "../core/proc";
import { log, say } from "../core/out";
import { fleetMembers, isController, isFeatureBox, useFleet } from "./fleet";
import { forward } from "./controller";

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
  if (args.includes("--help") || args.includes("-h")) {
    return say("usage: devbox sync [<feature>|--all] [--status|--dry-run|--check]");
  }
  const flags = args.filter(a => ["--status", "--dry-run", "--check"].includes(a));
  const targets = args.filter(a => !flags.includes(a));
  const target = targets[0];
  if (flags.length > 1 || targets.length > 1 || (target !== undefined && target !== "--all" && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(target))) {
    die("invalid sync arguments, see devbox sync --help");
  }
  const script = `${cfg.home}/.agents/bin/skills-sync`;
  if (!target) {
    if (flags.length) {
      await must(["python3", script, ...flags]);
      return;
    }
    await must(["bash", "-c", setup]);
    hookSkillsSync(script, `${cfg.home}/.claude/settings.json`);
    return;
  }
  if (!isController(cfg)) {
    if (isFeatureBox(cfg)) await useFleet(cfg);
    else await forward(cfg, ["sync", target, ...flags]);
  }
  const members = fleetMembers(cfg, await listBoxes() ?? die("cannot list Boat boxes"));
  const boxes = members.filter(box => target === "--all" || box.name === target);
  if (!boxes.length) die("no matching development box");
  const failed: string[] = [];
  for (const box of boxes) {
    if (["stopped", "stopping", "deleted", "failed", "error"].includes(box.state)) {
      if (target !== "--all") die(`${box.name} is ${box.state}`);
      log(`${box.name}: ${box.state}, skipped`);
      continue;
    }
    log(`sync ${box.name}`);
    const result = await sshBox(cfg, box.name, ["devbox", "sync", ...flags].join(" "));
    if (!result.ok) failed.push(box.name);
  }
  if (failed.length) die(`sync failed on ${failed.join(", ")}`);
}
