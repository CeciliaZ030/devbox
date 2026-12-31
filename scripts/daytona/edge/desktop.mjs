// Isolated candidate, deliberately not imported by the production MCP Worker.
// Dispatch /api/auth/session here only for DPoP. The OAuth UI uses the same path.
// T3 validates signatures, grant, scopes and ticket. Never log URLs or request data.
const routes = new Map([
  ["/.well-known/t3/environment", "GET"],
  ["/oauth/token", "POST"],
  ["/api/auth/session", "GET"],
  ["/api/auth/websocket-ticket/rpc", "POST"],
  ["/ws", "GET"],
]);
const access = "urn:ietf:params:oauth:token-type:access_token";
const bootstrap = "urn:t3:params:oauth:token-type:environment-bootstrap";
const fields = new Set(["grant_type","subject_token","subject_token_type","requested_token_type",
  "scope","client_label","client_device_type","client_os"]);
const params = new Set(["wsTicket","dpop","orchestrationProtocol","clientCapabilities","clientSurface","clientAppVersion",
  "clientDeviceType","clientOs","clientOwner","clientDevice","connectionMethod"]);
const proof = value => !!value && value.length <= 4096 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);
const deny = status => new Response(null, {status, headers:{"Cache-Control":"no-store"}});
const unique = (values, allowed) => [...values.keys()].every(k => allowed.has(k) && values.getAll(k).length === 1);

async function grant(request) {
  if (!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") || "") ||
      !request.body || Number(request.headers.get("content-length")) > 8192) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(8192);
  let length = 0;
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    if (value.length > bytes.length - length) {
      void reader.cancel().catch(() => {});
      return null;
    }
    bytes.set(value,length);
    length += value.length;
  }
  const form = new URLSearchParams(new TextDecoder().decode(bytes.subarray(0,length)));
  const type = form.get("subject_token_type");
  if (!unique(form,fields) || !form.get("subject_token") ||
      form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
      form.get("requested_token_type") !== access ||
      !(type === bootstrap || (type === access && !form.has("scope")))) return null;
  return form.toString();
}

// T3 Desktop 0.1.13 runs in Electron at t3code://app. No browser cookies.
const desktopOrigin = "t3code://app";
// Effect's HTTP client sends both trace headers even on discovery. Keep them at the edge.
const corsHeaders = ["authorization","content-type","dpop","b3","traceparent"];
export async function desktop(request,env,previewToken) {
  const origin = request.headers.get("Origin");
  const url = new URL(request.url);
  if (request.method === "OPTIONS") {
    const method = routes.get(url.pathname);
    const requested = request.headers.get("Access-Control-Request-Headers") || "";
    if (origin !== desktopOrigin || url.origin !== "https://" + env.EDGE_HOST ||
        url.search || url.pathname === "/ws" || !method ||
        method !== request.headers.get("Access-Control-Request-Method") ||
        (requested && requested.split(",").some(h=>!corsHeaders.includes(h.trim().toLowerCase()))))
      return deny(403);
    return new Response(null,{status:204,headers:{
      "Access-Control-Allow-Origin":desktopOrigin,
      "Access-Control-Allow-Methods":method,
      "Access-Control-Allow-Headers":corsHeaders.join(", "),
      "Vary":"Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
      "Cache-Control":"no-store"
    }});
  }
  const response = await forward(request,env,previewToken);
  if (origin === desktopOrigin && response.status !== 101) {
    response.headers.set("Access-Control-Allow-Origin",desktopOrigin);
    response.headers.append("Vary","Origin");
  }
  return response;
}

async function forward(request,env,previewToken) {
  try {
    const url = new URL(request.url);
    const path = url.pathname;
    const ws = path === "/ws";
    if (url.origin !== "https://" + env.EDGE_HOST || routes.get(path) !== request.method ||
        (!ws && url.search) || url.hash) return deny(404);
    const incoming = request.headers;
    const auth = incoming.get("authorization");
    const headers = new Headers();
    const exchange = path === "/oauth/token";
    if (!ws && incoming.has("upgrade")) return deny(400);
    if (ws) {
      const q = url.searchParams;
      if (incoming.get("upgrade")?.toLowerCase() !== "websocket" ||
          url.search.length > 8192 || !unique(q,params) || !q.get("wsTicket") ||
          !proof(q.get("dpop")) || q.get("orchestrationProtocol") !== "2") return deny(401);
      headers.set("Upgrade","websocket");
    } else if (path !== "/.well-known/t3/environment") {
      const dpop = incoming.get("dpop");
      if (!proof(dpop)) return deny(401);
      headers.set("DPoP",dpop);
      if (!exchange) {
        if (!auth || auth.length > 4096 || !/^DPoP [^\s,]+$/.test(auth)) return deny(401);
        headers.set("X-T3-Edge-Authorization",auth);
      }
    }
    const limiter = exchange ? env.REGISTRATION_LIMIT : env.DISCOVERY_LIMIT;
    const key = "desktop:" + path + ":" + (incoming.get("CF-Connecting-IP") || "unknown");
    if (!(await limiter.limit({key})).success) return deny(429);
    let body;
    if (exchange) {
      body = await grant(request);
      if (!body) return deny(400);
      headers.set("Content-Type","application/x-www-form-urlencoded");
    } else if (request.body && !(path === "/api/auth/websocket-ticket/rpc" && incoming.get("content-length") === "0")) return deny(400);

    const origin = env.DESKTOP_PREVIEW_ORIGIN;
    if (!/^https:\/\/18082-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.daytonaproxy\d*\.net$/.test(origin))
      return deny(503);
    // A lazy callback avoids waking the Gateway for malformed requests.
    const token = typeof previewToken === "function" ? await previewToken() : previewToken;
    if (!token || typeof token !== "string") return deny(503);
    headers.set("X-Daytona-Preview-Token",token);
    const upstream = await fetch(origin + path + url.search, {
      method: request.method, headers, body, redirect:"manual", cache:"no-store"
    });
    if (ws && upstream.status === 101 && upstream.webSocket) {
      // Preserve the actual socket and suppress all Preview and cookie headers.
      return new Response(null,{status:101,webSocket:upstream.webSocket});
    }
    if (ws || upstream.status >= 300) return deny(upstream.status >= 400 ? upstream.status : 502);
    if (!/^application\/json\b/i.test(upstream.headers.get("content-type") || "")) return deny(502);
    return new Response(upstream.body,{status:upstream.status,
      headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
  } catch { return deny(503); }
}
