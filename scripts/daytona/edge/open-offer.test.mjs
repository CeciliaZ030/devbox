import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const path = fileURLToPath(new URL("./open-offer.swift", import.meta.url));
const src = readFileSync(path, "utf8");
const origin = "https://t3-gateway.zhangyixin319.workers.dev";
const environmentId = "c4d72f79-d60c-4f73-84c0-998821a81c2b";
const credential = "TEST_ONLY_123";
const offer = { origin, environmentId, credential };
const fixture = { offer: JSON.stringify(offer), body: JSON.stringify({ environmentId }),
  status: 200, allow: "t3code://app" };

test("Desktop link shape and fixed destination contract", () => {
  for (const s of [origin, environmentId, fixture.allow, "t3code://pair?pairingUrl=",
    "options.activates = false", "options.addsToRecentItems = false",
    "withApplicationAt: app", "completionHandler(nil)", "S_IFIFO",
    'request.setValue(desktop, forHTTPHeaderField: "Origin")',
    'http.value(forHTTPHeaderField: "Access-Control-Allow-Origin")']) assert.ok(src.includes(s), s);
  assert.doesNotMatch(src, /Process\(|NSPasteboard|\.write\(to:|print\(.*\\\(/);
  const inner = origin + "/pair#token=" + credential;
  const outer = new URL("t3code://pair?pairingUrl=" + encodeURIComponent(inner));
  assert.equal(outer.searchParams.get("pairingUrl"), inner);
  assert.equal(outer.hash, "");
});

test("Swift offline fixtures, no AppKit or network", {
  skip: spawnSync("swiftc", ["--version"]).error?.code === "ENOENT" && "swiftc unavailable"
}, () => {
  const temp = mkdtempSync(join(tmpdir(), "open-offer-test-"));
  try {
    const bin = join(temp, "fixture");
    const build = spawnSync("swiftc", ["-D", "OFFER_FIXTURE", path, "-o", bin], {encoding:"utf8"});
    assert.equal(build.status, 0, build.stderr);
    function run(input, status) {
      const result = spawnSync(bin, [], {input: JSON.stringify(input), encoding:"utf8"});
      assert.equal(result.status, status, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(!result.stderr.includes(credential));
    }
    run(fixture, 0);
    for (const change of [{origin: origin + ".invalid"}, {environmentId:"wrong"},
      {credential: credential + "&bad"}, {credential: ""}, {extra:"field"}])
      run({...fixture, offer:JSON.stringify({...offer,...change})}, 1);
    for (const change of [{allow:"*"}, {allow:null}, {status:302}, {body:"{}"},
      {body:JSON.stringify({environmentId:"wrong"})}]) run({...fixture,...change}, 1);
  } finally { rmSync(temp, {recursive:true, force:true}); }
});
