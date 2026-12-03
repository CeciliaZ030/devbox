import { describe, expect, test } from "bun:test";
import { linkFresh, meshCandidates, withMeshLine } from "../../src/commands/mesh";
import { claudeTokenLine, withClaudeToken } from "../../src/commands/auth";

const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixture";

describe("mesh authorized_keys", () => {
  test("adds one tailnet-only mesh line and keeps other keys", () => {
    const out = withMeshLine("ssh-ed25519 AAAAother ascii-sandbox\n", `${PUB} some-comment`);
    expect(out).toBe(`ssh-ed25519 AAAAother ascii-sandbox\nfrom="100.64.0.0/10,fd7a:115c:a1e0::/48" ${PUB} devbox-mesh\n`);
  });
  test("replaces an older mesh line instead of adding a second", () => {
    const once = withMeshLine("", "ssh-ed25519 AAAAold");
    const twice = withMeshLine(once, PUB);
    expect(twice.match(/devbox-mesh/g)?.length).toBe(1);
    expect(twice).toContain(PUB);
    expect(twice).not.toContain("AAAAold");
  });
});

describe("mesh peers", () => {
  const peer = (dns: string, extra: Record<string, unknown> = {}) => ({
    DNSName: `${dns}.example.ts.net.`, Online: true, OS: "linux", Tags: ["tag:devbox"], TailscaleIPs: ["100.1.2.3", "fd7a::1"], ...extra,
  });
  test("keeps online tagged Linux boxes and skips self, exit nodes, offline and untagged hosts", () => {
    const status = { Peer: {
      a: peer("feature-a"),
      self: peer("me"),
      vpn: peer("china-vpn-frankfurt"),
      exit: peer("exit", { ExitNodeOption: true }),
      off: peer("sleepy", { Online: false }),
      mac: peer("mac", { OS: "macOS" }),
      plain: peer("plain", { Tags: undefined }),
    } };
    expect(meshCandidates(status, "me")).toEqual([{ name: "feature-a", ip: "100.1.2.3" }]);
  });
});

describe("mesh link renewal", () => {
  const at = Date.parse("2026-12-02T00:00:00Z");
  const env = (expiresAt: string) => [{ urls: ["http://feature-a.example.ts.net:3773"], expiresAt }];
  test("a link that expires soon is renewed, a fresh one is kept", () => {
    expect(linkFresh(env("2026-12-30T00:00:00Z"), "feature-a.example.ts.net", at)).toBe(true);
    expect(linkFresh(env("2026-12-05T00:00:00Z"), "feature-a.example.ts.net", at)).toBe(false);
    expect(linkFresh(env("2026-12-30T00:00:00Z"), "feature-b.example.ts.net", at)).toBe(false);
    expect(linkFresh("nope", "feature-a.example.ts.net", at)).toBe(false);
  });
});

describe("claude setup-token", () => {
  test("accepts setup-tokens only", () => {
    expect(claudeTokenLine(" sk-ant-oat01-abc_DEF-123\n")).toBe("CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-abc_DEF-123");
    for (const bad of ["sk-ant-api03-key", "sk-ant-oat01-a b", "sk-ant-oat01-$(x)"]) expect(() => claudeTokenLine(bad)).toThrow();
  });
  test("replaces the old token, commented or exported, and keeps other settings", () => {
    const current = "FOO=1\n# CLAUDE_CODE_OAUTH_TOKEN=old\nexport CLAUDE_CODE_OAUTH_TOKEN=older\n";
    expect(withClaudeToken(current, "CLAUDE_CODE_OAUTH_TOKEN=new")).toBe("FOO=1\nCLAUDE_CODE_OAUTH_TOKEN=new\n");
  });
});
