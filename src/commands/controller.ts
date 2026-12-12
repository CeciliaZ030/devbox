import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { boat, listBoxes, type Sandbox } from "../boat";
import { grantBoxKey, keyName, linkBox, pairingCode, sshBox, sshOptions, tailnetHost } from "../box";
import { T3_PORT, type Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { writePrivate } from "../core/files";
import { userId } from "../core/host";
import { log, say, warn } from "../core/out";
import { must, run, succeeds, which } from "../core/proc";
import { selfPath } from "../core/self";
import { deliverFleetKey, fleetMembers, isController } from "./fleet";
import { linkFresh, t3Environments } from "./mesh";

// The controller is the always-on t3-gateway VM. It alone holds the admin
// Boat key, the Tailscale API token and the GitHub admin login, so it is the
// one host that creates, deletes and repairs boxes. Every other host (the
// Mac, a feature box) sends those commands to it over SSH, where a forced
// command (`devbox gate`) checks them. A timer runs `devbox reconcile` there
// every five minutes, which puts every running box right, whoever made it.

const CONTROLLER = "t3-gateway";
/** Renew a box's Boat key this long before it expires. Keys made by a controller whose own key never expires never do. */
const RENEW_KEY_MS = 30 * 24 * 3600_000;
/** Pair a desktop again this long before its session on the box runs out (sessions last about 30 days). */
const RENEW_DESKTOP_MS = 2 * 24 * 3600_000;
/** Offer the same box to the same desktop at most this often, so an ignored link is not opened every minute. */
const OFFER_EVERY_MS = 10 * 60_000;
const FEATURE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;

/** `ssh` arguments that reach the controller's gate. */
const gateSsh = (cfg: Config): string[] => ["ssh", ...sshOptions(cfg), `devbox-controller@${CONTROLLER}.${cfg.tsDomain}`];

/** On any other host: run a lifecycle command on the controller and end with its status. */
export async function forward(cfg: Config, argv: string[]): Promise<never> {
  const result = await run([...gateSsh(cfg), ...argv]);
  if (result.code === 255) die(`cannot reach the devbox controller at ${CONTROLLER}.${cfg.tsDomain} over SSH`);
  throw new Exit(result.code);
}

/**
 * The command a client asked the gate for (SSH_ORIGINAL_COMMAND), or
 * undefined when the gate does not run it. Clients may create, stop,
 * resume, enroll and delete feature boxes (delete only after the usual
 * handoff check, never --force), list them, build the golden snapshot and
 * ask for desktop pairing. The appliances are never a target.
 */
export function gateCommand(cfg: Config, original: string): string[] | undefined {
  const words = original.trim().split(/\s+/).filter(Boolean);
  const [name = "", target = "", ...rest] = words;
  if (["list", "desktop"].includes(name) && words.length === 1) return words;
  if (name === "golden" && (words.length === 1 || (words.length === 2 && target === "--warm"))) return words;
  const appliances = ["devbox", CONTROLLER, cfg.get("DEVBOX_VPN_NODE") ?? "china-vpn", `${cfg.golden}-build`];
  if (name === "sync" && (target === "--all" || (FEATURE.test(target) && !appliances.includes(target)))
      && rest.length <= 1 && rest.every(flag => ["--status", "--dry-run", "--check"].includes(flag))) return words;
  if (!FEATURE.test(target) || appliances.includes(target)) return undefined;
  if (["new", "stop", "resume", "enroll"].includes(name) && rest.length === 0) return words;
  if (["done", "down"].includes(name) && rest.length <= 1 && rest.every((word) => word === "--yes")) return words;
  return undefined;
}

interface Session { ip: string; expiresAt: number }
/** What reconcile last saw: desktop sessions per running box, and the name of every box. */
interface Seen { desktops: Record<string, Session[]>; boxes: string[] }

const seenFile = (cfg: Config): string => `${cfg.home}/.local/state/devbox/seen.json`;
const offeredFile = (cfg: Config): string => `${cfg.home}/.local/state/devbox/offered.json`;

function readJson<T>(path: string, fallback: T): T {
  try { return { ...fallback, ...JSON.parse(readFileSync(path, "utf8")) }; } catch { return fallback; }
}

/** The desktop app sessions in `t3 auth session list --json` output. */
export function desktopSessions(json: string): Session[] {
  let list: unknown;
  try { list = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw) => {
    const session = raw as { client?: { deviceType?: unknown; ipAddress?: unknown }; expiresAt?: unknown };
    if (session?.client?.deviceType !== "desktop" || typeof session.client.ipAddress !== "string") return [];
    return [{ ip: session.client.ipAddress, expiresAt: typeof session.expiresAt === "string" ? Date.parse(session.expiresAt) || 0 : 0 }];
  });
}

/** Whether the desktop app at `ip` holds a session on a box that lasts past the renewal window. */
export const paired = (sessions: Session[] | undefined, ip: string, at = Date.now()): boolean =>
  (sessions ?? []).some((session) => session.ip === ip && session.expiresAt - at > RENEW_DESKTOP_MS);

const isUp = (box: Sandbox): boolean => !["stopped", "stopping", "deleted", "failed", "error"].includes(box.state);

/** Each box key's ids and the soonest expiry among them, by key name. */
async function boxKeys(): Promise<Map<string, { ids: string[]; expiresAt: number }>> {
  const listed = await boat(["api-key", "list"]);
  if (!listed.ok || !Array.isArray(listed.data?.apiKeys)) die("cannot list Boat keys");
  const keys = new Map<string, { ids: string[]; expiresAt: number }>();
  for (const raw of listed.data.apiKeys as { id?: unknown; name?: unknown; expiresAt?: unknown }[]) {
    if (typeof raw?.name !== "string" || typeof raw.id !== "string") continue;
    const expires = typeof raw.expiresAt === "string" ? Date.parse(raw.expiresAt) : Number.POSITIVE_INFINITY;
    const entry = keys.get(raw.name) ?? { ids: [], expiresAt: Number.POSITIVE_INFINITY };
    entry.ids.push(raw.id);
    entry.expiresAt = Math.min(entry.expiresAt, Number.isNaN(expires) ? Number.POSITIVE_INFINITY : expires);
    keys.set(raw.name, entry);
  }
  return keys;
}

/** Put one running box right. Returns its desktop sessions. */
async function reconcileBox(cfg: Config, box: Sandbox, keys: Awaited<ReturnType<typeof boxKeys>>, links: unknown): Promise<Session[]> {
  const check = await sshBox(cfg, box.name,
    'if grep -q "^DEVBOX_FLEET_KEY=" "$HOME/.config/devbox/env" 2>/dev/null; then echo fleet; else echo nofleet; fi; t3 auth session list --json',
    { stdout: "pipe", stderr: "ignore", timeoutMs: 30_000 });
  const [mark, ...json] = check.stdout.split("\n");
  if (mark !== "fleet" && mark !== "nofleet") throw new Error("not reachable over SSH");
  const fleetKey = cfg.get("DEVBOX_FLEET_KEY");
  if (mark === "nofleet" && fleetKey !== undefined) {
    if (await deliverFleetKey(cfg, box.name, fleetKey)) log(`${box.name}: fleet key added`);
    else warn(`${box.name}: could not add the fleet key`);
  }
  const key = keys.get(keyName(box.name));
  if (key === undefined || key.expiresAt - Date.now() < RENEW_KEY_MS) {
    if (!(await grantBoxKey(cfg, box))) throw new Error("its Boat key could not be renewed");
    for (const id of key?.ids ?? []) await boat(["api-key", "revoke", id]);
  }
  if (!linkFresh(links, tailnetHost(cfg, box.name)) && !(await linkBox(cfg, box.name))) warn(`${box.name}: T3 link failed`);
  return desktopSessions(json.join("\n"));
}

/**
 * On the controller, every five minutes: give each running feature box a
 * Boat key that keeps working, the fleet key and a fresh T3 link, record its
 * desktop sessions for `desktop`, and drop T3 links to boxes that are gone.
 * One box failing never stops the others.
 */
export async function reconcile(cfg: Config, args: string[]): Promise<void> {
  if (args.length) return say("usage: devbox reconcile   (on the controller; its timer runs it every five minutes)");
  if (!isController(cfg)) die("devbox reconcile runs on the controller");
  const boxes = (await listBoxes()) ?? die("cannot list Boat boxes");
  const members = fleetMembers(cfg, boxes);
  const keys = await boxKeys();
  const links = await t3Environments();
  const before = readJson<Seen>(seenFile(cfg), { desktops: {}, boxes: [] });
  const seen: Seen = { desktops: {}, boxes: boxes.map((box) => box.name) };
  for (const box of members) {
    if (!isUp(box)) {
      if (before.desktops[box.name]) seen.desktops[box.name] = before.desktops[box.name]!;
      continue;
    }
    try { seen.desktops[box.name] = await reconcileBox(cfg, box, keys, links); }
    catch (error) { warn(`${box.name}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  // A box that was here last time and is gone now was deleted outside devbox done.
  const gone = new Set(before.boxes.filter((name) => !seen.boxes.includes(name)));
  for (const raw of Array.isArray(links) ? links : []) {
    const env = raw as { environmentId?: unknown; urls?: unknown };
    const hosts = (Array.isArray(env.urls) ? env.urls : []).map((url) => { try { return new URL(String(url)).hostname; } catch { return ""; } });
    const name = hosts.map((host) => host.split(".")[0] ?? "").find((n) => gone.has(n));
    if (name === undefined || typeof env.environmentId !== "string") continue;
    if (await succeeds(["t3", "environment", "unlink", env.environmentId])) log(`${name}: T3 link removed (box deleted)`);
  }
  writePrivate(seenFile(cfg), JSON.stringify(seen));
}

/** On the controller, for the gate: pairing links for every running box this client's desktop app lacks. */
async function offer(cfg: Config): Promise<void> {
  const ip = (process.env.SSH_CONNECTION ?? "").split(" ")[0] ?? "";
  if (!/^(100\.|fd7a:115c:a1e0:)/.test(ip)) die("desktop pairing is offered to tailnet clients only");
  const seen = readJson<Seen>(seenFile(cfg), { desktops: {}, boxes: [] });
  const offered = readJson<Record<string, number>>(offeredFile(cfg), {});
  const boxes = (await listBoxes()) ?? die("cannot list Boat boxes");
  const offers: { name: string; pairingUrl: string }[] = [];
  for (const box of fleetMembers(cfg, boxes).filter(isUp)) {
    const key = `${box.name} ${ip}`;
    if (paired(seen.desktops[box.name], ip) || Date.now() - (offered[key] ?? 0) < OFFER_EVERY_MS) continue;
    const code = await pairingCode(cfg, box.name);
    if (code === undefined) continue;
    offered[key] = Date.now();
    offers.push({ name: box.name, pairingUrl: `http://${tailnetHost(cfg, box.name)}:${T3_PORT}/pair#token=${code}` });
  }
  writePrivate(offeredFile(cfg), JSON.stringify(offered));
  say(JSON.stringify(offers));
}

const AGENT = "dev.cecilia.devbox-desktop";
/** The LaunchAgent the first gateway version installed; `--install` replaces it. */
const OLD_AGENT = "dev.cecilia.devbox-desktop-pairing";
const APP = "/Applications/T3 Code \\(Beta\\)\\.app/Contents/MacOS/T3 Code \\(Beta\\)";

const plistString = (text: string): string => `<string>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</string>`;

/** On a Mac: run `devbox desktop` every minute through launchd, replacing the older agent. */
async function installAgent(cfg: Config): Promise<void> {
  if (process.platform !== "darwin") die("devbox desktop --install runs on a Mac");
  const domain = `gui/${await userId()}`;
  const agents = `${cfg.home}/Library/LaunchAgents`;
  await run(["launchctl", "bootout", `${domain}/${OLD_AGENT}`], { stderr: "ignore" });
  rmSync(`${agents}/${OLD_AGENT}.plist`, { force: true });
  rmSync(`${cfg.home}/.local/lib/devbox/mac-desktop-pairing.py`, { force: true });
  const bun = which("bun");
  const path = [...(bun ? [dirname(bun)] : []), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const logFile = `${cfg.home}/Library/Logs/devbox-desktop.log`;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${plistString(AGENT)}
  <key>ProgramArguments</key><array>${plistString(selfPath())}${plistString("desktop")}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key>${plistString(path)}<key>HOME</key>${plistString(cfg.home)}</dict>
  <key>StartInterval</key><integer>60</integer>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key>${plistString("Aqua")}
  <key>StandardOutPath</key>${plistString(logFile)}
  <key>StandardErrorPath</key>${plistString(logFile)}
</dict></plist>
`;
  const file = `${agents}/${AGENT}.plist`;
  writeFileSync(file, plist);
  await run(["launchctl", "bootout", `${domain}/${AGENT}`], { stderr: "ignore" });
  await must(["launchctl", "bootstrap", domain, file]);
  log(`desktop pairing runs every minute while T3 Code is open; log: ${logFile}`);
}

/**
 * Desktop pairing. On a Mac (launchd runs it every minute): when T3 Code is
 * open, ask the controller which running boxes this desktop app has no
 * session on, and open each pairing link in the app. The boxes' own session
 * lists decide, so nothing is recorded here and a box made anywhere is
 * paired, re-paired after a connection is removed, and renewed before its
 * session runs out. On the controller, through the gate: answer that.
 */
export async function desktop(cfg: Config, args: string[]): Promise<void> {
  if (isController(cfg)) return offer(cfg);
  if (args[0] === "--install") return installAgent(cfg);
  if (args.length) return say("usage: devbox desktop [--install]   (on a Mac with T3 Code)");
  if (process.platform !== "darwin") die("devbox desktop runs on a Mac with T3 Code");
  if (!(await succeeds(["pgrep", "-fx", APP]))) return;
  const asked = await run([...gateSsh(cfg), "desktop"], { stdout: "pipe", stderr: "pipe", timeoutMs: 120_000 });
  if (!asked.ok) die(`the controller did not answer: ${asked.stderr.split("\n")[0] || `exit ${asked.code}`}`);
  for (const { name, pairingUrl } of JSON.parse(asked.stdout) as { name: string; pairingUrl: string }[]) {
    if (!FEATURE.test(name) || !pairingUrl.startsWith(`http://${name}.${cfg.tsDomain}:${T3_PORT}/pair#token=`)) continue;
    if ((await run(["open", "-g", "-a", "T3 Code (Beta)", `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`])).ok) log(`T3 desktop: pairing ${name}`);
  }
}
