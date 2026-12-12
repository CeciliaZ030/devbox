import { describe, expect, test } from "bun:test";
import { desktopSessions, gateCommand, paired } from "../../src/commands/controller";
import { loadConfig } from "../../src/core/config";

const cfg = loadConfig({ HOME: "/home/user", DEVBOX_CONFIG: "/nonexistent" });

describe("controller gate", () => {
  test("runs the lifecycle a client may ask for", () => {
    for (const command of ["sync --all --status", "sync fix-login", "sync fix-login --dry-run", "list", "desktop", "golden", "golden --warm", "new fix-login", "stop fix-login",
      "resume fix-login", "enroll fix-login", "done fix-login", "done fix-login --yes", "down fix-login --yes"]) {
      expect(gateCommand(cfg, ` ${command}\n`)).toEqual(command.split(" "));
    }
  });
  test("refuses force, appliances, odd names and anything else", () => {
    for (const command of ["sync china-vpn", "sync --all --force", "sync bad;id", "sync --all extra", "", "done fix-login --force", "down fix-login --yes --force", "new t3-gateway", "stop china-vpn",
      "resume devbox", "new golden-build", "new Fix", "new -rf", "new a;b", "new fix-login extra", "list --all",
      "fleet --mint", "reconcile", "op read x", "gate", "stack fix-login", "new $(id)", "golden --cold"]) {
      expect(gateCommand(cfg, command)).toBeUndefined();
    }
  });
});

describe("desktop pairing", () => {
  const sessions = desktopSessions(JSON.stringify([
    { client: { deviceType: "desktop", ipAddress: "100.93.100.64" }, expiresAt: "2027-01-08T06:06:31.024Z" },
    { client: { deviceType: "bot", ipAddress: "100.93.100.64" }, expiresAt: "2027-01-07T10:23:10.061Z" },
    { client: { deviceType: "desktop", ipAddress: "100.1.2.3" }, expiresAt: "2026-12-10T00:00:00Z" },
  ]));
  const at = Date.parse("2026-12-09T00:00:00Z");
  test("keeps only desktop app sessions", () => {
    expect(sessions.map((s) => s.ip)).toEqual(["100.93.100.64", "100.1.2.3"]);
    expect(desktopSessions("not json")).toEqual([]);
  });
  test("a Mac is paired only with its own session that outlasts the renewal window", () => {
    expect(paired(sessions, "100.93.100.64", at)).toBe(true);
    expect(paired(sessions, "100.1.2.3", at)).toBe(false);
    expect(paired(sessions, "100.9.9.9", at)).toBe(false);
    expect(paired(undefined, "100.93.100.64", at)).toBe(false);
  });
});
