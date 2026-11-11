import { realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { die } from "./errors";

// devbox travels as one file: `new` uploads it to the box it creates,
// `resume` refreshes the box's copy, and bootstrap installs it on PATH. From
// a checkout that file is built on the spot from src/; an installed copy is
// already that file and hands itself on unchanged.

// Line 2 is a shell command to sh and a string followed by a comment to
// JavaScript, so the one file starts under either.
const LAUNCHER = `#!/bin/sh
":" //; for b in "$(command -v bun)" "$HOME/.bun/bin/bun" /usr/local/bin/bun /home/user/.bun/bin/bun; do [ -x "$b" ] && exec "$b" "$0" "$@"; done; echo "devbox needs Bun (https://bun.sh)" >&2; exit 127
`;

const fromSource = import.meta.path.endsWith(".ts");

/** The file a user would run to get this devbox. */
export function selfPath(): string {
  if (fromSource) return resolve(dirname(import.meta.path), "../../bin/devbox");
  return realpathSync(Bun.main);
}

/** The repository root when running from a checkout, else undefined. */
export function checkoutRoot(): string | undefined {
  return fromSource ? resolve(dirname(import.meta.path), "../..") : undefined;
}

/** Build the single-file devbox at `out`. */
export async function buildSelf(out: string): Promise<void> {
  const root = checkoutRoot() ?? die("this devbox is already built; build from a checkout");
  const built = await Bun.build({ entrypoints: [join(root, "src/entry.ts")], target: "bun" });
  const [bundle] = built.outputs;
  if (!built.success || bundle === undefined) {
    die(`could not build devbox: ${built.logs.map(String).join("; ")}`);
  }
  writeFileSync(out, LAUNCHER + (await bundle.text()), { mode: 0o755 });
}

/**
 * A single-file devbox to copy to another host: this file when it is
 * already built, otherwise a fresh build in `scratch`.
 */
export async function selfArtifact(scratch: string): Promise<string> {
  if (!fromSource) return selfPath();
  const out = join(scratch, "devbox");
  await buildSelf(out);
  return out;
}
