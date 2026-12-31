import assert from "node:assert/strict";
import worker from "./candidate.mjs";
const origin="https://test.invalid";
const limit={limit: async()=>({success:true})};
const env={EDGE_HOST:"test.invalid",PREVIEW_ORIGIN:"https://18081-x.ric-1.daytonaproxy03.net",
 DESKTOP_PREVIEW_ORIGIN:"https://18082-x.ric-1.daytonaproxy03.net",DAYTONA_API_KEY:"fixture",
 SANDBOX_ID:"sbx_fixture",DISCOVERY_LIMIT:limit,REGISTRATION_LIMIT:limit};
const ports=[];
globalThis.fetch=async (url,opts)=>{
 if (url.startsWith("https://api.daytona.com/")) {
   const [port]=JSON.parse(opts.body).ports;
   ports.push(port);
   return Response.json({operations:[],ports:[port],access_token:"fixture-"+port,expires_at:new Date(Date.now()+600000).toISOString()});
 }
 const port=Number(new URL(url).hostname.split("-")[0]);
 assert.equal(opts.headers.get("X-Daytona-Preview-Token"),"fixture-"+port);
 return Response.json({port});
};
const get=async(path,headers={},bindings=env)=>worker.fetch(new Request(origin+path,{headers}),bindings);
for(const [path,h,port] of [["/api/auth/session",{},18081],["/.well-known/t3/environment",{},18082],
 ["/api/auth/session",{authorization:"DPoP test",dpop:"a.b.c"},18082],["/mcp",{},18081]]) {
 assert.equal((await (await get(path,h)).json()).port,port);
}
assert.deepEqual(ports,[18081,18082]);
assert.equal((await get("/.well-known/t3/environment",{},{...env,DESKTOP_PREVIEW_ORIGIN:"https://18082-y.ric-1.daytonaproxy03.net"})).status,404);
console.log("MCP and Desktop leases isolated");
import {readFileSync} from "node:fs";
const config=readFileSync(new URL("./wrangler.desktop.toml",import.meta.url),"utf8");
assert.match(config,/^main = "candidate.mjs"$/m);
assert.match(config,/\[observability\]\nenabled = false/);
assert.match(config,/^compatibility_flags = \["fetch_redirect_error"\]$/m);
assert.equal(config.match(/^DESKTOP_PREVIEW_ORIGIN = "(.*)"$/m)[1],config.match(/^PREVIEW_ORIGIN = "(.*)"$/m)[1].replace("18081-","18082-"));
const desktopOrigin="t3code://app";
const preflight=(path,method,origin=desktopOrigin,fields="authorization, dpop, content-type")=>
  worker.fetch(new Request(originBase+path,{method:"OPTIONS",headers:{
    Origin:origin,"Access-Control-Request-Method":method,"Access-Control-Request-Headers":fields
  }}),env);
const originBase=origin;
for(const [path,method] of [["/.well-known/t3/environment","GET"],["/oauth/token","POST"],
  ["/api/auth/session","GET"],["/api/auth/websocket-ticket/rpc","POST"]]) {
  const fields=path==="/.well-known/t3/environment" ? "b3,traceparent" : "authorization, B3, content-type, dpop, Traceparent";
  const r=await preflight(path,method,desktopOrigin,fields);
  assert.equal(r.status,204);
  assert.equal(r.headers.get("access-control-allow-origin"),desktopOrigin);
  assert.equal(r.headers.get("access-control-allow-methods"),method);
  const allowed=r.headers.get("access-control-allow-headers").split(/,\s*/);
  for(const field of fields.toLowerCase().split(/,\s*/)) assert.ok(allowed.includes(field));
  assert.equal((await preflight(path,method,desktopOrigin,fields+", x-unknown")).status,403);
  assert.equal((await preflight(path,method,"https://other.invalid")).status,403);
  assert.equal((await preflight(path,method,desktopOrigin,"cookie")).status,403);
}
assert.equal((await preflight("/mcp","POST")).status,404);
const discovery="/.well-known/t3/environment";
assert.equal((await get(discovery,{Origin:desktopOrigin})).headers.get("access-control-allow-origin"),desktopOrigin);
assert.equal((await get(discovery,{Origin:"https://other.invalid"})).headers.get("access-control-allow-origin"),null);
assert.equal((await get("/api/auth/session",{Origin:desktopOrigin,dpop:"bad"})).status,401);
console.log("Desktop origin and preflight checks passed");
