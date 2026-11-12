import { describe, expect, test } from "bun:test";
import { subscriptionCache } from "../../src/commands/auth";
import { devicesFor } from "../../src/tailscale";
import { pointsAt } from "../../src/box";

describe("subscription provisioning", () => {
  test("requires a subscription access token and rejects API billing", () => {
    expect(subscriptionCache('{"auth_mode":"chatgpt","tokens":{"access_token":"fixture"}}')).toBe(true);
    for (const text of ["invalid", "{}", '{"OPENAI_API_KEY":"key"}', '{"auth_mode":"apikey","tokens":{"access_token":"token"}}']) {
      expect(subscriptionCache(text)).toBe(false);
    }
  });
});

test("cleanup only matches the exact device name", () => {
  expect(devicesFor([
    { id: "target", name: "scratch.example.ts.net." },
    { id: "other", name: "scratch-1.example.ts.net" },
    { id: "foreign", name: "scratch.other.ts.net" },
  ], "scratch.example.ts.net").map(d => d.id)).toEqual(["target"]);
  expect(pointsAt(["http://scratch.example.ts.net:3773"], "scratch.example.ts.net")).toBe(true);
  expect(pointsAt(["http://scratch.example.ts.net.evil.invalid"], "scratch.example.ts.net")).toBe(false);
});

test("active-run guard reads SQLite and refuses missing or active state", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/devbox-active-`);
  const guard = new URL("../../src/assets/check-active.py", import.meta.url).pathname;
  const check = () => Bun.spawnSync(["python3", guard, dir], { stdout: "pipe", stderr: "pipe" }).exitCode;
  try {
    expect(check()).not.toBe(0);
    expect(Bun.spawnSync(["python3", "-c", `import sqlite3, pathlib, sys
p=pathlib.Path(sys.argv[1]); (p/'userdata').mkdir()
c=sqlite3.connect(p/'userdata/statev2.sqlite')
c.execute('CREATE TABLE orchestration_v2_projection_runs (status TEXT)')
c.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('completed')")
c.commit()`, dir]).exitCode).toBe(0);
    expect(check()).toBe(0);
    Bun.spawnSync(["python3", "-c", `import sqlite3,sys
c=sqlite3.connect(sys.argv[1]+'/userdata/statev2.sqlite')
c.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('running')")
c.commit()`, dir]);
    expect(check()).not.toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
