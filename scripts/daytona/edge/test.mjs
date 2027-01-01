import assert from "node:assert/strict";
import worker from "./worker.mjs";
import { readFileSync } from "node:fs";
const config = readFileSync(new URL("./wrangler.toml", import.meta.url), "utf8");
assert.match(config, /^compatibility_flags\s*=.*"fetch_redirect_error"/m);
const hits = [];
for (const name of ["DISCOVERY_LIMIT", "REGISTRATION_LIMIT"]) {
  assert.ok(config.includes('name = "' + name + '"'));
}
const env = {SANDBOX_ID:"sbx_fixture", DAYTONA_API_KEY:"fixture",
  EDGE_HOST:"gateway.example.invalid", PREVIEW_ORIGIN:"https://18081-x.ash-1.daytonaproxy03.net"};
let calls = 0, mints = 0;
globalThis.fetch = async (target, init) => {
  if (target === "https://api.daytona.com/sandboxes/sbx_fixture/access-token") {
    assert.equal(init.redirect, "error");
    ++mints;
    assert.deepEqual(JSON.parse(init.body), {operations:[],ports:[18081],ttl_seconds:600});
    return Response.json({access_token:"test-only", operations:[], ports:[18081],
      expires_at:new Date(Date.now()+600000).toISOString()});
  }
  ++calls;
  assert.equal(target, env.PREVIEW_ORIGIN+"/mcp");
  assert.equal(init.redirect, "manual");
  assert(!init.headers.has("authorization"));
  assert.equal(init.headers.get("X-T3-Edge-Authorization"), "Bearer t3-fixture");
  assert.equal(init.headers.get("X-Daytona-Preview-Token"), "test-only");
  assert(!init.headers.has("x-forwarded-host"));
  if (calls === 2) throw Error();
  return new Response("denied", {status:401, headers:{"WWW-Authenticate":"Bearer","X-T3-Edge-Authorization":"never-return"}});
};
const req = path => worker.fetch(new Request("https://"+env.EDGE_HOST+path, {
  method:"POST", headers:{authorization:"Bearer t3-fixture","X-T3-Edge-Authorization":"spoofed","X-Daytona-Preview-Token":"untrusted",
    "x-forwarded-host":"malicious.invalid"},body:"{}"}),env);
for (const path of ["/", "/mcp?daytona_token=bad", "/api/auth/session", "//evil.invalid", "/assets/file.js"]) {
  assert.equal((await req(path)).status,404);
}
for (const name of ["DISCOVERY_LIMIT", "REGISTRATION_LIMIT"]) {
  env[name] = {limit: async ({key}) => {
    assert.equal(key, "192.0.2.1");
    hits.push(name);
    return {success:false};
  }};
}
const edgeRequest = (path, method) => worker.fetch(new Request("https://"+env.EDGE_HOST+path,
  {method, headers:{"CF-Connecting-IP":"192.0.2.1"}}), env);
for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource",
                    "/.well-known/oauth-protected-resource/mcp", "/oauth/mcp/register"]) {
  const denied = await edgeRequest(path, path.startsWith("/oauth/") ? "POST" : "GET");
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get("Retry-After"), "60");
}
assert.deepEqual(hits, ["DISCOVERY_LIMIT","DISCOVERY_LIMIT","DISCOVERY_LIMIT","REGISTRATION_LIMIT"]);
assert.equal(mints,0);
assert.equal(calls,0);
const response=await req("/mcp");
assert.equal(response.status,401);
assert.equal(response.headers.get("www-authenticate"),"Bearer");
assert(!response.headers.has("X-T3-Edge-Authorization"));
assert.equal((await req("/mcp")).status,503);
assert.equal(calls,2);
assert.equal(mints,1);
env.DISCOVERY_LIMIT.limit = async () => ({success:true});
globalThis.fetch = async target => {
  assert.equal(target, env.PREVIEW_ORIGIN+"/.well-known/oauth-authorization-server");
  return new Response("ok");
};
assert.equal((await edgeRequest("/.well-known/oauth-authorization-server","GET")).status,200);
// T3's root loader runs before the consent surface, even for an unpaired browser.
const consent = [
  ["GET", "/connect-agent?client_id=fixture&state=opaque"],
  ["GET", "/assets/ownerWindow-yERPV0Qm.js"],
  ["GET", "/api/auth/session"],
  ["POST", "/oauth/mcp/approval"],
  ["POST", "/oauth/mcp/decision"],
];
let step = 0;
globalThis.fetch = async (target, init) => {
  const [method, path] = consent[step++];
  assert.equal(target, env.PREVIEW_ORIGIN + path);
  assert.equal(init.method, method);
  return Response.json(path === "/api/auth/session" ? {authenticated:false} : {});
};
for (const [method, path] of consent) {
  const response = await edgeRequest(path, method);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  if (path === "/api/auth/session") assert.equal((await response.json()).authenticated, false);
}
for (const path of ["/api/auth/session/", "/api/auth/sessions", "/api/auth/browser-session",
                    "/api/auth/pairing", "/api/auth/session/anything", "/ws"]) {
  assert.equal((await edgeRequest(path, "GET")).status, 404);
  assert.equal((await edgeRequest(path, "POST")).status, 404);
}
assert.equal(step, consent.length);
// Preview consumes Authorization. Model the private hop and check that
// supplying the internal header directly never grants a bearer.
for (const [path, auth, expected] of [
  ["/mcp", null, null], ["/mcp", "Basic bogus", null],
  ["/mcp", "Bearer a, Bearer b", null], ["/mcp", "bearer valid", "bearer valid"],
  ["/oauth/mcp/token", "Bearer unrelated", null],
]) {
  const headers = new Headers({"X-T3-Edge-Authorization":"Bearer forged"});
  if (auth) headers.set("Authorization", auth);
  globalThis.fetch = async (_, init) => {
    assert(!init.headers.has("Authorization"));
    assert.equal(init.headers.get("X-T3-Edge-Authorization"), expected);
    return new Response(null, {status:204});
  };
  assert.equal((await worker.fetch(new Request("https://"+env.EDGE_HOST+path,
    {method:"POST",headers}),env)).status,204);
}
// Stateless requests need both routing headers. The name can be encoded.
const routeHeaders = {"Mcp-Method":"tools/call", "Mcp-Name":"test%2Fname",
  "MCP-Protocol-Version":"2026-07-28"};
for (const path of ["/mcp", "/oauth/mcp/token"]) {
  globalThis.fetch = async (_, init) => {
    for (const name of ["Mcp-Method", "Mcp-Name"]) {
      assert.equal(init.headers.get(name), path === "/mcp" ? routeHeaders[name] : null);
    }
    assert.equal(init.headers.get("MCP-Protocol-Version"), "2026-07-28");
    return Response.json({ok:true});
  };
  assert.equal((await worker.fetch(new Request("https://"+env.EDGE_HOST+path,
    {method:"POST", headers:routeHeaders}),env)).status,200);
}
const warnings=[], tasks=[];
const warn = console.warn;
try {
  console.warn = (...args) => warnings.push(args);
  for (const msg of ["Mcp-Method header does not match request method", "session private-fixture", "private-fixture"]) {
    globalThis.fetch = async () => Response.json({error:{message:msg}}, {status:400});
    const result = await worker.fetch(new Request("https://"+env.EDGE_HOST+"/mcp",
      {method:"POST"}),env,{waitUntil: t=>tasks.push(t)});
    assert.equal(result.status,400);
    assert.equal((await result.json()).error.message,msg);
  }
  globalThis.fetch = async () => new Response(null, {status:400});
  assert.equal((await worker.fetch(new Request("https://"+env.EDGE_HOST+"/mcp",
    {method:"POST", headers:routeHeaders}),env,{})).status,400);
  await Promise.all(tasks);
} finally { console.warn = warn; }
assert.deepEqual(warnings.flat().sort(), ["MCP 400: method 0000", "MCP 400: non-json 0111",
  "MCP 400: other 0000", "MCP 400: session 0000"]);
console.log("Worker fixture passed");

// Signed attachment upload: POST only, one claims.signature segment, no traversal.
{
  const seen = [];
  globalThis.fetch = async (target, init) => {
    if (target === "https://api.daytona.com/sandboxes/sbx_fixture/access-token") {
      return Response.json({access_token:"test-only", operations:[], ports:[18081],
        expires_at:new Date(Date.now()+600000).toISOString()});
    }
    seen.push({target, method: init.method, type: init.headers.get("content-type"),
      auth: init.headers.get("X-T3-Edge-Authorization"), body: await new Response(init.body).text()});
    return new Response("Not Found", {status:404, headers:{"content-type":"text/plain"}});
  };
  const token = "eyJ2ZXJzaW9uIjoxfQ.t8r5Nv4Kt2GuZUFh9QfBjHOL6vP5yTG6UZqkvgJFYtY";
  const up = (path, method="POST") => worker.fetch(new Request("https://"+env.EDGE_HOST+path,
    {method, headers:{"content-type":"image/jpeg", authorization:"Bearer nope"}, ...(method==="POST"?{body:"jpegbytes"}:{})}), env);
  const ok = await up("/api/attachments/upload/" + token);
  assert.equal(ok.status, 404);
  assert.equal(await ok.text(), "Not Found");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].target, env.PREVIEW_ORIGIN + "/api/attachments/upload/" + token);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].type, "image/jpeg");
  assert.equal(seen[0].auth, null);
  assert.equal(seen[0].body, "jpegbytes");
  for (const method of ["GET", "PUT", "DELETE", "HEAD"]) {
    assert.equal((await up("/api/attachments/upload/" + token, method)).status, 404, method);
  }
  for (const path of [
    "/api/attachments/upload/", "/api/attachments/upload",
    "/api/attachments/upload/../mcp",
    "/api/attachments/upload/%2e%2e/mcp", "/api/attachments/upload/a%2Fb.sig",
    "/api/attachments/upload/a%2fb.sig", "/api/attachments/upload/a.b%2f..%2fmcp",
    "/api/attachments/upload/a.b/extra", "/api/attachments/upload//a.b",
    "/api/attachments/upload/a%5Cb.sig", "/api/attachments/upload/%61.%62",
    "/api/attachments/uploads/a.b", "/api/attachments/upload/a.b?daytona_token=x", "/api/foo",
  ]) {
    assert.equal((await up(path)).status, 404, path);
  }
  // An unsigned or malformed single segment is forwarded so T3 itself rejects it.
  for (const path of ["/api/attachments/upload/x", "/api/attachments/upload/a.b.c"]) {
    const before = seen.length;
    assert.equal((await up(path)).status, 404, path);
    assert.equal(seen.length, before + 1, path);
    assert.equal(seen.at(-1).target, env.PREVIEW_ORIGIN + path);
  }
  assert.equal(seen.length, 3, "blocked upload requests must not reach the preview");
  console.log("Upload route fixture passed");
}
