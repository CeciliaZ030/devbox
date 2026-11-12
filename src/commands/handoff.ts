import { existsSync } from "node:fs";
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { isDir } from "../core/files";
import { osName, shortHostName } from "../core/host";
import { log, say } from "../core/out";
import { capture, must, probe, run } from "../core/proc";

// handoff commits work in progress and pushes every cecilia/* checkout under
// the code roots, so another host can pick the work up. Anything it will not
// push by itself is a REPORT line, and any REPORT line makes it exit 1.

const git = (dir: string, ...args: string[]) => probe(["git", "-C", dir, ...args]);

/**
 * A .git directory marks a main checkout and a .git file marks a linked
 * worktree or a submodule. Depth 4 reaches <root>/.worktrees/<ws>/<repo>.
 */
async function checkouts(roots: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const root of roots) {
    if (!isDir(root)) continue;
    const listed = await probe([
      "find", root, "-maxdepth", "4",
      "(", "-name", "node_modules", "-o", "-name", "target", "-o", "-name", ".state", ")", "-prune",
      "-o", "-name", ".git", "-print",
    ]);
    for (const path of listed.stdout.split("\n")) {
      if (path !== "") found.add(path.replace(/\/\.git$/, ""));
    }
  }
  if (found.size === 0) return [];
  // sort(1) orders by the host's locale, which is the order users have seen.
  const sorted = await capture(["sort", "-u"], { stdin: `${[...found].join("\n")}\n` });
  return sorted.ok ? sorted.stdout.split("\n") : [...found].sort();
}

/** Submodules with changes or commits on no remote, which a parent push would leave behind. */
async function unpushedSubmodules(dir: string): Promise<string> {
  if (!existsSync(`${dir}/.gitmodules`)) return "";
  const listed = await git(
    dir, "submodule", "foreach", "--quiet", "--recursive",
    'if [ -n "$(git status --porcelain)" ] || [ "$(git rev-list --count HEAD --not --remotes)" -gt 0 ]; then echo "$displaypath"; fi',
  );
  return listed.stdout.split("\n").filter(Boolean).join(",");
}

async function operationInProgress(dir: string): Promise<boolean> {
  const gitDir = (await git(dir, "rev-parse", "--absolute-git-dir")).stdout;
  return ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"].some((name) =>
    existsSync(`${gitDir}/${name}`),
  );
}

export async function handoff(cfg: Config, args: string[]): Promise<void> {
  let dry = false;
  for (const arg of args) {
    if (arg === "-n" || arg === "--dry-run") dry = true;
    else if (arg === "-h" || arg === "--help") {
      say("usage: devbox handoff [--dry-run]");
      say("roots: DEVBOX_ROOTS (colon-separated)");
      return;
    } else die(`unknown handoff option: ${arg}`);
  }

  const code = (await osName()) === "Darwin" ? `${cfg.home}/Code` : `${cfg.home}/code`;
  const roots = cfg.get("DEVBOX_ROOTS") ?? `${code}:${code}/.worktrees`;
  const host = await shortHostName();
  if (dry) log("dry run: nothing is committed or pushed");
  log(`scanning ${roots}`);

  let pushed = 0;
  let clean = 0;
  let attention = 0;
  const report = (line: string): void => {
    say(`  REPORT  ${line}`);
    attention++;
  };

  for (const dir of await checkouts(roots.split(":"))) {
    // Submodules are checked through their parent checkout below.
    if ((await git(dir, "rev-parse", "--show-superproject-working-tree")).stdout !== "") continue;
    if (!(await git(dir, "rev-parse", "--git-dir")).ok) continue;

    const submodules = await unpushedSubmodules(dir);
    if (submodules !== "") {
      report(`${dir}: submodule work not pushed in ${submodules}`);
      continue;
    }

    const dirty = (await git(dir, "status", "--porcelain")).stdout.split("\n").filter(Boolean).length;
    const branch = (await git(dir, "symbolic-ref", "--short", "-q", "HEAD")).stdout;
    const upstream = (await git(dir, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")).stdout;
    // Publication is measured against origin/<branch>, the ref the push
    // targets. Without that ref, or on a detached HEAD, any commit that no
    // remote ref contains counts as unpushed. Refs are as of the last fetch:
    // a stale ref only turns into a no-op or a rejected push, both handled.
    const tracked = branch !== "" && (await git(dir, "rev-parse", "-q", "--verify", `refs/remotes/origin/${branch}`)).ok;
    const counted = tracked
      ? await git(dir, "rev-list", "--count", `refs/remotes/origin/${branch}..HEAD`)
      : await git(dir, "rev-list", "--count", "HEAD", "--not", "--remotes");
    const ahead = counted.ok ? Number(counted.stdout) : 0;
    const state = `${dirty} changed, ${ahead} unpushed`;

    if (await operationInProgress(dir)) {
      report(`${dir}: ${branch || "detached HEAD"} has a merge, rebase or revert in progress, ${state}`);
      continue;
    }
    if (dirty === 0 && ahead === 0) {
      clean++;
      continue;
    }
    if (branch === "") {
      report(`${dir}: detached HEAD, ${state}`);
      continue;
    }
    if (!branch.startsWith("cecilia/")) {
      report(`${dir}: ${branch} is not a cecilia/* branch, ${state}`);
      continue;
    }
    if (!(await git(dir, "remote", "get-url", "origin")).ok) {
      report(`${dir}: ${branch} has no origin remote, ${state}`);
      continue;
    }

    if (dry) {
      say(`  WOULD   ${dir}: ${branch}, ${state} ->${dirty > 0 ? " commit WIP," : ""} push${upstream === "" ? " -u origin" : ""}`);
      pushed++;
      continue;
    }

    if (dirty > 0) {
      // --no-verify: a WIP safety commit must not be blocked by lint hooks.
      await must(["git", "-C", dir, "add", "-A"]);
      const committed = await run(["git", "-C", dir, "commit", "-q", "--no-verify", "-m", `wip: devbox handoff from ${host}`]);
      if (!committed.ok) {
        report(`${dir}: ${branch}, WIP commit failed`);
        continue;
      }
    }
    // Push to the same-named branch on origin, whatever the upstream is.
    // Plain push only, so a diverged remote is rejected and reported.
    const push = ["git", "-C", dir, "push", "-q", ...(upstream === "" ? ["--set-upstream"] : []), "origin", branch];
    if ((await run(push, { stdin: "ignore" })).ok) {
      say(`  PUSHED  ${dir}: ${branch}`);
      pushed++;
    } else {
      report(`${dir}: ${branch} push rejected (diverged?); resolve by hand`);
    }
  }

  say();
  log(`${pushed} ${dry ? "would push" : "pushed"}, ${attention} need attention, ${clean} clean`);
  if (attention > 0) throw new Exit(1);
}
