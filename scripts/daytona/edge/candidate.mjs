// Alternate entry point only. Keep the existing deployment on worker.mjs until cutover.
import mcp, {mint} from "./worker.mjs";
import {desktop} from "./desktop.mjs";

let lease;
export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    const client = path === "/api/auth/session" &&
      (request.method === "OPTIONS" || /^DPoP /i.test(request.headers.get("authorization") || "") || request.headers.has("dpop"));
    if (!client && !["/.well-known/t3/environment","/oauth/token","/api/auth/websocket-ticket/rpc","/ws"].includes(path))
      return mcp.fetch(request,env,ctx);
    // Only the sibling private port of this Gateway. No user-controlled destinations.
    const expected = env.PREVIEW_ORIGIN?.replace(/^https:\/\/18081-/,"https://18082-");
    if (!expected || expected === env.PREVIEW_ORIGIN || env.DESKTOP_PREVIEW_ORIGIN !== expected ||
        !/^sbx_[a-zA-Z0-9_-]+$/.test(env.SANDBOX_ID) || !env.DAYTONA_API_KEY)
      return new Response(null,{status:404});
    return desktop(request,env,async () => {
      const key = env.SANDBOX_ID + ":" + expected;
      if (lease?.key !== key || lease.until <= Date.now()) lease = {key,...await mint(env,18082)};
      return lease.token;
    });
  }
};
