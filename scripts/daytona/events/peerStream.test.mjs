import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { followPeer } from "./peerStream.ts";

const name = "thread.run_settled";
const data = { type: name, id: "消息", threadId: "test-thread", outcome: "completed" };
const fixture = "fixture-only";
function sse(kind, props, id = 1) {
  return "data: " + JSON.stringify({
    jsonrpc: "2.0", method: "notifications/events/" + kind,
    params: { ...props, _meta: { "io.modelcontextprotocol/subscriptionId": id } },
  }) + "\r\n\r\n";
}
const active = sse("active", { cursor: "boot.1", truncated: true, heartbeatMs: 15000 });
const event = sse("event", { cursor: "boot.2", name, data });

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return "http://127.0.0.1:" + server.address().port;
}

test("single stateless peer connection, split UTF-8, cursor resume, truncation, live event, abort", async (t) => {
  const requests = [];
  const url = await listen(t, async (req, res) => {
    let payload = "";
    for await (const chunk of req) payload += chunk;
    requests.push({ path: req.url, method: req.method, headers: req.headers, rpc: JSON.parse(payload) });
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    const buf = Buffer.from(": ping\n\n" + active + event + sse("heartbeat", { cursor: "boot.3" }) + event);
    const split = buf.indexOf("消息") + 1;
    res.write(buf.subarray(0, split));
    setImmediate(() => res.write(buf.subarray(split)));
  });
  const seen = [];
  const ctl = new AbortController();
  await followPeer(url, fixture, name, "old.4", ctl.signal, async item => {
    seen.push(item);
    if (seen.length === 3) ctl.abort();
  });
  assert.deepEqual(seen, [{ cursor: "boot.1", gap: true }, { cursor: "boot.2", data }, { cursor: "boot.3" }]);
  assert.equal(requests.length, 1);
  const { path, method, headers, rpc } = requests[0];
  assert.equal(path, "/mcp");
  assert.equal(method, "POST");
  assert.equal(headers.authorization, "Bearer " + fixture);
  assert.equal(headers["mcp-name"], name);
  assert.equal(headers["mcp-method"], "events/stream");
  assert.equal(headers["mcp-protocol-version"], "2026-07-28");
  assert.equal(rpc.params.cursor, "old.4");
  assert.equal(rpc.params.name, name);
  assert.equal(rpc.method, "events/stream");
  assert.deepEqual(rpc.params._meta["io.modelcontextprotocol/clientCapabilities"].extensions,
    { "io.modelcontextprotocol/events": {} });
});

test("no redirects, no payload leak or automatic reconnect on revocation, invalid stream or EOF", async t => {
  const frames = [event, active + sse("event", { cursor: "b.2", name, data }, 2),
    active + sse("event", { cursor: "b.2", name: "thread.needs_input", data }),
    active + sse("terminated", { error: { message: fixture } }), "data: " + "x".repeat(65537),
    "data: " + fixture + "\n\n", active];
  let calls = 0;
  const url = await listen(t, (req, res) => {
    const n = calls++;
    if (n === 0) return res.writeHead(307, { location: url + "/wrong" }).end();
    if (n === 1) return res.writeHead(401).end();
    res.writeHead(200, { "content-type": "text/event-stream" }).end(frames[n - 2]);
  });
  const seen = [];
  for (let i = 0; i < frames.length + 2; i++) {
    await assert.rejects(followPeer(url, fixture, name, null, AbortSignal.timeout(2000),
      async item => { if (item.data) seen.push(item); }), /^Error: Peer milestone stream interrupted$/);
    assert.equal(calls, i + 1);
  }
  assert.deepEqual(seen, []);
});

test("reject non-Gateway addresses before attempting an authenticated request", async () => {
  for (const url of ["https://example.invalid", "http://127.0.0.1:42", "http://127.0.0.1:3773/path",
    "http://user@127.0.0.1:3773", "http://127.0.0.1:3773?query"]) {
    await assert.rejects(followPeer(url, fixture, name, null, AbortSignal.timeout(1000), async () => {}),
      /^Error: Invalid resolved peer subscription$/);
  }
});
