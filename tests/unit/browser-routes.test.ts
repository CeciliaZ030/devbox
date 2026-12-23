import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  expect(browserRoutes(cfg, [box], [link], status)).toEqual([{ name: "work", box: "bx_old", node: "node", environment: "env", ip: "100.64.1.1" }]);
  for (const boxes of [[], [box, box], [{ ...box, state: "stopped" }], [{ ...box, state: "unknown" }]]) {
    expect(browserRoutes(cfg, boxes, [link], status)).toEqual([]);
  }
  for (const links of [[], [link, link], [{ ...link, expiresAt: "2000-01-01" }], [{ ...link, environmentId: 123 }], [{ ...link, urls: [`http://${host}:8080`] }]]) {
    expect(browserRoutes(cfg, [box], links, status)).toEqual([]);
  }
  for (const change of [{ Online: false }, { Tags: [] }, { ExitNodeOption: true }, { DNSName: "work.other.net." }, { ID: 42 }, { ID: "" }]) {
    expect(browserRoutes(cfg, [box], [link], { Peer: { peer: { ...peer, ...change } } })).toEqual([]);
  }
  expect(browserRoutes(cfg, [{ ...box, id: "bx_new" }], [link], status)?.[0]?.box).toBe("bx_new");
});

test("peer ambiguity, stale offline duplicates, and failure vs empty semantics", () => {
  const otherIp = { ...peer, ID: "node2", TailscaleIPs: ["100.64.1.2"] };
  expect(browserRoutes(cfg, [box], [link], { Peer: { a: peer, b: otherIp } })).toEqual([]);
  expect(browserRoutes(cfg, [box], [link], { Peer: { a: peer, b: { ...otherIp, Tags: [], OS: "macOS" } } })).toEqual([]);
  expect(browserRoutes(cfg, [box], [link], { Peer: { a: peer, stale: { ...peer, ID: "old", Online: false } } })).toEqual([
    { name: "work", box: "bx_old", node: "node", environment: "env", ip: "100.64.1.1" },
  ]);
  expect(browserRoutes(cfg, [], [], { Peer: null })).toEqual([]);
  for (const out of [browserRoutes(cfg, undefined, [link], status), browserRoutes(cfg, [box], undefined, status), browserRoutes(cfg, [box], [link], {}), browserRoutes(cfg, [box], [link], { Peer: [] })]) expect(out).toBeUndefined();
});

test("CLI exits nonzero without publishing [] on failure and withdraws on valid empty list", () => {
  const dir = mkdtempSync(join(tmpdir(), "devbox-routes."));
  try {
    for (const [n, s] of [["boat", 'printf \'{"sandboxes":[]}\\n\''], ["tailscale", 'printf \'%s\\n\' "$TS"'], ["t3", 'printf \'%s\\n\' "$T3"; exit "${T3C:-0}"']] as const) {
      writeFileSync(join(dir, n), `#!/bin/sh\n${s}\n`); chmodSync(join(dir, n), 0o755);
    }
    const run = (env: Record<string, string | undefined>) => Bun.spawnSync([process.execPath, "bin/devbox", "browser-routes"], {
      cwd: join(import.meta.dir, "../.."), env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DEVBOX_ROLE: "controller", DEVBOX_CONFIG: "/nonexistent", ...env },
    });
    for (const bad of [{ TS: '{"Peer":{}}', T3: "[]", T3C: "1" }, { TS: '{"Peer":{}}', T3: "bad" }, { TS: '{"Peer":{}}', T3: "{}" }, { TS: "{}", T3: "[]" }]) {
      const r = run(bad); expect([r.exitCode !== 0, r.stdout.toString()]).toEqual([true, ""]);
    }
    const ok = run({ TS: '{"Peer":null}', T3: "[]" }); expect([ok.exitCode, ok.stdout.toString().trim()]).toEqual([0, "[]"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
