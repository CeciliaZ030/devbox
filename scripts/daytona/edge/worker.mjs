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

const MAX_CONTROL_BODY = 8192;
const controlRoutes = [
  { method: "POST", pattern: /^\/control\/provision$/, scope: "provision" },
  { method: "POST", pattern: /^\/control\/provision\/resume$/, scope: "provision" },
  { method: "GET", pattern: /^\/control\/jobs\/[a-f0-9]{32}$/, scope: "read" },
  { method: "GET", pattern: /^\/control\/managers$/, scope: "read" },
  { method: "POST", pattern: /^\/control\/managers\/(?:[a-z0-9][a-z0-9-]{0,38}[a-z0-9]|sbx_[a-zA-Z0-9_-]+)\/stop$/, scope: "stop" },
  { method: "POST", pattern: /^\/control\/managers\/(?:[a-z0-9][a-z0-9-]{0,38}[a-z0-9]|sbx_[a-zA-Z0-9_-]+)\/resume$/, scope: "resume" },
  { method: "POST", pattern: /^\/control\/managers\/(?:[a-z0-9][a-z0-9-]{0,38}[a-z0-9]|sbx_[a-zA-Z0-9_-]+)\/done$/, scope: "done" },
];

function matchControlRoute(request, url) {
  if (!url.pathname.startsWith("/control/")) return null;
  if (url.search && !(request.method === "GET" && url.pathname === "/control/managers" && url.search === "?format=html")) {
    return null;
  }
  const raw = request.url.slice(url.origin.length).split(/[?#]/, 1)[0];
  if (/%(?:2f|5c|2e)/i.test(raw) || raw.includes("..") || raw.includes("\\") || raw !== url.pathname) {
    return null;
  }
  for (const route of controlRoutes) {
    if (request.method === route.method && route.pattern.test(url.pathname)) return route;
  }
  return null;
}

async function readBoundedBody(request, maxBytes) {
  const cl = request.headers.get("content-length");
  if (cl !== null) {
    const n = Number(cl);
    if (!Number.isFinite(n) || n < 0 || n > maxBytes) return null;
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function toHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function verifyControlAuth(request, url, rawBody, scope, env) {
  if (!env.CONTROL_INTERNAL_TOKEN || !env.CONTROL_CALLER_KEYS) return { status: 503 };
  let keys;
  try {
    keys = typeof env.CONTROL_CALLER_KEYS === "string"
      ? JSON.parse(env.CONTROL_CALLER_KEYS)
      : env.CONTROL_CALLER_KEYS;
  } catch {
    return { status: 503 };
  }
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) return { status: 503 };
  const caller = request.headers.get("X-Devbox-Caller") || "";
  const tsRaw = request.headers.get("X-Devbox-Timestamp") || "";
  const sigHeader = request.headers.get("X-Devbox-Signature") || "";
  if (!/^[A-Za-z0-9._:@-]{1,64}$/.test(caller) || !/^\d{10,12}$/.test(tsRaw) ||
      !/^v1=[0-9a-f]{64}$/.test(sigHeader)) {
    return { status: 401 };
  }
  const ts = Number(tsRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > 300) return { status: 401 };
  if (!Object.prototype.hasOwnProperty.call(keys, caller)) return { status: 401 };
  const entry = keys[caller];
  if (!entry || typeof entry !== "object" || !Array.isArray(entry.scopes)) {
    return { status: 401 };
  }
  const candidateSecrets = [];
  if (Array.isArray(entry.secrets)) {
    for (const s of entry.secrets) {
      if (typeof s === "string" && s) candidateSecrets.push(s);
    }
  }
  if (typeof entry.secret === "string" && entry.secret) {
    candidateSecrets.push(entry.secret);
  }
  if (typeof entry.key === "string" && entry.key) {
    candidateSecrets.push(entry.key);
  }
  if (candidateSecrets.length === 0) {
    return { status: 401 };
  }
  const bodyHash = toHex(await crypto.subtle.digest("SHA-256", rawBody));
  const canonical = `${tsRaw}.${request.method}.${url.pathname}.${bodyHash}`;
  const enc = new TextEncoder();
  const sigBytes = fromHex(sigHeader.slice(3));
  const canonicalBytes = enc.encode(canonical);
  let valid = false;
  for (const secret of candidateSecrets) {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (await crypto.subtle.verify("HMAC", cryptoKey, sigBytes, canonicalBytes)) {
      valid = true;
      break;
    }
  }
  if (!valid) return { status: 401 };
  if (!entry.scopes.includes("*") && !entry.scopes.includes(scope)) return { status: 403 };
  return { status: 200, caller };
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
    const controlRoute = matchControlRoute(request, url);
    const allowed = Boolean(controlRoute) ||
      methods.get(url.pathname)?.includes(request.method) ||
      (request.method === "GET" && /^\/assets\/[a-zA-Z0-9._/-]+$/.test(url.pathname)) ||
      signedUpload(request, url);
    if (!allowed || url.origin !== "https://" + env.EDGE_HOST ||
        [...url.searchParams.keys()].some(k => k.toLowerCase().startsWith("daytona_")))
      return new Response(null, {status: 404});
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return new Response(null, {status: 403});
    try {
      // These routes precede OAuth or control-plane auth. Do not spend a Preview lease on a denied request.
      const binding = controlRoute ? "CONTROL_LIMIT" :
        url.pathname.startsWith("/.well-known/") ? "DISCOVERY_LIMIT" :
        url.pathname === "/oauth/mcp/register" ? "REGISTRATION_LIMIT" : null;
      if (binding) {
        const key = request.headers.get("CF-Connecting-IP") || "unknown";
        const { success } = await env[binding].limit({ key });
        if (!success) return new Response(null, { status: 429, headers: {
          "Retry-After": "60", "Cache-Control": "no-store",
        }});
      }
      let controlBody = null;
      let verifiedCaller = null;
      if (controlRoute) {
        controlBody = await readBoundedBody(request, MAX_CONTROL_BODY);
        if (controlBody === null) {
          return new Response(null, { status: 413, headers: { "Cache-Control": "no-store" } });
        }
        const authResult = await verifyControlAuth(request, url, controlBody, controlRoute.scope, env);
        if (authResult.status !== 200) {
          return new Response(null, { status: authResult.status, headers: { "Cache-Control": "no-store" } });
        }
        verifiedCaller = authResult.caller;
      }
      const target = new URL(env.PREVIEW_ORIGIN);
      const port = Number(env.EDGE_PORT || "18081");
      if (target.protocol !== "https:" || target.username || target.password || target.port ||
          !target.hostname.startsWith(port + "-") || !/\.daytonaproxy\d*\.net$/.test(target.hostname) ||
          !/^sbx_[a-zA-Z0-9_-]+$/.test(env.SANDBOX_ID) || !env.DAYTONA_API_KEY) throw Error();
      const key = env.SANDBOX_ID + ":" + target.origin;
      if (lease?.key !== key || lease.until <= Date.now()) lease = {key, ...await mint(env, port)};
      const headers = new Headers();
      if (controlRoute) {
        for (const name of ["accept", "content-type"]) {
          if (request.headers.has(name)) headers.set(name, request.headers.get(name));
        }
        headers.set("X-Devbox-Control-Auth", env.CONTROL_INTERNAL_TOKEN);
        headers.set("X-Devbox-Verified-Caller", verifiedCaller);
      } else {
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
      }
      headers.set("X-Daytona-Preview-Token", lease.token);
      const upstreamBody = controlRoute
        ? (request.method === "GET" ? undefined : controlBody)
        : request.body;
      const upstream = await fetch(target.origin + url.pathname + url.search, {
        method: request.method, headers, body: upstreamBody, redirect: "manual"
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
      response.headers.delete("X-Devbox-Control-Auth");
      response.headers.delete("X-Devbox-Verified-Caller");
      response.headers.set("Cache-Control", "no-store");
      return response;
    } catch { return new Response(null, {status: 503}); }
  }
};
