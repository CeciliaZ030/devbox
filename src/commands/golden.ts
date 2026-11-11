import { writeFileSync } from "node:fs";
import { join } from "node:path";
import setupScript from "../assets/golden-setup.sh" with { type: "text" };
import { boat, boatError, createdId, waitSetup } from "../boat";
import type { Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { withTempDir, writePrivate } from "../core/files";
import { log, say } from "../core/out";
import { have, must, run } from "../core/proc";
import { ghToken } from "./new";

/** Build the credential-free snapshot new boxes start from. */
export async function golden(cfg: Config, args: string[]): Promise<void> {
  let warm = false;
  for (const arg of args) {
    if (arg === "--warm") warm = true;
    else if (arg === "-h" || arg === "--help") {
      say("usage: devbox golden [--warm]");
      say(`Builds a fresh ${cfg.boxType} box with devbox bootstrap --golden, scrubs it, checks it, and saves it as snapshot '${cfg.golden}'.`);
      say("--warm also builds product-mono and the frontend once so the caches are hot.");
      return;
    } else die(`unknown golden option: ${arg}`);
  }
  if (!have("boat")) die("boat is not installed");
  const token = await ghToken(cfg);

  const id = await withTempDir(async (tmp) => {
    // The token is lent for the clones; `devbox scrub` removes it on the box.
    writePrivate(join(tmp, "gh-token"), `${token}\n`);
    writeFileSync(join(tmp, "setup.sh"), setupScript);
    writeFileSync(join(tmp, "ref"), `${cfg.goldenRef}\n`);
    if (warm) writeFileSync(join(tmp, "warm"), "");
    log(`creating the golden build box (${cfg.boxType}, no stored secrets)`);
    const created = await boat([
      "new", "--no-env", "--type", cfg.boxType, "--ttl", "10800", "--name", `${cfg.golden}-build`,
      "--file", `.devbox-golden/gh-token=${join(tmp, "gh-token")}`,
      "--file", `.devbox-golden/ref=${join(tmp, "ref")}`,
      ...(warm ? ["--file", `.devbox-golden/warm=${join(tmp, "warm")}`] : []),
      "--setup-file", join(tmp, "setup.sh"),
    ]);
    if (!created.ok) die(`boat new failed: ${boatError(created)}`);
    return createdId(created) ?? die(`boat new printed no id: ${created.text}`);
  });

  log(`build box ${id}; waiting for setup (this installs toolchains and clones both repositories)`);
  if (!(await waitSetup(id, 7200))) {
    await run(["boat", "ssh", id, "tail -40 ~/.devbox-golden/setup.log"], { stderr: "ignore" });
    die(`golden setup failed on ${id}; the box is left running for inspection`);
  }
  log("checking that nothing is signed in");
  if (!(await run(["boat", "ssh", id, 'bash -lc "~/code/devbox/bin/devbox doctor --golden"'])).ok) {
    die(`doctor --golden failed on ${id}; not saving a snapshot`);
  }
  log(`saving snapshot '${cfg.golden}'`);
  await must(["boat", "snapshot", id, cfg.golden]);
  log("stopping the build box");
  const stopped = await run(["boat", "stop", id, "--yes"], { stdout: "ignore" });
  if (!stopped.ok) throw new Exit(stopped.code);
  log(`golden done: boat new --from ${cfg.golden}`);
}
