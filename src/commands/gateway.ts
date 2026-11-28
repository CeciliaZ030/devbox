import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import setupScript from "../assets/gateway-setup.sh" with { type: "text" };
import { boat, boatError, createdId, listBoxes, waitHydrated, waitSetup, type Sandbox } from "../boat";
import { sshBox, sshOptions, tailnetHost, waitSsh } from "../box";
import { T3_PORT, type Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { hasContent, withTempDir } from "../core/files";
import { log, say, warn } from "../core/out";
import { run, shq } from "../core/proc";
import { devicesFor, tailnet } from "../tailscale";
import { writeTailscaleAuthkey } from "./new";
import { EXIT_NODE, lifetimeOf, validNode, vpnNode } from "./vpn";

// The T3 gateway is a small always-on Boat box that runs T3 Code as a
// boot-time service with T3 Connect on, so ChatGPT, Claude and phones reach
// Cecilia's T3 without either Mac being awake. It is an appliance like the
// exit node: no repos, no stack, no idle timer, no account secrets, made with
// --no-auto-stop. It reaches the dev boxes through T3 linked environments over
// the tailnet. A link only connects while it is used, so linked boxes keep
// their normal idle stop. This is the one deliberate exception to idle stop.

export const GATEWAY = "t3-gateway";
const SETUP_DIR = ".devbox-gateway";

/** Boxes the gateway never links: appliances and the snapshot builder. */
export function linkable(cfg: Config, boxes: Sandbox[], gateway: string): Sandbox[] {
  const skip = new Set([gateway, EXIT_NODE, vpnNode(cfg), `${cfg.golden}-build`, "devbox"]);
  return boxes.filter((box) => !skip.has(box.name) && !box.name.startsWith("archive-"));
}

const USAGE = `usage: devbox gateway setup|connect|link [<box>...] [--resume]|status [--node <box>]

  setup     controller: create or repair the always-on ${GATEWAY} box (small, no auto-stop, T3 service on boot)
  connect   sign the gateway's T3 Connect in to the T3 account (prints a sign-in URL and code)
  link      link dev boxes as T3 environments on the gateway (default: every running dev box;
            --resume also resumes stopped ones, which then idle-stop as usual)
  status    Boat lifetime, T3 service, T3 Connect endpoint and linked environments

--node <box> (or DEVBOX_GATEWAY_NODE) picks the gateway box; default ${GATEWAY}.
DEVBOX_GATEWAY_TYPE sets the size setup creates it with (default small).`;

const gatewayNode = (cfg: Config): string => cfg.get("DEVBOX_GATEWAY_NODE") ?? GATEWAY;

async function boatRecord(id: string): Promise<Record<string, unknown>> {
  const reply = await boat(["info", id]);
  const data = (reply.data ?? {}) as Record<string, unknown>;
  return (typeof data.sandbox === "object" && data.sandbox !== null ? data.sandbox : data) as Record<string, unknown>;
}

async function findBox(name: string): Promise<Sandbox | undefined> {
  return (await listBoxes() ?? die("cannot list Boat boxes")).find((box) => box.name === name);
}

async function createGateway(cfg: Config, node: string): Promise<string> {
  const api = await tailnet(cfg, "remove the old machine in the Tailscale admin console");
  if (devicesFor(await api.devices(), `${node}.${cfg.tsDomain}`).length) {
    die(`Tailscale still owns ${node}.${cfg.tsDomain} but Boat lists no such box; remove that machine in the admin console, then rerun devbox gateway setup`);
  }
  const type = cfg.get("DEVBOX_GATEWAY_TYPE") ?? "small";
  const id = await withTempDir(async (tmp) => {
    await writeTailscaleAuthkey(cfg, join(tmp, "ts-authkey"));
    writeFileSync(join(tmp, "name"), `${node}\n`);
    const publicKey = hasContent(`${cfg.sshKey}.pub`) ? readFileSync(`${cfg.sshKey}.pub`, "utf8").split("\n")[0] : "";
    writeFileSync(join(tmp, "controller.pub"), publicKey ? `${publicKey}\n` : "");
    writeFileSync(join(tmp, "setup.sh"), setupScript);
    log(`creating ${node} (${type}, no auto-stop, no account secrets)`);
    const created = await boat([
      "new", "--no-env", "--type", type, "--no-auto-stop", "--name", node,
      "--file", `${SETUP_DIR}/ts-authkey=${join(tmp, "ts-authkey")}`,
      "--file", `${SETUP_DIR}/name=${join(tmp, "name")}`,
      "--file", `${SETUP_DIR}/controller.pub=${join(tmp, "controller.pub")}`,
      "--setup-file", join(tmp, "setup.sh"),
    ]);
    if (!created.ok) die(`boat new failed: ${boatError(created)}`);
    return createdId(created) ?? die(`boat new printed no id: ${created.text}`);
  });
  log(`${node} is ${id}; waiting for its setup (Tailscale, T3 service)`);
  if (!(await waitSetup(id, 1200))) die(`setup failed on ${node} (${id}); read ~/${SETUP_DIR}/setup.log there (boat ssh ${id})`);
  return id;
}

/** The same idempotent script over the tailnet, refusing any other host. */
function repairCommand(cfg: Config, node: string): string {
  return `set -e; self=$(tailscale status --self --json | jq -r .Self.DNSName)
[ "$self" = ${shq(`${node}.${cfg.tsDomain}.`)} ] || { echo "refusing: this host is $self, not ${node}" >&2; exit 3; }
mkdir -p ~/${SETUP_DIR} && echo ${shq(node)} > ~/${SETUP_DIR}/name && cat > ~/${SETUP_DIR}/setup.sh
rc=0; bash ~/${SETUP_DIR}/setup.sh || rc=$?; tail -n 6 ~/${SETUP_DIR}/setup.log; exit $rc`;
}

async function setup(cfg: Config, node: string): Promise<void> {
  const found = await findBox(node);
  let id = found?.id;
  if (!id) {
    id = await createGateway(cfg, node);
  } else {
    if (found?.state === "stopped" || found?.state === "stopping") {
      log(`${node} (${id}) is ${found.state}; resuming it`);
      if (!(await boat(["resume", id])).ok) die(`boat resume ${id} failed`);
      await waitHydrated(id);
    }
    log(`${node} (${id}): repairing Tailscale and the T3 service over SSH`);
    await waitSsh(cfg, node, 600);
    const box = await withTempDir(async (tmp) => {
      writeFileSync(join(tmp, "setup.sh"), setupScript);
      return run(["ssh", ...sshOptions(cfg), `user@${tailnetHost(cfg, node)}`, `bash -c ${shq(repairCommand(cfg, node))}`], { stdin: { file: join(tmp, "setup.sh") } });
    });
    if (!box.ok) die(`the box step on ${node} failed (exit ${box.code})`);
  }
  const limit = lifetimeOf(await boatRecord(id));
  if (limit) {
    log(`${node}: Boat lifetime set (${limit}); turning auto-stop off`);
    if (!(await boat(["extend", id, "--no-auto-stop"])).ok) die(`could not turn off auto-stop; run boat extend ${id} --no-auto-stop`);
  }
  const api = await tailnet(cfg, "disable key expiry for the gateway in the Tailscale admin console");
  const device = devicesFor(await api.devices("all"), `${node}.${cfg.tsDomain}`)[0];
  if (device && device.keyExpiryDisabled !== true) {
    await api.disableKeyExpiry(device.id);
    log(`${node}: Tailscale key expiry turned off`);
  }
  log(`${node} ready; next: devbox gateway connect, then devbox gateway link`);
}

/** T3 Connect sign-in on the gateway. It prints a URL and code for Cecilia and waits for her. */
async function connect(cfg: Config, node: string): Promise<void> {
  await waitSsh(cfg, node, 120);
  const result = await sshBox(cfg, node, "t3 up --connect --no-lan --yes --headless");
  if (!result.ok) throw new Exit(result.code);
  await status(cfg, node);
}

/** Mint a one-time pairing code on `box` and link it from the gateway; the code travels on stdin. */
async function linkOne(cfg: Config, node: string, box: string): Promise<boolean> {
  const minted = await sshBox(cfg, box, "t3 auth pairing create --ttl 5m --json", { stdout: "pipe", stderr: "ignore" });
  let code: string | undefined;
  try {
    const parsed = JSON.parse(minted.stdout) as { credential?: unknown; token?: unknown };
    const value = parsed.credential ?? parsed.token;
    code = typeof value === "string" && value !== "" ? value : undefined;
  } catch { /* below */ }
  if (!code) { warn(`${box}: could not mint a T3 pairing code`); return false; }
  const url = `http://${tailnetHost(cfg, box)}:${T3_PORT}`;
  const linked = await sshBox(cfg, node,
    `IFS= read -r code; t3 environment link ${shq(url)} --pairing-code "$code" --access full-access >/dev/null`,
    { stdin: `${code}\n`, stdout: "ignore" });
  if (linked.ok) log(`${node}: linked ${box} (${url})`);
  else warn(`${node}: linking ${box} failed (exit ${linked.code})`);
  return linked.ok;
}

async function link(cfg: Config, node: string, args: string[]): Promise<void> {
  const resume = args.includes("--resume");
  const names = args.filter((arg) => !arg.startsWith("--"));
  const boxes = await listBoxes() ?? die("cannot list Boat boxes");
  const targets = names.length
    ? names.map((name) => boxes.find((box) => box.name === name) ?? die(`no box named ${name}`))
    : linkable(cfg, boxes, node);
  if (targets.some((box) => !linkable(cfg, [box], node).length)) die("the gateway links dev boxes only, not appliances or the snapshot builder");
  let failed = 0;
  for (const box of targets) {
    if (box.state === "stopped" || box.state === "stopping") {
      if (!resume) { warn(`${box.name} is stopped; rerun with --resume to link it`); continue; }
      log(`${box.name}: resuming for pairing; it idle-stops as usual afterwards`);
      const resumed = await run(["devbox", "resume", box.name]);
      if (!resumed.ok) { failed++; continue; }
    }
    if (!(await linkOne(cfg, node, box.name))) failed++;
  }
  await sshBox(cfg, node, "t3 environment list");
  if (failed) throw new Exit(1);
}

async function status(cfg: Config, node: string): Promise<void> {
  const found = await findBox(node);
  if (!found) die(`no ${node} box; run devbox gateway setup`);
  const record = await boatRecord(found.id);
  say(`box:       ${node} ${found.id} (${found.type}, ${found.state}); ${lifetimeOf(record) ? `lifetime ${lifetimeOf(record)}` : "no Boat TTL or auto-stop"}`);
  if (found.state !== "idle" && found.state !== "running") return;
  await sshBox(cfg, node, `
unit=$(systemctl --user list-unit-files --no-legend 't3*' | awk '{print $1}' | head -n1)
echo "service:   \${unit:-none} enabled=$(systemctl --user is-enabled "$unit" 2>/dev/null) active=$(systemctl --user is-active "$unit" 2>/dev/null) linger=$(loginctl show-user "$USER" -p Linger --value)"
echo "t3:        $(t3 --version) environment $(cat ~/.t3/userdata/environment-id 2>/dev/null)"
echo "connect:   $(t3 status --json | jq -c .connect)"
host=$(grep -ohE 'prod-[0-9a-f]{16}' ~/.t3/userdata/logs/relay-client.ndjson 2>/dev/null | tail -n1)
echo "endpoint:  \${host:+https://$host.t3coderelay.com/mcp}"
echo "links:"; t3 environment list | sed 's/^/  /'`);
}

export async function gateway(cfg: Config, args: string[]): Promise<void> {
  let node = gatewayNode(cfg);
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i] as string;
    if (word === "--node") node = args[++i] ?? die("--node needs a box name");
    else if (word.startsWith("--node=")) node = word.slice("--node=".length);
    else words.push(word);
  }
  if (!validNode(node)) die(`not a box name: '${node}'`);
  if (node === "devbox" || node === vpnNode(cfg) || node === `${cfg.golden}-build`) die(`'${node}' is reserved; the gateway is its own box`);
  const [sub, ...rest] = words;
  switch (sub) {
    case "setup": return setup(cfg, node);
    case "connect": return connect(cfg, node);
    case "link": return link(cfg, node, rest);
    case "status": return status(cfg, node);
    case undefined: case "-h": case "--help": case "help": return say(USAGE);
    default: die(`unknown gateway command: ${sub}\n${USAGE}`);
  }
}
