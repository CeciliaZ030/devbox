import assert from "node:assert/strict";
import worker from "./worker.mjs";
const env = {SANDBOX_ID:"sbx_fixture", DAYTONA_API_KEY:"fixture",
  EDGE_HOST:"gateway.example.invalid", PREVIEW_ORIGIN:"https://18081-x.ash-1.daytonaproxy03.net"};
let calls = 0, mints = 0;
globalThis.fetch = async (target, init) => {
  if (target === "https://api.daytona.com/sandboxes/sbx_fixture/access-token") {
    ++mints;
    assert.deepEqual(JSON.parse(init.body), {operations:[],ports:[18081],ttl_seconds:600});
    return Response.json({access_token:"test-only", operations:[], ports:[18081],
      expires_at:new Date(Date.now()+600000).toISOString()});
  }
  ++calls;
  assert.equal(target, env.PREVIEW_ORIGIN+"/mcp");
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers.get("authorization"), "Bearer t3-fixture");
  assert.equal(init.headers.get("X-Daytona-Preview-Token"), "test-only");
  assert(!init.headers.has("x-forwarded-host"));
  if (calls === 2) throw Error();
  return new Response("denied", {status:401, headers:{"WWW-Authenticate":"Bearer"}});
};
const req = path => worker.fetch(new Request("https://"+env.EDGE_HOST+path, {
  method:"POST", headers:{authorization:"Bearer t3-fixture","X-Daytona-Preview-Token":"untrusted",
    "x-forwarded-host":"malicious.invalid"},body:"{}"}),env);
for (const path of ["/", "/mcp?daytona_token=bad", "/api/auth/session", "//evil.invalid", "/assets/file.js"]) {
  assert.equal((await req(path)).status,404);
}
const response=await req("/mcp");
assert.equal(response.status,401);
assert.equal(response.headers.get("www-authenticate"),"Bearer");
assert.equal((await req("/mcp")).status,503);
assert.equal(calls,2);
assert.equal(mints,1);
console.log("Worker fixture passed");
