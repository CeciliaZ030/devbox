import { describe, expect, test } from "bun:test";
import { deviceFor, expectedCountry, hasExitRoutes, parseExitNodes, pickMullvad, validNode, withExitRoutes } from "../../src/commands/vpn";

const LIST = ` IP                  HOSTNAME                          COUNTRY     CITY              STATUS
 100.124.50.54       devbox.ratfish-drum.ts.net        -           -                 -
 100.90.1.2          us-nyc-wg-301.mullvad.ts.net      USA         New York, NY      offline
 100.90.1.3          us-atl-wg-001.mullvad.ts.net      USA         Atlanta, GA       -
 100.90.1.4          de-fra-wg-001.mullvad.ts.net      Germany     Frankfurt         -

# To view the complete list of exit nodes for a country, use \`tailscale exit-node list --filter=\` followed by the country.`;

describe("vpn exit nodes", () => {
  test("parses rows and skips headers and notes", () => {
    const nodes = parseExitNodes(LIST);
    expect(nodes.map((n) => n.hostname)).toEqual([
      "devbox.ratfish-drum.ts.net", "us-nyc-wg-301.mullvad.ts.net", "us-atl-wg-001.mullvad.ts.net", "de-fra-wg-001.mullvad.ts.net",
    ]);
    expect(nodes[2]).toMatchObject({ ip: "100.90.1.3", country: "USA", city: "Atlanta, GA", status: "-" });
    expect(parseExitNodes("2026/11/21 20:45:14 no exit nodes found")).toEqual([]);
  });

  test("picks a reachable Mullvad node in the country, never a tailnet box", () => {
    const nodes = parseExitNodes(LIST);
    expect(pickMullvad(nodes, "US")?.hostname).toBe("us-atl-wg-001.mullvad.ts.net");
    expect(pickMullvad(nodes, "de")?.hostname).toBe("de-fra-wg-001.mullvad.ts.net");
    expect(pickMullvad(nodes, "jp")).toBeUndefined();
    expect(pickMullvad(nodes.slice(0, 1), "us")).toBeUndefined();
  });

  test("route approval keeps existing routes and adds both exit routes once", () => {
    expect(withExitRoutes(["10.0.0.0/24"])).toEqual(["10.0.0.0/24", "0.0.0.0/0", "::/0"]);
    expect(withExitRoutes(["::/0", "0.0.0.0/0"])).toEqual(["::/0", "0.0.0.0/0"]);
    expect(hasExitRoutes(["0.0.0.0/0"])).toBe(false);
    expect(hasExitRoutes(undefined)).toBe(false);
    expect(hasExitRoutes(["0.0.0.0/0", "::/0"])).toBe(true);
  });

  test("expected egress: devbox is France, Mullvad by its prefix, other boxes unknown", () => {
    expect(expectedCountry("devbox.ratfish-drum.ts.net")).toBe("FR");
    expect(expectedCountry("fix-billing-402.ratfish-drum.ts.net")).toBeUndefined();
    expect(expectedCountry("us-atl-wg-001.mullvad.ts.net")).toBe("US");
    expect(expectedCountry("someone-else.ratfish-drum.ts.net")).toBeUndefined();
  });

  test("devices resolve by exact MagicDNS name only", () => {
    const devices = [
      { id: "mac", name: "cecilias-macbook-neo.example.ts.net." },
      { id: "dev1", name: "devbox-1.example.ts.net" },
      { id: "dev", name: "devbox.example.ts.net" },
    ];
    expect(deviceFor(devices, "devbox", "example.ts.net").id).toBe("dev");
    expect(deviceFor(devices, "cecilias-macbook-neo", "example.ts.net").id).toBe("mac");
    expect(() => deviceFor(devices, "iphone171", "example.ts.net")).toThrow("found 0");
    expect(() => deviceFor([...devices, { id: "dup", name: "devbox.example.ts.net" }], "devbox", "example.ts.net")).toThrow("found 2");
  });

  test("node names are single DNS labels", () => {
    expect(validNode("fix-billing-402")).toBe(true);
    for (const bad of ["", "-x", "a.b", "Box", "a b", "x;rm"]) expect(validNode(bad)).toBe(false);
  });
});
