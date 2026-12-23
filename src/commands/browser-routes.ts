import { listBoxes, type Sandbox } from "../boat";
import { T3_PORT, type Config } from "../core/config";
import { die } from "../core/errors";
import { say } from "../core/out";
import { probe } from "../core/proc";
import { fleetMembers, isController } from "./fleet";
import { meshCandidates, t3Environments } from "./mesh";

// Export only the intersection of live fleet members, registered T3 environments
// and online devbox peers. Never export credentials, user-supplied URLs or ports.
export function browserRoutes(cfg: Config, boxes: Sandbox[], links: unknown, status: unknown) {
  if (!Array.isArray(links)) return [];
  const peers = Object.values((status as { Peer?: Record<string, {
    ID?: string; DNSName?: string; TailscaleIPs?: string[];
  }> }).Peer ?? {});
  const members = fleetMembers(cfg, boxes);
  return meshCandidates(status, "t3-gateway").flatMap(({ name, ip }) => {
    const host = `${name}.${cfg.tsDomain}`;
    const matches = members.filter(b => b.name === name);
    const nodes = peers.filter(p => p.DNSName === host + "." && p.TailscaleIPs?.includes(ip));
    const envs = links.filter(e => Array.isArray(e?.urls) &&
      e.urls.some((url: unknown) => url === `http://${host}:${T3_PORT}` || url === `http://${host}:${T3_PORT}/`) &&
      (!e.expiresAt || Date.parse(e.expiresAt) > Date.now()));
    const box = matches[0], node = nodes[0]?.ID, environment = envs[0]?.environmentId;
    if (matches.length !== 1 || nodes.length !== 1 || envs.length !== 1 || !box ||
        !["idle", "running", "active", "ready"].includes(box.state) || !node || !environment) return [];
    return [{ name, box: box.id, node, environment, ip }];
  });
}

export async function exportBrowserRoutes(cfg: Config, args: string[]) {
  if (!isController(cfg) || args.length) die("usage: devbox browser-routes (controller only)");
  const [boxes, links, status] = await Promise.all([listBoxes(), t3Environments(), probe(["tailscale", "status", "--json"])]);
  if (!boxes || !status.ok) die("cannot read browser route inventory");
  say(JSON.stringify(browserRoutes(cfg, boxes, links, JSON.parse(status.stdout))));
}
