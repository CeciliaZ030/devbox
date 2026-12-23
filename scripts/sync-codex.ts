// Explicit, one-time repair from a working feature box. Never run from a timer.
import { hostname } from "node:os";
import { readFileSync } from "node:fs";
import { listBoxes } from "../src/boat";
import { sshBox } from "../src/box";
import { subscriptionCache } from "../src/commands/auth";
import { fleetMembers, isFeatureBox, useFleet } from "../src/commands/fleet";
import { loadConfig } from "../src/core/config";
import { run, shq, type Result } from "../src/core/proc";

const probe = `unset OPENAI_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN
cd "$HOME" && timeout 60 codex exec --ephemeral --skip-git-repo-check -s read-only 'Reply only OK. No tools.' </dev/null`;
const capture = { stdout: "pipe", stderr: "pipe" } as const;

export function diagnosis(result: Result) {
  if (result.ok) return "working";
  return /ERROR: (?:Not logged in\b|Your access token could not be refreshed(?: because your refresh token|\. Please log out and sign in again))/i.test(result.stderr)
    ? "login" : "unknown";
}

// The remote may predate this script. Keep the session off argv and disk until validated.
export const install = `import json, os, pathlib, sys, tempfile
home = pathlib.Path(os.environ.get("CODEX_HOME") or pathlib.Path.home()/".codex")
dest = home/"auth.json"
raw = sys.stdin.buffer.read()
def identity(data):
    auth = json.loads(data)
    if auth.get("auth_mode") != "chatgpt" or auth.get("OPENAI_API_KEY"):
        sys.exit("Not a ChatGPT session")
    return auth["tokens"]["account_id"]
account = identity(raw)
if not account or (dest.exists() and identity(dest.read_bytes()) != account):
    sys.exit("Account mismatch")
home.mkdir(mode=0o700, exist_ok=True)
with tempfile.NamedTemporaryFile(dir=home, delete=False) as f:
    try:
        f.write(raw)
        f.flush()
        os.replace(f.name, dest)
    finally:
        pathlib.Path(f.name).unlink(missing_ok=True)
`;

async function main(names: string[]) {
  const cfg = loadConfig();
  if (!isFeatureBox(cfg) || !names.length || names.some(n => !/^[a-z0-9][a-z0-9-]{0,39}$/.test(n) || n === hostname())) {
    throw Error("Run on a signed-in feature box: bun scripts/sync-codex.ts <peer> ...");
  }
  await useFleet(cfg);
  const members = fleetMembers(cfg, await listBoxes() ?? []);
  for (const n of names) {
    if (!members.some(b => b.name === n && !["stopped", "stopping", "deleted"].includes(b.state))) {
      throw Error(`${n}: expected an online fleet member`);
    }
  }
  const path = cfg.codexHome + "/auth.json";
  if (!subscriptionCache(readFileSync(path, "utf8")) ||
      !(await run(["bash", "-c", probe], { ...capture, env: { CODEX_HOME: cfg.codexHome } })).ok) {
    throw Error("Source needs a working Codex subscription");
  }
  const session = readFileSync(path, "utf8");
  if (!subscriptionCache(session)) throw Error("Source session changed");
  for (const name of new Set(names)) {
    const guard = `test "$(hostname)" = ${shq(name)} || exit 90; `;
    const check = async () => diagnosis(await sshBox(cfg, name, guard + probe, capture));
    const status = await check();
    if (status === "working") { console.log(name, "already working"); continue; }
    if (status === "login") {
      const result = await sshBox(cfg, name, guard + "python3 -c " + shq(install), { ...capture, stdin: session });
      if (result.ok && await check() === "working") { console.log(name, "repaired and verified"); continue; }
    }
    console.error(name, status === "login" ? "repair or verification failed" : "probe failed, login untouched");
    process.exitCode = 1;
  }
}
if (import.meta.main) await main(process.argv.slice(2));
