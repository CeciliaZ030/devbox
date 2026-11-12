import { writeFileSync } from "node:fs";
import { join } from "node:path";
import primer from "../assets/prime.py" with { type: "text" };
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { withTempDir } from "../core/files";
import { say } from "../core/out";
import { capture, have, must } from "../core/proc";

/**
 * Warm the saved Vite frontend alone before the full stack starts. The
 * primer runs under aomi-dev so it owns a frontend resource grant.
 */
export async function prime(cfg: Config, args: string[]): Promise<void> {
  const workspace = args[0] || "vm";
  if (workspace === "-h" || workspace === "--help") {
    say("usage: devbox prime [workspace=vm]");
    return;
  }
  if (!have("aomi-dev")) die("aomi-dev is not installed");
  await withTempDir(async (tmp) => {
    const context = await capture(["aomi-dev", "context", workspace]);
    if (!context.ok) throw new Exit(context.code);
    writeFileSync(join(tmp, "context.json"), `${context.stdout}\n`);
    writeFileSync(join(tmp, "prime.py"), primer);
    await must([
      "aomi-dev", "exec", "--repo", "frontend", workspace, "--",
      "python3", join(tmp, "prime.py"), join(tmp, "context.json"), cfg.get("DEVBOX_WARM_BUDGET") ?? "900",
    ]);
  });
}
