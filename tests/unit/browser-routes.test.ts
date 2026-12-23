import { expect, test } from "bun:test";
import { browserRoutes } from "../../src/commands/browser-routes";
import { gateCommand } from "../../src/commands/controller";
import { loadConfig } from "../../src/core/config";

const cfg = loadConfig({ HOME: "/home/user", DEVBOX_CONFIG: "/nonexistent" });
const box = { name: "work", state: "idle", id: "bx_old", type: "large" };
const host = "work." + cfg.tsDomain;
const link = { urls: [`http://${host}:3773`], environmentId: "env" };
const peer = { ID: "node", Online: true, OS: "linux", Tags: ["tag:devbox"], DNSName: host + ".", TailscaleIPs: ["100.64.1.1"] };
const status = { Peer: { peer } };

test("only linked running feature peers are published, never through the SSH gate", () => {
  expect(gateCommand(cfg, "browser-routes")).toBeUndefined();
  expect(browserRoutes(cfg, [box], [link], status)).toEqual([
    { name: "work", box: "bx_old", node: "node", environment: "env", ip: "100.64.1.1" },
  ]);
  for (const boxes of [[], [box, box], [{ ...box, state: "stopped" }], [{ ...box, state: "unknown" }]]) {
    expect(browserRoutes(cfg, boxes, [link], status)).toEqual([]);
  }
  for (const links of [[], [link, link], [{ ...link, expiresAt: "2000-01-01" }], [{ ...link, urls: [`http://${host}:8080`] }]]) {
    expect(browserRoutes(cfg, [box], links, status)).toEqual([]);
  }
  for (const change of [{ Online: false }, { Tags: [] }, { ExitNodeOption: true }, { DNSName: "work.other.net." }]) {
    expect(browserRoutes(cfg, [box], [link], { Peer: { peer: { ...peer, ...change } } })).toEqual([]);
  }
  expect(browserRoutes(cfg, [{ ...box, id: "bx_new" }], [link], status)[0]?.box).toBe("bx_new");
});
