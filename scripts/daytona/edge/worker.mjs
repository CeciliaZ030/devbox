// Dedicated HTTPS Worker. A separate Gateway-only Daytona project owns this key.
const methods = new Map([
  // T3 0.1.18 checks browser session state before rendering /connect-agent.
  ["/api/auth/session", ["GET"]],
  ["/mcp", ["GET", "POST", "DELETE"]],
  ...["oauth-authorization-server", "oauth-protected-resource", "oauth-protected-resource/mcp"]
    .map(name => ["/.well-known/" + name, ["GET"]]),
  ["/oauth/mcp/authorize", ["GET"]],
  ...["register", "token", "revoke", "approval", "decision"]
    .map(name => ["/oauth/mcp/" + name, ["POST"]]),
  ...["/connect-agent", "/favicon.ico", "/apple-touch-icon.png", "/manifest.webmanifest"]
    .map(name => [name, ["GET"]])
]);

// T3 signs attachment uploads into the path itself (/api/attachments/upload/<claims>.<signature>),
// so no query or Authorization header is needed. Allow only POST to one strict token segment.
const uploadPrefix = "/api/attachments/upload/";
function signedUpload(request, url) {
  if (request.method !== "POST" || !url.pathname.startsWith(uploadPrefix)) return false;
  const token = url.pathname.slice(uploadPrefix.length);
  if (!/^[A-Za-z0-9._~-]+$/.test(token) || token === "." || token.includes("..")) return false;
  // Reject encoded separators, dots and backslashes before the URL parser can normalize them.
  const raw = request.url.slice(url.origin.length).split(/[?#]/, 1)[0];
  return !/%(?:2f|5c|2e)/i.test(raw) && !raw.includes("..") && !raw.includes("\\") &&
    raw === url.pathname;
}

let lease;
export async function mint(env, port) {
  const response = await fetch("https://api.daytona.com/sandboxes/" + env.SANDBOX_ID + "/access-token", {
    method: "POST", redirect: "error", headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + env.DAYTONA_API_KEY,
    },
    body: JSON.stringify({operations: [], ports: [port], ttl_seconds: 600})
  });
  if (!response.ok) throw Error();
  const t = await response.json();
  if (!t.access_token || t.operations?.length !== 0 || t.ports?.length !== 1 ||
      t.ports[0] !== port || !(Date.parse(t.expires_at) > Date.now() + 30000)) throw Error();
  return {token: t.access_token, until: Date.parse(t.expires_at) - 30000};
}

// T3's request trace records the HTTP status but not the JSON-RPC rejection.
// Emit only fixed categories. Never log client data, URLs, headers or message text.
async function rejection(response, shape) {
  let reason = "other";
  try {
    const reader = response.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      let text = "";
      while (text.length <= 4096) {
        const {value, done} = await reader.read();
        if (done) break;
        if (value.length > 4096) { text = ""; break; }
        text += decoder.decode(value, {stream:true});
      }
      void reader.cancel().catch(() => {});
      const message = JSON.parse(text)?.error?.message;
      if (typeof message === "string") {
        if (message.startsWith("Mcp-Method")) reason = "method";
        else if (message.startsWith("Mcp-Name")) reason = "name";
        else if (/protocol.version/i.test(message)) reason = "version";
        else if (/metadata/i.test(message)) reason = "metadata";
        else if (/session/i.test(message)) reason = "session";
        else if (/batch/i.test(message)) reason = "batch";
      }
    }
  } catch {}
  console.warn("MCP 400: " + reason + shape);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const allowed = methods.get(url.pathname)?.includes(request.method) ||
      (request.method === "GET" && /^\/assets\/[a-zA-Z0-9._/-]+$/.test(url.pathname)) ||
      signedUpload(request, url);
    if (!allowed || url.origin !== "https://" + env.EDGE_HOST ||
        [...url.searchParams.keys()].some(k => k.toLowerCase().startsWith("daytona_")))
      return new Response(null, {status: 404});
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return new Response(null, {status: 403});
    try {
      // These routes precede OAuth. Do not spend a Preview lease on a denied request.
      const binding = url.pathname.startsWith("/.well-known/") ? "DISCOVERY_LIMIT" :
        url.pathname === "/oauth/mcp/register" ? "REGISTRATION_LIMIT" : null;
      if (binding) {
        const key = request.headers.get("CF-Connecting-IP") || "unknown";
        const { success } = await env[binding].limit({ key });
        if (!success) return new Response(null, { status: 429, headers: {
          "Retry-After": "60", "Cache-Control": "no-store",
        }});
      }
      const target = new URL(env.PREVIEW_ORIGIN);
      const port = Number(env.EDGE_PORT || "18081");
      if (target.protocol !== "https:" || target.username || target.password || target.port ||
          !target.hostname.startsWith(port + "-") || !/\.daytonaproxy\d*\.net$/.test(target.hostname) ||
          !/^sbx_[a-zA-Z0-9_-]+$/.test(env.SANDBOX_ID) || !env.DAYTONA_API_KEY) throw Error();
      const key = env.SANDBOX_ID + ":" + target.origin;
      if (lease?.key !== key || lease.until <= Date.now()) lease = {key, ...await mint(env, port)};
      const headers = new Headers();
      for (const name of ["accept", "content-type", "origin", "cookie",
                          "mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
        if (request.headers.has(name)) headers.set(name, request.headers.get(name));
      }
      // Stateless MCP binds these headers to the JSON-RPC body. Preserve the
      // original encoded values and let T3 validate them, never synthesize them.
      if (url.pathname === "/mcp") {
        for (const name of ["mcp-method", "mcp-name"]) {
          if (request.headers.has(name)) headers.set(name, request.headers.get(name));
        }
      }
      // Private Preview consumes Authorization. Only the original client bearer
      // may populate the internal header, and only on the fixed MCP route.
      const auth = request.headers.get("authorization");
      if (url.pathname === "/mcp" && auth && /^Bearer +[^\s,]+$/i.test(auth)) {
        headers.set("X-T3-Edge-Authorization", auth);
      }
      headers.set("X-Daytona-Preview-Token", lease.token);
      const upstream = await fetch(target.origin + url.pathname + url.search, {
        method: request.method, headers, body: request.body, redirect: "manual"
      });
      if (ctx && url.pathname === "/mcp" && upstream.status === 400) {
        const shape = ["mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name"]
          .map(k => headers.has(k) ? "1" : "0").join("");
        if (upstream.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
          ctx.waitUntil(rejection(upstream.clone(), " " + shape));
        } else {
          console.warn("MCP 400: non-json " + shape);
        }
      }
      const response = new Response(upstream.body, upstream);
      response.headers.delete("X-Daytona-Preview-Token");
      response.headers.delete("X-T3-Edge-Authorization");
      response.headers.set("Cache-Control", "no-store");
      return response;
    } catch { return new Response(null, {status: 503}); }
  }
};
