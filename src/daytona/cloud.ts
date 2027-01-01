import archiveReader from "../assets/archive.py" with { type: "text" };
import archiveAgent from "../../scripts/daytona/archive-agent" with { type: "text" };
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { die } from "../core/errors";
import { say } from "../core/out";
import { run } from "../core/proc";
import { DaytonaLifecycle, type Sandbox } from "./lifecycle";

export const cloudUsage = `Cloud runner (DAYTONA_API_KEY):
  devbox list
  devbox new <name> --request-id <id> [--repo aomi|product-mono --ref <branch>]
  devbox stop|resume <name|id>
  devbox done|down <name|id> --yes`;

type Verb = "list" | "new" | "resume" | "stop" | "done";
type Exec = (id: string, ...args: string[]) => Promise<string | void>;
type Settings = { image?: string; timeoutSeconds?: number; enrollProgram?: string };

function managed(box: Sandbox): Sandbox {
  if (!box.managed) die("Sandbox is not managed by devbox");
  return box;
}

// T3, credential enrollment and the upstream environment link are separate checks.
const pending = "running; enrollment and T3 link not verified";
const initialize = 'd="$HOME/.config/devbox"; mkdir -p "$d"; ' +
  'if [ ! -f "$d/initialized" ]; then touch "$d/stack-off"; touch "$d/initialized"; fi';
// running precedes the T3 listener. Retry only the read-only probe, never setup.
const probe = 'for i in 1 2 3 4 5 6 7 8 9 10; do /usr/local/bin/ready 2>/dev/null && exit 0; sleep 2; done; exec /usr/local/bin/ready';
// Bootstrap older images too. Never deliver credentials through sandbox exec.
const archiveScope = `d="$HOME/.config/devbox"
if [ ! -e "$d/archive-scope" ]; then
  echo "Archive not enrolled: select archive-agent install --only-thread THREAD or --all" >&2
  exit 0
fi`;
const installArchive = `${archiveScope}
  mkdir -p "$HOME/.local/bin"
  tmp=$(mktemp "$HOME/.local/bin/archive-agent.XXXXXX")
  cat > "$tmp" <<'ARCHIVE_READER'
${archiveReader}
ARCHIVE_READER
  mv "$tmp" "$HOME/.local/bin/archive-reader.py"
  tmp=$(mktemp "$HOME/.local/bin/archive-agent.XXXXXX")
  cat > "$tmp" <<'ARCHIVE_AGENT'
${archiveAgent}
ARCHIVE_AGENT
  chmod 700 "$tmp"
  mv "$tmp" "$HOME/.local/bin/archive-agent"
  exec "$HOME/.local/bin/archive-agent" install`;
const finalArchive = `${archiveScope}
exec "$HOME/.local/bin/archive-agent" checkpoint`;
const tailscaleLogout = "tailscale --socket=/home/user/.local/state/devbox/tailscale/tailscaled.sock logout || true";
const stackOff = '[ -f "$HOME/.config/devbox/stack-off" ]';

// Record both steps before running either. A failed step remains pending even
// when the next resume finds a running sandbox. Paused jobs keep their stack.
const restore = `d="$HOME/.config/devbox"
mkdir -p "$d"
if [ "$1" != running ]; then
  if [ "$1" = stopped ] && [ ! -f "$d/stack-off" ]; then touch "$d/stack-pending"; fi
  if [ -f "$d/enrollment/complete" ]; then touch "$d/sync-pending"; fi
fi
if [ -f "$d/sync-pending" ]; then
  devbox sync
  rm -f "$d/sync-pending"
fi
if [ -f "$d/stack-pending" ]; then
  if [ ! -f "$d/stack-off" ]; then devbox stack; fi
  rm -f "$d/stack-pending"
fi`;

// A durable per-box claim prevents concurrent or uncertain retries from
// overwriting refreshed credentials. Leave an incomplete claim for inspection.
const claim = 'cd "$HOME/.config/devbox"; if [ -f enrollment/complete ]; then echo enrolled; ' +
  'elif mkdir enrollment 2>/dev/null; then echo claimed; else echo pending; fi';
const complete = 'touch "$HOME/.config/devbox/enrollment/complete"';
const cliEnv = {
  DAYTONA_V2_API_URL: "https://api.daytona.com",
  DAYTONA_PROFILE: undefined, DAYTONA_PROJECT: undefined, DAYTONA_ORG: undefined,
};

async function enroll(exec: Exec, id: string, program: string) {
  const state = await exec(id, "sh", "-ec", claim);
  if (state === "enrolled") return;
  if (state !== "claimed") die(`Check incomplete enrollment for sandbox ${id} before retrying`);
  const result = await run([program, id], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", timeoutMs: 300_000, env: cliEnv,
  });
  if (!result.ok) die(`Enrollment failed for sandbox ${id}. Check the runner and staged inputs`);
  await exec(id, "sh", "-ec", complete);
}

export async function executeCloud(api: DaytonaLifecycle, exec: Exec, verb: Verb, args: string[], settings: Settings) {
  if (verb === "list") {
    if (args.length) die(cloudUsage);
    return (await api.list()).filter(b => b.managed).map(b => [b.id, b.name, b.status].join("\t")).join("\n");
  }
  if (verb === "new") {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      "request-id": { type: "string" }, repo: { type: "string" }, ref: { type: "string" },
    } });
    const [name] = positionals;
    const { repo, ref, "request-id": requestId } = values;
    if (positionals.length !== 1 || !name || !requestId) die(cloudUsage);
    if ((repo !== undefined || ref !== undefined) &&
        (!repo || !["aomi", "product-mono"].includes(repo) || !ref || ref.startsWith("-"))) die(cloudUsage);
    const program = settings.enrollProgram;
    if (program && !isAbsolute(program)) die("DEVBOX_ENROLL_PROGRAM must be an absolute path");
    if (repo && !program) die("Set DEVBOX_ENROLL_PROGRAM before requesting a private checkout");
    const image = settings.image ?? die("Set DEVBOX_DAYTONA_IMAGE to the workspace image");
    const same = (await api.list()).filter(b => b.name === name && b.status !== "deleted");
    if (same.length > 1 || same.some(b => !b.managed || b.requestId !== requestId)) die("Sandbox name in use");
    const created = await api.create({ name, requestId, image, waitEnrollment: !!program, timeoutSeconds: settings.timeoutSeconds ?? 3600 });
    const box = managed(await api.wait(created.id, "running"));
    if (box.requestId !== requestId || box.name !== name) die("Unexpected created workspace");
    // A retry against a legacy workspace must never broaden its scope.
    const defaults = !same.length && program
      ? '; if [ ! -e "$d/archive-scope" ]; then echo all > "$d/archive-scope"; fi' : "";
    await exec(box.id, "sh", "-ec", initialize + defaults);
    if (program) await enroll(exec, box.id, program);
    if (repo && ref) await exec(box.id, "/usr/local/bin/checkout", repo, ref);
    await exec(box.id, "sh", "-ec", probe);
    await exec(box.id, "sh", "-ec", installArchive);
    return [box.id, name, program ? "running; enrollment completed, T3 link not verified" : pending].join("\t");
  }

  const [target] = args;
  if (!target || target.startsWith("-") || (verb === "done" ? args.length !== 2 || args[1] !== "--yes" : args.length !== 1)) {
    die(cloudUsage);
  }
  const matches = (await api.list()).filter(b => b.status !== "deleted" && (b.name === target || b.id === target));
  if (matches.length !== 1) die("Expected exactly one sandbox ID or name");
  const { id } = managed(matches[0]!);
  const box = managed(await api.get(id));
  if (target !== id && box.name !== target) die("Sandbox name changed");
  if (verb === "resume") {
    if (box.status !== "running") {
      await api.resume(id);
      managed(await api.wait(id, "running"));
    }
    await exec(id, "sh", "-ec", restore, "restore", box.status);
    await exec(id, "sh", "-ec", probe);
    await exec(id, "sh", "-ec", installArchive);
    return id + "\t" + pending;
  }
  if (verb === "stop" && box.status === "stopped") return id + "\tstopped";
  if (box.status !== "running") die("Resume this workspace before checking active work");
  await exec(id, "devbox", "check-active");
  if (verb === "stop") {
    await exec(id, "sh", "-ec", finalArchive);
    await exec(id, "sh", "-ec", stackOff + " || aomi-dev down vm");
    await api.stop(id);
    await api.wait(id, "stopped");
    return id + "\tstopped";
  }
  await exec(id, "devbox", "handoff");
  await exec(id, "devbox", "check-active");
  await exec(id, "sh", "-ec", finalArchive);
  await exec(id, "sh", "-ec", tailscaleLogout).catch(() => {});
  await api.done(id);
  await api.wait(id, "deleted");
  return id + "\tdeleted";
}

export function cloud(verb: Verb) {
  return async (_cfg: unknown, args: string[]) => {
    if (args.includes("--help") || args.includes("-h")) return say(cloudUsage);
    const key = process.env.DAYTONA_API_KEY || die("Set DAYTONA_API_KEY on the cloud runner");
    const api = new DaytonaLifecycle(key, fetch);
    const exec: Exec = async (id, ...command) => {
      const result = await run(["daytona", "sandbox", "exec", id, "--", ...command], {
        stdin: "ignore", env: { ...cliEnv, DAYTONA_API_KEY: key },
        stdout: command[2] === claim ? "pipe" : "inherit",
      });
      if (!result.ok) die(`Sandbox ${id} failed: ${command[0]} ${command[1] ?? ""}`);
      return result.stdout;
    };
    try {
      say(await executeCloud(api, exec, verb, args, {
        image: process.env.DEVBOX_DAYTONA_IMAGE,
        enrollProgram: process.env.DEVBOX_ENROLL_PROGRAM,
        timeoutSeconds: Number(process.env.DEVBOX_DAYTONA_TIMEOUT_SECONDS ?? 3600),
      }));
    } catch (error) {
      die(error instanceof Error ? error.message : "Daytona request failed");
    }
  };
}
