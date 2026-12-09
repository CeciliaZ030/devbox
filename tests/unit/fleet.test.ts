import { describe, expect, test } from "bun:test";
import { CONTROLLER_COMMANDS, FLEET_ACTIONS, FLEET_COMMANDS, fleetMembers, mintArgs, shim } from "../../src/commands/fleet";
import { loadConfig } from "../../src/core/config";

const cfg = loadConfig({ HOME: "/home/user", DEVBOX_CONFIG: "/nonexistent" });
const box = (name: string, id = `bx_${name}`) => ({ id, name, state: "idle", type: "large" });

describe("fleet members", () => {
  test("covers feature boxes only", () => {
    const boxes = [box("fix-login"), box("devbox"), box("china-vpn"), box("t3-gateway"), box("golden-build"), box("archive-devbox-1"), box("flash-verify"), box("", "bx_x"), box("nameless", "")];
    expect(fleetMembers(cfg, boxes).map((b) => b.name)).toEqual(["fix-login", "flash-verify"]);
  });
});

describe("fleet key", () => {
  test("never grants create, delete, keys or billing", () => {
    for (const forbidden of ["sandbox.create", "sandbox.delete", "sandbox.delete-own", "account.admin", "billing.write", "*"]) {
      expect(FLEET_ACTIONS).not.toContain(forbidden);
    }
  });
  test("the key never expires and covers the box environment plus older boxes", () => {
    expect(mintArgs("env_1", [box("a"), box("b")])).toEqual([
      "api-key", "create", "devbox-fleet", "--ttl", "never", "--actions", FLEET_ACTIONS.join(","),
      "--env", "env_1", "--sandbox", "bx_a", "--sandbox", "bx_b",
    ]);
  });
  test("the shim points boat at the fleet config and passes arguments through", () => {
    expect(shim("/home/user/.ascii/bin/boat", "/home/user/.config/devbox/fleet"))
      .toBe(`#!/bin/sh\nXDG_CONFIG_HOME='/home/user/.config/devbox/fleet' exec '/home/user/.ascii/bin/boat' "$@"\n`);
  });
  test("admin commands and sibling commands do not overlap", () => {
    for (const name of CONTROLLER_COMMANDS) expect(FLEET_COMMANDS.has(name)).toBe(false);
  });
});
