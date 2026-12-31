// T3 0.1.18 MilestoneEvents.test.ts and patches/effect@4.2.2.patch.
// Supply only the URL and credential returned together by PeerLinks.resolve.
// One subscription per peer and event name. The caller owns retry and durable cursors.
const protocol = "2026-07-28";
const method = "events/stream";
const maxFrame = 64 * 1024;

export async function followPeer(
  url: string,
  token: string,
  type: string,
  cursor: string | null,
  signal: AbortSignal,
  onItem: (item: { cursor: string; data?: unknown; gap?: boolean }) => Promise<void>,
): Promise<void> {
  if (signal.aborted) return;
  const peer = URL.parse(url);
  if (!peer || peer.origin !== url || !token || peer.protocol !== "http:" ||
      peer.hostname !== "127.0.0.1" || !peer.port || Number(peer.port) < 1024 ||
      !["thread.run_settled", "thread.needs_input", "thread.input_resolved"].includes(type)) {
    throw new Error("Invalid resolved peer subscription");
  }
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal.addEventListener("abort", abort, { once: true });
  let watchdog = setTimeout(abort, 30_000);
  let active = false;
  try {
    // Stateless SEP-3415. The peer tool client's 2025 initialize handshake
    // negotiates an older protocol without the events extension.
    const response = await fetch(url + "/mcp", {
      method: "POST",
      redirect: "error",
      signal: stop.signal,
      headers: {
        accept: "application/json, text/event-stream",
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "mcp-protocol-version": protocol,
        "mcp-method": method,
        "mcp-name": type,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method,
        params: {
          name: type, cursor, heartbeatMs: 15_000,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocol,
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { "io.modelcontextprotocol/events": {} },
            },
            "io.modelcontextprotocol/clientInfo": { name: "T3 Gateway", version: "0.1.18" },
          },
        },
      }),
    });
    if (response.status !== 200 || !response.body ||
        !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      throw new Error("Peer refused milestone stream");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "";
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      for (;;) {
        if (signal.aborted) return;
        const boundary = /\r?\n\r?\n/.exec(pending);
        if ((boundary?.index ?? pending.length) > maxFrame) throw new Error("Oversized event");
        if (!boundary) break;
        const frame = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const rpc = JSON.parse(data);
        const p = rpc.params;
        if (rpc.jsonrpc !== "2.0" || p?._meta?.["io.modelcontextprotocol/subscriptionId"] !== 1 ||
            typeof p.cursor !== "string" || !p.cursor || p.cursor.length > 1024) {
          throw new Error("Invalid or terminated subscription");
        }
        clearTimeout(watchdog);
        watchdog = setTimeout(abort, 45_000);
        if (rpc.method === "notifications/events/active" && typeof p.truncated === "boolean") {
          active = true;
          await onItem(p.truncated ? { cursor: p.cursor, gap: true } : { cursor: p.cursor });
        } else if (active && rpc.method === "notifications/events/heartbeat") {
          await onItem({ cursor: p.cursor });
        } else if (active && rpc.method === "notifications/events/event" &&
                   p.name === type && p.data?.type === type) {
          await onItem({ cursor: p.cursor, data: p.data });
        } else {
          throw new Error("Unexpected milestone frame");
        }
      }
    }
    throw new Error("Peer stream ended");
  } catch {
    // Never propagate transport diagnostics or malformed peer payloads.
    if (!signal.aborted) throw new Error("Peer milestone stream interrupted");
  } finally {
    clearTimeout(watchdog);
    signal.removeEventListener("abort", abort);
    abort();
  }
}
