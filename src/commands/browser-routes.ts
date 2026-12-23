import { listBoxes, type Sandbox } from "../boat";
import { T3_PORT, type Config } from "../core/config";
import { die } from "../core/errors";
import { say } from "../core/out";
import { probe } from "../core/proc";
import { fleetMembers, isController } from "./fleet";
import { meshCandidates, t3Environments } from "./mesh";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v !== "";

export function browserRoutes(cfg: Config, boxes: Sandbox[] | undefined, links: unknown, status: unknown) {
  if (!Array.isArray(boxes) || !Array.isArray(links) || !isRecord(status) || !("Peer" in status) || (status.Peer !== null && !isRecord(status.Peer))) return undefined;
  const peers = Object.values(status.Peer ?? {}).filter(isRecord);
  const members = fleetMembers(cfg, boxes);
  const seen = new Set<string>();
  return meshCandidates(status, "t3-gateway").flatMap(({ name, ip }) => {
    const host = `${name}.${cfg.tsDomain}`;
    const matches = members.filter(b => b.name === name);
    const nodes = peers.filter(p => p.Online === true && p.DNSName === host + ".");
    const envs = links.filter(e => isRecord(e) && Array.isArray(e.urls) &&
      e.urls.some(u => u === `http://${host}:${T3_PORT}` || u === `http://${host}:${T3_PORT}/`) &&
      (e.expiresAt == null || (typeof e.expiresAt === "string" && Date.parse(e.expiresAt) > Date.now())));
    const box = matches[0], peer = nodes[0], env = envs[0];
    if (matches.length !== 1 || nodes.length !== 1 || envs.length !== 1 || !box || !peer || !env ||
        !["idle", "running", "active", "ready"].includes(box.state) || !Array.isArray(peer.TailscaleIPs) || !peer.TailscaleIPs.includes(ip) ||
        !text(peer.ID) || !text(env.environmentId) || seen.has(name)) return [];
    seen.add(name);
    return [{ name, box: box.id, node: peer.ID, environment: env.environmentId, ip }];
  });
}

export async function exportBrowserRoutes(cfg: Config, args: string[]) {
  if (!isController(cfg) || args.length) die("usage: devbox browser-routes (controller only)");
  const [boxes, links, status] = await Promise.all([listBoxes(), t3Environments(), probe(["tailscale", "status", "--json"])]);
  let parsed: unknown;
  try { if (status.ok) parsed = JSON.parse(status.stdout); } catch {}
  say(JSON.stringify(browserRoutes(cfg, boxes, links, parsed) ?? die("cannot read browser route inventory")));
}
