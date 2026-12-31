import assert from "node:assert/strict";
import {desktop} from "./desktop.mjs";

const origin = "https://gateway.invalid";
const hits = [];
let limited = false, leases = 0, calls = 0, upstream;
const limiter = {limit: async ({key}) => {
  hits.push(key);
  return {success:!limited};
}};
const env = {EDGE_HOST:"gateway.invalid",
  DESKTOP_PREVIEW_ORIGIN:"https://18082-test.ric-1.daytonaproxy03.net",
  DISCOVERY_LIMIT:limiter, REGISTRATION_LIMIT:limiter};
const session = "/api/auth/session", ticket = "/api/auth/websocket-ticket/rpc";
const discovery = "/.well-known/t3/environment";
const proof = "mock.proof.test";
const auth = {authorization:"DPoP fixture",dpop:proof};
const pair = {
  grant_type:"urn:ietf:params:oauth:grant-type:token-exchange",
  subject_token:"fixture",
  subject_token_type:"urn:t3:params:oauth:token-type:environment-bootstrap",
  requested_token_type:"urn:ietf:params:oauth:token-type:access_token",
  client_label:"Test machine", client_device_type:"desktop",client_os:"macos"
};
const form = (obj = pair) => new URLSearchParams(obj);
const ws = "/ws?wsTicket=test&dpop="+proof+"&clientOs=macos&clientSurface=desktop&clientAppVersion=0.1.13&clientDeviceType=desktop&connectionMethod=direct&clientOwner=owner&clientDevice=dev&orchestrationProtocol=2&clientCapabilities=settingsSecretReferences%2ChttpUsageLimitSources";
const upgrade = {upgrade:"websocket"};
const invoke = (path,method="GET",headers={},body=undefined) =>
  desktop(new Request(new URL(path,origin),{method,body,headers:{
    "x-t3-edge-authorization":"spoof","x-daytona-preview-token":"spoof",
    "x-forwarded-host":"bad","cookie":"bogus","cf-connecting-ip":"192.0.2.1",...headers
  }}),env, async () => { ++leases; return "test-lease"; });
const post = data => invoke("/oauth/token","POST",{dpop:proof},data);
const ok = Response.json({ok:true},{headers:{"X-T3-Edge-Authorization":"hidden",
  "Set-Cookie":"bad","X-Daytona-Preview-Token":"internal"}});
let last;
globalThis.fetch = async (target,init) => {
  ++calls;
  last={target,...init};
  return upstream ?? ok.clone();
};
for (const path of ["/mcp","/","/api/auth/session/","//another.invalid/oauth/token",
                     discovery+"?daytona_token=bad","/api/auth/websocket-ticket"]) {
  assert.equal((await invoke(path)).status,404);
}
for (const r of [await invoke(ticket,"POST"), await invoke(session),
  await invoke(session,"GET",{...auth,authorization:"Bearer unbound"}),
  await invoke("/ws","GET",upgrade),await invoke(ws+"&dpop="+proof,"GET",upgrade),
  await invoke(ws+"&clientCapabilities=extra","GET",upgrade),
  await invoke(ws.replace("orchestrationProtocol=2","orchestrationProtocol=1"),"GET",upgrade),
  await invoke(ws+"&daytona_token=bad","GET",upgrade),await invoke(ws),
  await invoke("/oauth/token","POST",{},form())]) assert.equal(r.status,401);
for (const data of [form({...pair,grant_type:"refresh_token"}),form({...pair,client_secret:"no"}),
  form({...pair,subject_token:"x".repeat(8193)}),form({...pair,subject_token_type:"invalid"}),
  form({...pair,subject_token_type:pair.requested_token_type,scope:"access:write"}),
  new URLSearchParams(form().toString()+"&subject_token=other"),"plain"]) {
  assert.equal((await post(data)).status,400);
}
limited=true;
assert.equal((await invoke(discovery)).status,429);
assert.equal((await post(form())).status,429);
limited=false;
const valid = env.DESKTOP_PREVIEW_ORIGIN;
for (const invalid of ["http://18082-test.ric-1.daytonaproxy03.net", valid+"/other", valid+".invalid",valid.replace("18082","18081")]) {
  env.DESKTOP_PREVIEW_ORIGIN=invalid;
  assert.equal((await invoke(discovery)).status,503);
}
env.DESKTOP_PREVIEW_ORIGIN=valid;
assert.equal(calls,0);
assert.equal(leases,0);
for (const args of [[discovery],[ticket,"POST",auth],[session,"GET",auth]]) {
  const r=await invoke(...args);
  assert.equal(r.status,200);
  assert.deepEqual(await r.json(),{ok:true});
  assert.equal(last.target,valid+args[0]);
  assert.equal(last.redirect,"manual");
  assert.equal(last.headers.get("x-daytona-preview-token"),"test-lease");
  assert.equal(last.headers.get("x-t3-edge-authorization"),args[0]===discovery?null:auth.authorization);
  assert.equal(last.headers.get("DPoP"),args[0]===discovery?null:proof);
  for (const name of ["authorization","cookie","x-forwarded-host"]) assert(!last.headers.has(name));
  for (const name of ["set-cookie","x-daytona-preview-token","x-t3-edge-authorization"]) assert(!r.headers.has(name));
}
for (const data of [pair,{...pair,subject_token_type:pair.requested_token_type}]) {
  assert.equal((await post(form(data))).status,200);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(last.body)),data);
  assert.equal(last.headers.get("dpop"),proof);
}
upstream=Response.redirect("https://malicious.invalid",302);
assert.equal((await invoke(discovery)).status,502);
upstream=new Response(null,{status:401});
assert.equal((await invoke(ticket,"POST",auth)).status,401);
// Node's Response rejects status 101. Mock the Worker constructor for this branch.
const NativeResponse = globalThis.Response;
const socket = {};
globalThis.Response=class extends NativeResponse {
  constructor(body,options) {
    if (options?.status === 101) return options;
    super(body,options);
  }
};
try {
  upstream={status:101,webSocket:socket};
  const r=await invoke(ws,"GET",upgrade);
  assert.equal(r.status,101);
  assert.equal(r.webSocket,socket);
  assert.equal(last.target,valid+ws);
  assert.equal(last.headers.get("Upgrade"),"websocket");
  assert(!last.headers.has("x-t3-edge-authorization"));
} finally { globalThis.Response=NativeResponse; }
assert(hits.every(key=>key.startsWith("desktop:") && key.endsWith(":192.0.2.1")));
assert.equal(leases,calls);
console.log("Desktop edge mock passed");
