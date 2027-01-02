import assert from "node:assert/strict";
import worker from "./worker.mjs";
import { readFileSync } from "node:fs";
const config = readFileSync(new URL("./wrangler.toml", import.meta.url), "utf8");
assert.match(config, /^compatibility_flags\s*=.*"fetch_redirect_error"/m);
const hits = [];
for (const name of ["DISCOVERY_LIMIT", "REGISTRATION_LIMIT", "CONTROL_LIMIT"]) {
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

// Control plane HMAC auth, rate limiting, body limit, scopes, and header hygiene.
{
  const caddyfile = readFileSync(new URL("./Caddyfile", import.meta.url), "utf8");
  assert.ok(caddyfile.includes("@control"), "Caddyfile must define @control matcher");
  assert.ok(caddyfile.includes("header X-Devbox-Control-Auth *"), "Caddyfile must require X-Devbox-Control-Auth");
  assert.ok(caddyfile.includes("header_down -X-Devbox-Control-Auth"), "Caddyfile must strip X-Devbox-Control-Auth downstream");

  const enc = new TextEncoder();
  const toHex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  async function signControl(secret, ts, method, pathname, bodyStr = "") {
    const raw = enc.encode(bodyStr);
    const bodyHash = toHex(await crypto.subtle.digest("SHA-256", raw));
    const canonical = `${ts}.${method}.${pathname}.${bodyHash}`;
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = toHex(await crypto.subtle.sign("HMAC", key, enc.encode(canonical)));
    return "v1=" + sig;
  }

  let controlMints = 0;
  let controlSeen = [];
  const controlEnv = {
    SANDBOX_ID: "sbx_control_fixture",
    DAYTONA_API_KEY: "fixture",
    EDGE_HOST: "gateway.example.invalid",
    PREVIEW_ORIGIN: "https://18081-ctrl.ash-1.daytonaproxy03.net",
    CONTROL_INTERNAL_TOKEN: "internal-secret-fixture",
    CONTROL_CALLER_KEYS: JSON.stringify({
      dottie: { key: "dottie-secret-fixture", scopes: ["provision", "read", "stop", "resume", "done"] },
      reader: { key: "reader-secret-fixture", scopes: ["read"] },
    }),
    CONTROL_LIMIT: { limit: async () => ({ success: true }) },
  };

  globalThis.fetch = async (target, init) => {
    if (target === "https://api.daytona.com/sandboxes/sbx_control_fixture/access-token") {
      ++controlMints;
      return Response.json({
        access_token: "ctrl-preview-token",
        operations: [],
        ports: [18081],
        expires_at: new Date(Date.now() + 600000).toISOString(),
      });
    }
    controlSeen.push({
      target,
      method: init.method,
      auth: init.headers.get("X-Devbox-Control-Auth"),
      caller: init.headers.get("X-Devbox-Verified-Caller"),
      preview: init.headers.get("X-Daytona-Preview-Token"),
      authorization: init.headers.get("Authorization"),
      body: init.body ? new TextDecoder().decode(init.body) : "",
    });
    return Response.json({ ok: true }, {
      status: 202,
      headers: {
        "X-Devbox-Control-Auth": "must-strip",
        "X-Devbox-Verified-Caller": "must-strip",
        "X-Daytona-Preview-Token": "must-strip",
      },
    });
  };

  const nowTs = String(Math.floor(Date.now() / 1000));

  // Rate limit blocks before minting.
  controlEnv.CONTROL_LIMIT = { limit: async ({ key }) => { assert.equal(key, "198.51.100.7"); return { success: false }; } };
  const rlRes = await worker.fetch(new Request("https://" + controlEnv.EDGE_HOST + "/control/managers", {
    method: "GET",
    headers: { "CF-Connecting-IP": "198.51.100.7" },
  }), controlEnv);
  assert.equal(rlRes.status, 429);
  assert.equal(rlRes.headers.get("Retry-After"), "60");
  assert.equal(controlMints, 0);
  assert.equal(controlSeen.length, 0);
  controlEnv.CONTROL_LIMIT = { limit: async () => ({ success: true }) };

  // Oversized body (>8KiB) rejected with 413 before minting.
  const bigBody = "a".repeat(8193);
  const bigSig = await signControl("dottie-secret-fixture", nowTs, "POST", "/control/provision", bigBody);
  const bigRes = await worker.fetch(new Request("https://" + controlEnv.EDGE_HOST + "/control/provision", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Devbox-Caller": "dottie",
      "X-Devbox-Timestamp": nowTs,
      "X-Devbox-Signature": bigSig,
    },
    body: bigBody,
  }), controlEnv);
  assert.equal(bigRes.status, 413);
  assert.equal(controlMints, 0);

  // Invalid / expired / spoofed / wrong-scope requests must all fail before minting.
  const provBody = JSON.stringify({ manager: "alpha-1", repo: "aomi", branch: "main" });
  const goodSig = await signControl("dottie-secret-fixture", nowTs, "POST", "/control/provision", provBody);
  const staleTs = String(Math.floor(Date.now() / 1000) - 301);
  const staleSig = await signControl("dottie-secret-fixture", staleTs, "POST", "/control/provision", provBody);
  const futureTs = String(Math.floor(Date.now() / 1000) + 301);
  const futureSig = await signControl("dottie-secret-fixture", futureTs, "POST", "/control/provision", provBody);
  const readerSig = await signControl("reader-secret-fixture", nowTs, "POST", "/control/provision", provBody);

  for (const [label, path, method, headers, body, expectedStatus] of [
    ["missing auth", "/control/managers", "GET", {}, undefined, 401],
    ["unknown caller", "/control/provision", "POST", { "X-Devbox-Caller": "ghost", "X-Devbox-Timestamp": nowTs, "X-Devbox-Signature": goodSig }, provBody, 401],
    ["stale timestamp", "/control/provision", "POST", { "X-Devbox-Caller": "dottie", "X-Devbox-Timestamp": staleTs, "X-Devbox-Signature": staleSig }, provBody, 401],
    ["future timestamp", "/control/provision", "POST", { "X-Devbox-Caller": "dottie", "X-Devbox-Timestamp": futureTs, "X-Devbox-Signature": futureSig }, provBody, 401],
    ["tampered body", "/control/provision", "POST", { "X-Devbox-Caller": "dottie", "X-Devbox-Timestamp": nowTs, "X-Devbox-Signature": goodSig }, provBody + " ", 401],
    ["insufficient scope", "/control/provision", "POST", { "X-Devbox-Caller": "reader", "X-Devbox-Timestamp": nowTs, "X-Devbox-Signature": readerSig }, provBody, 403],
    ["bad job id", "/control/jobs/not-hex", "GET", {}, undefined, 404],
    ["query string", "/control/managers?foo=bar", "GET", {}, undefined, 404],
    ["bad format query", "/control/managers?format=xml", "GET", {}, undefined, 404],
    ["daytona query on html", "/control/managers?format=html&daytona_token=x", "GET", {}, undefined, 404],
    ["format query on provision", "/control/provision?format=html", "POST", {}, "{}", 404],
    ["unauth html picker", "/control/managers?format=html", "GET", {}, undefined, 401],
    ["encoded slash", "/control/managers/alpha%2Fstop", "POST", {}, "{}", 404],
    ["wrong method", "/control/managers", "POST", {}, "{}", 404],
  ]) {
    const res = await worker.fetch(new Request("https://" + controlEnv.EDGE_HOST + path, { method, headers, body }), controlEnv);
    assert.equal(res.status, expectedStatus, label);
  }
  assert.equal(controlMints, 0, "rejected control requests must never mint a preview token");
  assert.equal(controlSeen.length, 0, "rejected control requests must never reach upstream");

  // Valid requests across all 5 narrow control routes.
  const jobId = "0123456789abcdef0123456789abcdef";
  const validCases = [
    ["POST", "/control/provision", provBody],
    ["POST", "/control/provision/resume", JSON.stringify({ manager: "alpha-1" })],
    ["GET", "/control/jobs/" + jobId, ""],
    ["GET", "/control/managers", ""],
    ["GET", "/control/managers?format=html", ""],
    ["POST", "/control/managers/alpha-1/stop", "{}"],
    ["POST", "/control/managers/sbx_abc123/resume", "{}"],
    ["POST", "/control/managers/alpha-1/done", JSON.stringify({ keep: true })],
  ];
  for (const [method, path, bodyStr] of validCases) {
    const pathname = path.split("?", 1)[0];
    const sig = await signControl("dottie-secret-fixture", nowTs, method, pathname, bodyStr);
    const res = await worker.fetch(new Request("https://" + controlEnv.EDGE_HOST + path, {
      method,
      headers: {
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        "Authorization": "Bearer should-strip",
        "X-Devbox-Control-Auth": "spoofed-token",
        "X-Devbox-Verified-Caller": "spoofed-caller",
        "X-Devbox-Caller": "dottie",
        "X-Devbox-Timestamp": nowTs,
        "X-Devbox-Signature": sig,
      },
      ...(method === "POST" ? { body: bodyStr } : {}),
    }), controlEnv);
    assert.equal(res.status, 202, `${method} ${path}`);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("X-Devbox-Control-Auth"), null);
    assert.equal(res.headers.get("X-Devbox-Verified-Caller"), null);
    assert.equal(res.headers.get("X-Daytona-Preview-Token"), null);
    const last = controlSeen.at(-1);
    assert.equal(last.target, controlEnv.PREVIEW_ORIGIN + path);
    assert.equal(last.method, method);
    assert.equal(last.auth, "internal-secret-fixture");
    assert.equal(last.caller, "dottie");
    assert.equal(last.preview, "ctrl-preview-token");
    assert.equal(last.authorization, null);
    assert.equal(last.body, bodyStr);
  }
  assert.equal(controlMints, 1, "valid control requests reuse preview lease");

  // Zero-downtime key rotation: secrets array + single secret field
  controlEnv.CONTROL_CALLER_KEYS = JSON.stringify({
    rotating: { secrets: ["rot-current-secret", "rot-previous-secret"], scopes: ["read"] },
    single: { secret: "single-secret-fixture", scopes: ["read"] },
  });
  for (const [callerName, sec, expectedStatus] of [
    ["rotating", "rot-current-secret", 202],
    ["rotating", "rot-previous-secret", 202],
    ["rotating", "rot-unknown-secret", 401],
    ["single", "single-secret-fixture", 202],
    ["single", "wrong-secret", 401],
  ]) {
    const sig = await signControl(sec, nowTs, "GET", "/control/managers", "");
    const res = await worker.fetch(new Request("https://" + controlEnv.EDGE_HOST + "/control/managers", {
      method: "GET",
      headers: {
        "X-Devbox-Caller": callerName,
        "X-Devbox-Timestamp": nowTs,
        "X-Devbox-Signature": sig,
      },
    }), controlEnv);
    assert.equal(res.status, expectedStatus, `${callerName}:${sec}`);
  }
  console.log("Control route fixture passed");
}
