import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import setupScript from "../assets/vpn-setup.sh" with { type: "text" };
import { boat, boatError, boxIdByName, createdId, listBoxes, waitHydrated, waitSetup } from "../boat";
import { sshOptions, waitSsh } from "../box";
import type { Config } from "../core/config";
import { die, Exit, Fail } from "../core/errors";
import { hasContent, withTempDir } from "../core/files";
import { osName } from "../core/host";
import { log, say, warn } from "../core/out";
import { have, pause, probe, run, shq } from "../core/proc";
import { devicesFor, tailnet, type Device } from "../tailscale";
import { writeTailscaleAuthkey } from "./new";

/** Where the appliance keeps its setup script, log and join files, under /home/user. */
const SETUP_DIR = ".devbox-vpn";

// A small always-on Boat box, `china-vpn` by default, is a Tailscale exit
// node for the Mac and the iPhone. It is an appliance, not a dev box: a plain
// Boat VM with no repos, no T3 and no idle timer, made with --no-auto-stop so
// it stays on for a whole trip. `setup` creates or repairs it. vpn never
// touches the original `devbox`. Boat VMs are OVH machines in Europe (France,
// sometimes Poland); US egress comes from Tailscale's Mullvad add-on.
// `--node <box>` (or DEVBOX_VPN_NODE) picks another box name.

/** The exit-node appliance box, unless DEVBOX_VPN_NODE or --node says otherwise. */
export const EXIT_NODE = "china-vpn";
export const EXIT_ROUTES = ["0.0.0.0/0", "::/0"];
/** Devices that must not drop off the tailnet while travelling. */
const TRAVEL_DEVICES = ["cecilias-macbook-neo", "iphone171"];
const devicesWith = (node: string): string[] => [node, ...TRAVEL_DEVICES.filter((host) => host !== node)];
const MAC_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** The exit-node box for this configuration. */
export const vpnNode = (cfg: Config): string => cfg.get("DEVBOX_VPN_NODE") ?? EXIT_NODE;

const USAGE = `usage: devbox vpn status|setup|use fr|us|off|check [--node <box>]

  status      exit nodes, key expiry, this machine's exit node and egress
  setup       controller: create or repair the exit-node box, approve it, key expiry off
  use fr      Mac: route through the exit-node box (a Boat VM in France)
  use us      Mac: route through a Mullvad US node (needs the Mullvad add-on)
  use off     Mac: stop using an exit node
  check       PASS/FAIL per check; non-zero when one fails

--node <box> (or DEVBOX_VPN_NODE) picks the exit-node box; default ${EXIT_NODE}.
DEVBOX_VPN_TYPE sets the size setup creates it with (default small).`;

// ---- pure helpers -----------------------------------------------------------

export interface ExitNode { ip: string; hostname: string; country: string; city: string; status: string }

/** Rows of `tailscale exit-node list`. */
export function parseExitNodes(text: string): ExitNode[] {
  return text.split("\n").map((line) => line.trim().split(/\s{2,}/))
    .filter((cols) => cols.length >= 2 && /^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-f:]+:[0-9a-f:]*$/i.test(cols[0] ?? ""))
    .map(([ip = "", hostname = "", country = "", city = "", status = ""]) => ({ ip, hostname, country, city, status }));
}

export const isMullvad = (node: ExitNode): boolean => /\.mullvad\.ts\.net\.?$/.test(node.hostname);

/** A reachable Mullvad node in a country, by its two-letter code. */
export function pickMullvad(nodes: ExitNode[], code: string): ExitNode | undefined {
  const prefix = `${code.toLowerCase()}-`;
  return nodes.find((node) => isMullvad(node) && node.hostname.startsWith(prefix) && !/offline/i.test(node.status));
}

/** Enabled routes plus both exit routes, keeping every route already there. */
export function withExitRoutes(enabled: string[]): string[] {
  return [...enabled, ...EXIT_ROUTES.filter((route) => !enabled.includes(route))];
}

export const hasExitRoutes = (routes: string[] | undefined): boolean => EXIT_ROUTES.every((route) => routes?.includes(route));

/** The egress country an exit node should give, when it is known: Mullvad nodes say theirs; Boat boxes egress through OVH. */
export function expectedCountry(nodeName: string): string | undefined {
  const mullvad = /^([a-z]{2})-.*\.mullvad\.ts\.net\.?$/.exec(nodeName);
  return mullvad ? (mullvad[1] as string).toUpperCase() : undefined;
}

/** A tailnet label for a Boat box: lowercase letters, digits and dashes. */
export const validNode = (name: string): boolean => /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(name);

/** Boxes vpn must never use: the original VM and the snapshot builder. */
export const reservedNode = (cfg: Config, name: string): boolean => name === "devbox" || name === `${cfg.golden}-build`;

/** What in a Boat box record could stop it by itself: a TTL, an archive time or a scheduled stop. */
export function lifetimeOf(box: Record<string, unknown>): string | undefined {
  const reasons: string[] = [];
  if (box.ttlSeconds) reasons.push(`ttl ${String(box.ttlSeconds)}s`);
  if (box.archiveAfter) reasons.push(`stops after ${String(box.archiveAfter)}`);
  if (box.expiresAt) reasons.push(`expires ${String(box.expiresAt)}`);
  const stop = box.stop as Record<string, unknown> | null | undefined;
  if (stop && typeof stop === "object" && stop.status !== "completed" && stop.requestedAt) reasons.push(`stop requested ${String(stop.requestedAt)}`);
  return reasons.length ? reasons.join(", ") : undefined;
}

/** The one device whose MagicDNS name is exactly `<host>.<domain>`. */
export function deviceFor(devices: Device[], host: string, domain: string): Device {
  const found = devicesFor(devices, `${host}.${domain}`);
  if (found.length !== 1) die(`expected one tailnet device named ${host}.${domain}, found ${found.length}`);
  return found[0] as Device;
}

// ---- local tailscale --------------------------------------------------------

interface Peer {
  ID?: string; DNSName?: string; Online?: boolean; ExitNode?: boolean; ExitNodeOption?: boolean;
  KeyExpiry?: string | null; Location?: { CountryCode?: string };
}
interface Status { Self?: Peer; Peer?: Record<string, Peer>; ExitNodeStatus?: { ID?: string; Online?: boolean } | null }

function cli(cfg: Config): string {
  const configured = cfg.get("DEVBOX_TAILSCALE");
  if (configured) return configured;
  if (have("tailscale")) return "tailscale";
  if (existsSync(MAC_CLI)) return MAC_CLI;
  die("tailscale CLI not found; install Tailscale or set DEVBOX_TAILSCALE");
}

async function localStatus(cfg: Config): Promise<Status> {
  const result = await probe([cli(cfg), "status", "--json"]);
  try { return JSON.parse(result.stdout) as Status; } catch { die("cannot read `tailscale status --json`; is Tailscale running?"); }
}

const short = (peer: Peer | undefined): string => (peer?.DNSName ?? "").replace(/\.$/, "").split(".")[0] ?? "";
const peers = (status: Status): Peer[] => Object.values(status.Peer ?? {});

function findLocal(status: Status, host: string): Peer | undefined {
  return short(status.Self) === host ? status.Self : peers(status).find((peer) => short(peer) === host);
}

/** The peer this machine sends its internet traffic through, if any. */
function currentExit(status: Status): Peer | undefined {
  const id = status.ExitNodeStatus?.ID;
  return peers(status).find((peer) => (id && peer.ID === id) || peer.ExitNode === true);
}

async function exitNodes(cfg: Config): Promise<ExitNode[]> {
  return parseExitNodes((await probe([cli(cfg), "exit-node", "list"])).stdout);
}

interface Egress { ip: string; country: string; city: string; org: string }

/** Public egress IP and country, asking ipinfo.io with nothing identifying. */
async function egress(tries = 3): Promise<Egress | undefined> {
  for (let attempt = 1; attempt <= tries; attempt++) {
    const reply = await probe(["curl", "--silent", "--max-time", "10", "--user-agent", "curl", "https://ipinfo.io/json"]);
    try {
      const data = JSON.parse(reply.stdout) as Partial<Egress>;
      if (typeof data.ip === "string") return { ip: data.ip, country: data.country ?? "?", city: data.city ?? "?", org: data.org ?? "?" };
    } catch { /* retry */ }
    if (attempt < tries) await pause(2);
  }
  return undefined;
}

const describeEgress = (e: Egress | undefined): string => e ? `${e.ip} ${e.country} (${e.city}; ${e.org})` : "unknown (ipinfo.io did not answer)";

/** The management API, or undefined with a note when its token is not available here. */
async function maybeApi(cfg: Config): Promise<Awaited<ReturnType<typeof tailnet>> | undefined> {
  try {
    const api = await tailnet(cfg, "check the Tailscale API token");
    return api;
  } catch (error) {
    if (!(error instanceof Fail)) throw error;
    warn(`no Tailscale API access (${error.message}); showing what this machine sees`);
    return undefined;
  }
}

async function apiDevices(cfg: Config): Promise<Device[] | undefined> {
  const api = await maybeApi(cfg);
  if (!api) return undefined;
  try { return await api.devices("all"); } catch (error) {
    if (!(error instanceof Fail)) throw error;
    warn(error.message);
    return undefined;
  }
}

function keyExpiry(host: string, status: Status, devices: Device[] | undefined, domain: string): { off: boolean | undefined; text: string } {
  const remote = devices && devicesFor(devices, `${host}.${domain}`)[0];
  if (remote && typeof remote.keyExpiryDisabled === "boolean") {
    return remote.keyExpiryDisabled ? { off: true, text: "key expiry off" } : { off: false, text: `key expires ${remote.expires ?? "?"}` };
  }
  const local = findLocal(status, host);
  if (!local) return { off: undefined, text: "not in this machine's tailnet view" };
  // Locally a missing expiry means it never expires (expiry off, or a tagged device).
  return local.KeyExpiry ? { off: false, text: `key expires ${local.KeyExpiry}` } : { off: true, text: "key expiry off (local view)" };
}

async function boatRecord(id: string): Promise<Record<string, unknown>> {
  const reply = await boat(["info", id]);
  const data = (reply.data ?? {}) as Record<string, unknown>;
  return (typeof data.sandbox === "object" && data.sandbox !== null ? data.sandbox : data) as Record<string, unknown>;
}

/** What could stop the exit node box: a Boat lifetime. Read-only. */
async function boatLifetime(node: string, known?: string): Promise<string> {
  if (!have("boat")) return "boat CLI not here; lifetime unknown";
  const id = known ?? await boxIdByName(node);
  if (!id) return `boat lists no box named ${node}`;
  const box = await boatRecord(id);
  const limit = lifetimeOf(box);
  const size = `${String(box.type ?? "?")}, ${String(box.state ?? "?")}`;
  return limit ? `${id} (${size}): Boat lifetime set (${limit}); it can stop by itself` : `${id} (${size}): no Boat TTL or auto-stop`;
}

const iphoneSteps = (node: string): string[] => [
  `iPhone: Tailscale app -> Exit Node -> pick '${node}' or a Mullvad US node -> connect.`,
  "        Turn on 'Allow LAN access' if local Wi-Fi sign-in pages break. Pick 'None' to stop.",
];

// ---- commands ---------------------------------------------------------------

async function status(cfg: Config, node: string): Promise<void> {
  const local = await localStatus(cfg);
  const devices = await apiDevices(cfg);
  log("exit nodes");
  const usable = peers(local).filter((peer) => peer.ExitNodeOption);
  if (devices) {
    const rows = devices.filter((d) => d.advertisedRoutes?.some((r) => EXIT_ROUTES.includes(r)));
    if (rows.length === 0) say("    none advertised");
    for (const d of rows) say(`    ${d.name.replace(/\.$/, "")}: advertised, ${hasExitRoutes(d.enabledRoutes) ? "approved" : "NOT approved"}`);
  }
  say(`    usable from here: ${usable.filter((peer) => !isMullvadName(peer)).map(short).join(", ") || "none"}`);
  log("key expiry");
  for (const host of devicesWith(node)) say(`    ${host}: ${keyExpiry(host, local, devices, cfg.tsDomain).text}`);
  log("this machine");
  const exit = currentExit(local);
  say(`    exit node: ${exit ? exit.DNSName?.replace(/\.$/, "") : "none"}`);
  say(`    egress:    ${describeEgress(await egress())}`);
  const nodes = await exitNodes(cfg);
  const mullvad = nodes.filter(isMullvad);
  say(`    Mullvad:   ${mullvad.length ? `${mullvad.length} nodes, ${mullvad.filter((n) => pickMullvad([n], "us")).length} in the US` : "not available (add-on not bought, or this device not granted)"}`);
  log(`${node} lifetime`);
  say(`    ${await boatLifetime(node)}`);
  say();
  for (const line of iphoneSteps(node)) say(line);
}

const isMullvadName = (peer: Peer): boolean => /\.mullvad\.ts\.net\.?$/.test(peer.DNSName ?? "");

/**
 * A plain Boat box that joins the tailnet as `node` and advertises itself as
 * an exit node. No snapshot, no repos, no T3, no idle timer, no account
 * secrets; --no-auto-stop keeps it on until it is deleted.
 */
async function createAppliance(cfg: Config, node: string): Promise<string> {
  const api = await tailnet(cfg, "remove the old machine in the Tailscale admin console");
  if (devicesFor(await api.devices(), `${node}.${cfg.tsDomain}`).length) {
    die(`Tailscale still owns ${node}.${cfg.tsDomain} but Boat lists no such box; remove that machine in the admin console, then rerun devbox vpn setup`);
  }
  const type = cfg.get("DEVBOX_VPN_TYPE") ?? "small";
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
  log(`${node} is ${id}; waiting for its setup (Tailscale, forwarding, exit node)`);
  if (!(await waitSetup(id, 1200))) die(`setup failed on ${node} (${id}); read ~/${SETUP_DIR}/setup.log there (boat ssh ${id})`);
  return id;
}

/**
 * The box step over the tailnet: the same idempotent script, refusing to run
 * on any other host. Not a login shell: Ubuntu's ~/.bash_logout fails without
 * a TTY and would turn success into exit 1.
 */
function repairCommand(cfg: Config, node: string): string {
  return `set -e; self=$(tailscale status --self --json | jq -r .Self.DNSName)
[ "$self" = ${shq(`${node}.${cfg.tsDomain}.`)} ] || { echo "refusing: this host is $self, not ${node}" >&2; exit 3; }
mkdir -p ~/${SETUP_DIR} && echo ${shq(node)} > ~/${SETUP_DIR}/name && cat > ~/${SETUP_DIR}/setup.sh
rc=0; bash ~/${SETUP_DIR}/setup.sh || rc=$?; tail -n 4 ~/${SETUP_DIR}/setup.log; exit $rc`;
}

async function setup(cfg: Config, node: string): Promise<void> {
  if (existsSync(`${cfg.home}/.devbox-new/name`)) die("vpn setup runs on the controller (the Mac), not on a feature box");
  if (!have("boat")) die("boat is not installed");
  const problems: string[] = [];
  const found = (await listBoxes() ?? die("cannot list Boat boxes")).find((box) => box.name === node);
  let id = found?.id;
  if (!id) {
    id = await createAppliance(cfg, node);
  } else {
    if (found?.state === "stopped" || found?.state === "stopping") {
      log(`${node} (${id}) is ${found.state}; resuming it`);
      if (!(await boat(["resume", id])).ok) die(`boat resume ${id} failed`);
      await waitHydrated(id);
    }
    log(`${node} (${id}): forwarding, Tailscale and exit node over SSH`);
    await waitSsh(cfg, node, 600);
    const box = await withTempDir(async (tmp) => {
      writeFileSync(join(tmp, "setup.sh"), setupScript);
      return run(["ssh", ...sshOptions(cfg), `user@${node}.${cfg.tsDomain}`, `bash -c ${shq(repairCommand(cfg, node))}`], { stdin: { file: join(tmp, "setup.sh") } });
    });
    if (!box.ok) problems.push(`the box step on ${node} failed (exit ${box.code})`);
  }
  const limit = lifetimeOf(await boatRecord(id));
  if (limit) {
    log(`${node}: Boat lifetime set (${limit}); turning auto-stop off`);
    if (!(await boat(["extend", id, "--no-auto-stop"])).ok) problems.push(`could not turn off auto-stop on ${node}; run boat extend ${id} --no-auto-stop`);
  }

  const api = await tailnet(cfg, "approve the exit node and disable key expiry in the Tailscale admin console instead");
  const devices = await api.devices("all");
  const exitDevice = deviceFor(devices, node, cfg.tsDomain);
  const routes = await api.routes(exitDevice.id);
  if (!hasExitRoutes(routes.advertisedRoutes)) {
    problems.push(`${node} does not advertise ${EXIT_ROUTES.join(" and ")} yet; rerun devbox vpn setup once the box step succeeds`);
  } else if (hasExitRoutes(routes.enabledRoutes)) {
    log(`${node}: exit routes already approved`);
  } else {
    await api.setRoutes(exitDevice.id, withExitRoutes(routes.enabledRoutes));
    if (!hasExitRoutes((await api.routes(exitDevice.id)).enabledRoutes)) problems.push(`Tailscale did not keep the approval of ${node}'s exit routes`);
    else log(`${node}: exit routes approved (${withExitRoutes(routes.enabledRoutes).join(", ")})`);
  }
  for (const host of devicesWith(node)) {
    const device = deviceFor(devices, host, cfg.tsDomain);
    if (device.keyExpiryDisabled === true) { log(`${host}: key expiry already off`); continue; }
    await api.disableKeyExpiry(device.id);
    log(`${host}: key expiry turned off`);
  }
  log(`${node} lifetime: ${await boatLifetime(node, id)}`);
  if (problems.length) die(problems.join("\n"));
  log(`done; next: devbox vpn use fr (Mac) or pick ${node} as the exit node on the iPhone`);
}

async function use(cfg: Config, choice: string | undefined, node: string): Promise<void> {
  if ((await osName()) !== "Darwin") die("vpn use runs on the Mac");
  const ts = cli(cfg);
  let target: string;
  if (choice === "fr") {
    if (!findLocal(await localStatus(cfg), node)?.ExitNodeOption) die(`${node} is not an approved exit node yet; run devbox vpn setup${node === EXIT_NODE ? "" : ` --node ${node}`}`);
    target = node;
  } else if (choice === "us") {
    const mullvad = pickMullvad(await exitNodes(cfg), "us");
    if (!mullvad) die("no Mullvad US exit node is available: buy the Mullvad add-on in the Tailscale admin console and grant this device access");
    target = mullvad.hostname;
  } else if (choice === "off") {
    target = "";
  } else die("usage: devbox vpn use fr|us|off");
  const args = target ? [`--exit-node=${target}`, "--exit-node-allow-lan-access"] : ["--exit-node=", "--exit-node-allow-lan-access=false"];
  const set = await run([ts, "set", ...args]);
  if (!set.ok) throw new Exit(set.code);
  log(target ? `exit node: ${target}` : "exit node: none");
  await pause(2);
  const seen = await egress(5);
  say(`    egress: ${describeEgress(seen)}`);
  const want = target ? expectedCountry(target) : undefined;
  if (want && seen && seen.country !== want) warn(`expected egress in ${want}, got ${seen.country}`);
}

async function check(cfg: Config, node: string): Promise<void> {
  const results: [boolean, string][] = [];
  const local = await localStatus(cfg);
  const devices = await apiDevices(cfg);
  const remote = devices && devicesFor(devices, `${node}.${cfg.tsDomain}`)[0];
  if (remote) {
    const advertised = hasExitRoutes(remote.advertisedRoutes);
    const approved = hasExitRoutes(remote.enabledRoutes);
    results.push([advertised && approved, `exit node ${node}: ${advertised ? "advertised" : "not advertised"}, ${approved ? "approved" : "not approved"}`]);
  } else {
    const option = findLocal(local, node)?.ExitNodeOption === true;
    results.push([option, `exit node ${node}: ${option ? "advertised and approved" : "not usable"} (local view)`]);
  }
  for (const host of devicesWith(node)) {
    const expiry = keyExpiry(host, local, devices, cfg.tsDomain);
    results.push([expiry.off === true, `${host}: ${expiry.text}`]);
  }
  const netcheck = await probe([cli(cfg), "netcheck"], { timeoutMs: 60_000 });
  const derp = /Nearest DERP:\s*(.+)/.exec(netcheck.stdout)?.[1]?.trim();
  results.push([Boolean(derp) && !/unknown/i.test(derp ?? ""), `DERP relay: ${derp ? `nearest ${derp}` : "none reachable"}`]);
  const exit = currentExit(local);
  if (exit) {
    const name = (exit.DNSName ?? "").replace(/\.$/, "");
    const want = expectedCountry(name) ?? exit.Location?.CountryCode;
    const seen = await egress();
    // Another Boat box: its country is wherever Boat put it; OVH egress proves the route.
    const ok = Boolean(seen && (want ? seen.country === want : /\bOVH\b/i.test(seen.org)));
    results.push([ok, `egress via ${name}: ${describeEgress(seen)}${want ? `, expected ${want}` : ", expected OVH"}`]);
  } else {
    results.push([true, `egress: no exit node in use (${describeEgress(await egress())})`]);
  }
  for (const [ok, line] of results) say(`${ok ? "PASS" : "FAIL"}  ${line}`);
  if (results.some(([ok]) => !ok)) throw new Exit(1);
}

export async function vpn(cfg: Config, args: string[]): Promise<void> {
  let node = vpnNode(cfg);
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i] as string;
    if (word === "--node") node = args[++i] ?? die("--node needs a box name");
    else if (word.startsWith("--node=")) node = word.slice("--node=".length);
    else words.push(word);
  }
  if (!validNode(node)) die(`not a box name: '${node}'`);
  if (reservedNode(cfg, node)) die(`'${node}' is reserved; vpn never touches it. The exit node is its own box (default ${EXIT_NODE})`);
  const [sub, ...rest] = words;
  switch (sub) {
    case "status": return status(cfg, node);
    case "setup": return setup(cfg, node);
    case "use": return use(cfg, rest[0], node);
    case "check": return check(cfg, node);
    case undefined: case "-h": case "--help": case "help": return say(USAGE);
    default: die(`unknown vpn command: ${sub}\n${USAGE}`);
  }
}
