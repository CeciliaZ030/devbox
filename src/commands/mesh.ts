import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { T3_PORT, type Config } from "../core/config";
import { die } from "../core/errors";
import { readText, writePrivate } from "../core/files";
import { log, say, warn } from "../core/out";
import { capture, probe, run, shq, succeeds } from "../core/proc";
import { opAsUser, opWithToken } from "./op";
import { pairingCodeFrom, pointsAt } from "../box";
import { boat } from "../boat";

// Feature boxes reach each other two ways: SSH with one shared mesh key that
// every box reads from 1Password at join, and T3 environment links in both
// directions so an agent on one box can delegate to another. The key adds no
// reach a box does not already have: every box shares the same 1Password
// service account, GitHub token and Tailscale auth key. It is only accepted
// from tailnet addresses.

const MARK = "devbox-mesh";
const TAILNET_FROM = 'from="100.64.0.0/10,fd7a:115c:a1e0::/48"';
/** Renew links this long before they expire; T3 links last about 30 days. */
const RENEW_BEFORE_MS = 7 * 24 * 3600_000;
/** How often the idle timer re-checks peer links. */
const RELINK_EVERY_MS = 12 * 3600_000;

const meshKey = (cfg: Config): string => `${cfg.home}/.ssh/devbox_mesh_ed25519`;
const meshKeyRef = (cfg: Config): string =>
  cfg.get("DEVBOX_MESH_KEY_REF") ?? `op://${cfg.opVault}/devbox mesh ssh key/private key?ssh-format=openssh`;
const meshStamp = (cfg: Config): string => `${cfg.home}/.config/devbox/mesh-linked`;

/** authorized_keys text with exactly one mesh line for `pub`, every other line kept. */
export function withMeshLine(authorized: string, pub: string): string {
  const material = pub.trim().split(/\s+/).slice(0, 2).join(" ");
  const kept = authorized.split("\n").filter((line) => line.trim() !== "" && !line.trimEnd().endsWith(` ${MARK}`));
  return `${[...kept, `${TAILNET_FROM} ${material} ${MARK}`].join("\n")}\n`;
}

/** Tailnet peers that may be feature boxes: online, Linux, tagged devbox, not an exit node. */
export interface Peer { name: string; ip: string }
export function meshCandidates(status: unknown, self: string): Peer[] {
  const peers = (status as { Peer?: Record<string, unknown> })?.Peer ?? {};
  const found: Peer[] = [];
  for (const raw of Object.values(peers)) {
    const peer = raw as { DNSName?: string; Online?: boolean; OS?: string; Tags?: string[]; TailscaleIPs?: string[]; ExitNodeOption?: boolean };
    const name = (peer.DNSName ?? "").split(".")[0] ?? "";
    const ip = (peer.TailscaleIPs ?? []).find((address) => address.includes(".")) ?? "";
    if (!peer.Online || peer.OS !== "linux" || !(peer.Tags ?? []).includes("tag:devbox")) continue;
    if (peer.ExitNodeOption || name === "" || ip === "" || name === self || name.startsWith("china-vpn")) continue;
    found.push({ name, ip });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** True when a link to `host` exists and does not expire within the renewal window. */
export function linkFresh(environments: unknown, host: string, at = Date.now()): boolean {
  if (!Array.isArray(environments)) return false;
  return environments.some((raw) => {
    const env = raw as { urls?: unknown; expiresAt?: unknown };
    const expires = typeof env.expiresAt === "string" ? Date.parse(env.expiresAt) : NaN;
    return pointsAt(env.urls, host) && (Number.isNaN(expires) || expires - at > RENEW_BEFORE_MS);
  });
}

/** SSH to a peer by tailnet IP, so it works on a box whose MagicDNS is off. */
function sshPeer(cfg: Config, peer: Peer, command: string, stdin?: string) {
  return run(["ssh", "-F", "/dev/null", "-i", meshKey(cfg), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=6", "-o", "StrictHostKeyChecking=accept-new", "-o", `HostKeyAlias=${peer.name}.${cfg.tsDomain}`,
    `user@${peer.ip}`, `bash -lc ${shq(command)}`], { stdout: "pipe", stderr: "pipe", ...(stdin === undefined ? {} : { stdin }) });
}

/** Read the shared key from 1Password and make this box trust it from the tailnet. */
export async function installMeshKey(cfg: Config): Promise<boolean> {
  const read = await opWithToken(cfg, ["read", meshKeyRef(cfg)], { stdout: "pipe", stderr: "pipe" });
  if (!read.ok || !read.stdout.includes("PRIVATE KEY")) {
    warn(`no mesh SSH key at ${meshKeyRef(cfg)}; other boxes cannot reach this one. Create it with devbox mesh --create-key`);
    return false;
  }
  const ssh = `${cfg.home}/.ssh`;
  mkdirSync(ssh, { recursive: true, mode: 0o700 });
  chmodSync(ssh, 0o700);
  writePrivate(meshKey(cfg), `${read.stdout.trim()}\n`);
  const pub = await capture(["ssh-keygen", "-y", "-f", meshKey(cfg)]);
  if (!pub.ok || !pub.stdout.startsWith("ssh-")) die("the mesh SSH key in 1Password is not a valid private key");
  writeFileSync(`${meshKey(cfg)}.pub`, `${pub.stdout.trim()} ${MARK}\n`, { mode: 0o644 });
  const authorized = `${ssh}/authorized_keys`;
  writePrivate(authorized, withMeshLine(readText(authorized) ?? "", pub.stdout));
  log("mesh: this box trusts the shared mesh key from tailnet addresses");
  return true;
}

/**
 * From a feature box, before reaching a sibling over SSH: make the sibling
 * trust the mesh key through Boat exec (the fleet key allows it). Boxes made
 * before the mesh never installed the key, so SSH to them would hang.
 */
export async function trustMeshOn(cfg: Config, id: string): Promise<void> {
  const pub = readText(`${meshKey(cfg)}.pub`);
  if (!pub) return;
  const line = withMeshLine("", pub).trim();
  const script = `mkdir -p ~/.ssh && chmod 700 ~/.ssh && { grep -qF ${shq(line)} ~/.ssh/authorized_keys 2>/dev/null || echo ${shq(line)} >>~/.ssh/authorized_keys; }`;
  if (!(await boat(["exec", id, "--", "sh", "-c", script])).ok) warn(`could not add the mesh key on ${id} through Boat; SSH to it may fail`);
}

/** This host's T3 environment links, or undefined when T3 cannot list them. */
export async function t3Environments(): Promise<unknown[] | undefined> {
  const listed = await probe(["t3", "environment", "list", "--json"]);
  try { const parsed = listed.ok ? JSON.parse(listed.stdout) : undefined; return Array.isArray(parsed) ? parsed : undefined; } catch { return undefined; }
}

const t3Url = (host: string): string => `http://${host}:${T3_PORT}`;

/** Link this box and `peer` both ways in T3, renewing a link that is about to expire. */
async function linkPeer(cfg: Config, self: string, peer: Peer, local: unknown): Promise<string> {
  const peerHost = `${peer.name}.${cfg.tsDomain}`;
  const selfHost = `${self}.${cfg.tsDomain}`;
  const done: string[] = [];
  if (!linkFresh(local, peerHost)) {
    const code = pairingCodeFrom((await sshPeer(cfg, peer, "t3 auth pairing create --ttl 5m --json")).stdout);
    if (!code) return `${peer.name}: no pairing code (is T3 running there?)`;
    // T3 accepts plain http only to a Tailscale name, never to a bare IP.
    const linked = await run(["t3", "environment", "link", t3Url(peerHost),
      "--pairing-code", code, "--access", "full-access"], { stdout: "ignore", stderr: "pipe" });
    if (!linked.ok) return `${peer.name}: link from here failed (does this box resolve ${peerHost}? MagicDNS must be on)`;
    done.push("here→there");
  }
  const remote = await sshPeer(cfg, peer, "t3 environment list --json");
  let theirs: unknown = [];
  try { theirs = JSON.parse(remote.stdout); } catch {}
  if (!linkFresh(theirs, selfHost)) {
    const code = pairingCodeFrom((await probe(["t3", "auth", "pairing", "create", "--ttl", "5m", "--json"])).stdout);
    if (!code) return `${peer.name}: cannot mint a local pairing code`;
    const back = await sshPeer(cfg, peer, `IFS= read -r code; t3 environment link ${shq(t3Url(selfHost))} --pairing-code "$code" --access full-access >/dev/null`, `${code}\n`);
    if (!back.ok) return `${peer.name}: link back failed (does ${peer.name} resolve ${selfHost}? MagicDNS must be on there)`;
    done.push("there→here");
  }
  return `${peer.name}: ${done.length ? `linked ${done.join(", ")}` : "already linked"}`;
}

/** Tailscale status and this box's own tailnet name. */
async function tailscaleStatus(cfg: Config): Promise<{ status: unknown; self: string }> {
  let status: { Self?: { DNSName?: string } } = {};
  try { status = JSON.parse((await probe(["tailscale", "status", "--json"])).stdout); } catch {}
  return { status, self: (status.Self?.DNSName ?? "").split(".")[0] || cfg.tsHostname };
}

/** Every reachable feature box, linked with this one both ways in T3. */
export async function linkPeers(cfg: Config): Promise<void> {
  if (!existsSync(meshKey(cfg))) die("no mesh SSH key on this box; run devbox mesh");
  if (!(await succeeds(["systemctl", "--user", "is-active", "--quiet", "t3code.service"]))) die("T3 is not running on this box");
  const { status, self } = await tailscaleStatus(cfg);
  const peers = meshCandidates(status, self);
  // Only boxes that accept the mesh key and run devbox are peers.
  const reachable = (await Promise.all(peers.map(async (peer) =>
    (await sshPeer(cfg, peer, "test -x /usr/local/bin/devbox && command -v t3 >/dev/null")).ok ? peer : undefined)))
    .filter((peer): peer is Peer => peer !== undefined);
  const local = await t3Environments();
  for (const peer of reachable) log(`mesh: ${await linkPeer(cfg, self, peer, local)}`);
  if (reachable.length === 0) log("mesh: no other feature box answered with the mesh key");
  writeFileSync(meshStamp(cfg), `${new Date().toISOString()}\n`);
}

/** Remove every T3 link between this box and its peers, before the box is deleted. */
async function leaveMesh(cfg: Config): Promise<void> {
  if (!existsSync(meshKey(cfg))) return;
  const { status, self } = await tailscaleStatus(cfg);
  const selfHost = `${self}.${cfg.tsDomain}`;
  const unlinkScript = `t3 environment list --json | python3 -c ${shq(
    "import json,sys,urllib.parse as u\nh=sys.argv[1]\nfor e in json.load(sys.stdin):\n  if any(u.urlsplit(x).hostname==h for x in e.get('urls',[])): print(e['environmentId'])",
  )} ${shq(selfHost)} | xargs -r -n1 t3 environment unlink`;
  for (const peer of meshCandidates(status, self)) {
    const result = await sshPeer(cfg, peer, unlinkScript);
    if (result.ok) log(`mesh: ${peer.name} no longer links here`);
  }
}

/** Called by the idle timer: re-link peers twice a day, quietly. */
export async function relinkIfDue(cfg: Config): Promise<void> {
  if (!existsSync(meshKey(cfg))) return;
  try {
    if (Date.now() - statSync(meshStamp(cfg)).mtimeMs < RELINK_EVERY_MS) return;
  } catch {}
  // Stamp the attempt, so a box whose T3 is down is not retried every five minutes.
  writeFileSync(meshStamp(cfg), `${new Date().toISOString()}\n`);
  try { await linkPeers(cfg); } catch (error) { warn(`mesh relink skipped: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Generate the shared mesh key and store it in 1Password, once for the whole fleet. */
async function createKey(cfg: Config): Promise<void> {
  const existing = await opAsUser(["read", meshKeyRef(cfg)], { stdout: "ignore", stderr: "ignore" });
  if (existing.ok) die(`a mesh key already exists at ${meshKeyRef(cfg)}; delete it in 1Password first to replace it`);
  const created = await opAsUser(["item", "create", "--category", "SSH Key", "--vault", cfg.opVault,
    "--title", "devbox mesh ssh key", "--ssh-generate-key", "ed25519"], { stdout: "ignore" });
  if (!created.ok) die(`could not create the mesh key in vault ${cfg.opVault}; create an Ed25519 SSH Key item named 'devbox mesh ssh key' there`);
  log(`mesh: key created in 1Password vault ${cfg.opVault}`);
}

export async function mesh(cfg: Config, args: string[]): Promise<void> {
  const option = args[0] ?? "";
  if (option === "-h" || option === "--help") {
    say("usage: devbox mesh [--links | --leave | --create-key]");
    say("  (none)        on a box: install the shared mesh SSH key, then link every running box both ways in T3");
    say("  --links       on a box: only (re)link peers in T3");
    say("  --leave       on a box: remove peers' T3 links to this box (devbox done runs it)");
    say("  --create-key  once per fleet: generate the mesh key in 1Password");
    say(`settings: DEVBOX_MESH_KEY_REF (${meshKeyRef(cfg)})`);
    return;
  }
  if (option === "--create-key") return createKey(cfg);
  if (option === "--leave") return leaveMesh(cfg);
  if (option === "--links") return linkPeers(cfg);
  if (option !== "") die(`unknown mesh option: ${option}`);
  if (await installMeshKey(cfg)) await linkPeers(cfg);
}
