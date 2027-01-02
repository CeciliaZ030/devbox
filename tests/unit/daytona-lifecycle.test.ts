import { expect, test } from "bun:test";
import { DaytonaLifecycle } from "../../src/daytona/lifecycle";

function mock(...responses: unknown[]) {
  const calls: string[] = [];
  const bodies: string[] = [];
  const client = new DaytonaLifecycle("test", async (url, init) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test");
    expect(init.redirect).toBe("error");
    calls.push(init.method + " " + url.replace("https://api.daytona.com/sandboxes", ""));
    if (typeof init.body === "string") bodies.push(init.body);
    const next = responses.shift();
    return next instanceof Response ? next : Response.json(next, { status: init.method === "GET" ? 200 : 202 });
  });
  return { client, calls, bodies };
}

test("create retries share a key and rebuilding the same name uses a fresh key", async () => {
  const created = { id: "a", status: "queued", access_token: "unused" };
  const { client, bodies } = mock(created, created, { ...created, id: "b" });
  const input = { name: "demo", image: "base", requestId: "job1", timeoutSeconds: 900 };
  expect(await client.create(input)).toEqual({ id: "a", status: "queued" });
  await client.create(input);
  await client.create({ ...input, requestId: "job2" });
  expect(bodies[0]).toBe(bodies[1]);
  expect(JSON.parse(bodies[0]!)).toMatchObject({
    name: "demo", image: "base", persistent: true, spot: false, idempotency_key: "devbox:demo:job1",
    lifecycle_policy: { timeout_seconds: 900, on_timeout: "stop", idle_expiry_seconds: -1 },
  });
  expect(JSON.parse(bodies[2]!).idempotency_key).toBe("devbox:demo:job2");
  await expect(client.create({ ...input, timeoutSeconds: 0 })).rejects.toThrow("Invalid");
});

test("list follows opaque search cursors", async () => {
  const a = { id: "a", status: "running" }, b = { id: "b", status: "paused" };
  const { client, calls } = mock({ sandboxes: [a], next_cursor: "+/=" }, { sandboxes: [b], next_cursor: null });
  expect(await client.list()).toEqual([a, b]);
  expect(calls).toEqual(["GET /search", "GET /search?cursor=%2B%2F%3D"]);
});

test("resume preserves memory and refuses unknown states", async () => {
  const states = ["paused", "queued", "stopped", "queued", "running", "lost"];
  const { client, calls } = mock(...states.map(status => ({ id: "a", status })));
  for (let i = 0; i < 3; i++) await client.resume("a");
  await expect(client.resume("a")).rejects.toThrow("not resumable");
  expect(calls).toEqual(["GET /a", "POST /a/resume", "GET /a", "POST /a/start", "GET /a", "GET /a"]);
});

test("stop and delete address a single ID and omit API error bodies", async () => {
  const { client, calls } = mock({ id: "a", status: "stopping" }, { id: "a", status: "deleting" },
    new Response("sensitive", { status: 403 }));
  await client.stop("a");
  await client.done("a");
  await expect(client.done("../b")).rejects.toThrow("Invalid");
  await expect(client.done("a")).rejects.toThrow(/^Daytona DELETE failed \(HTTP 403\)$/);
  expect(calls).toEqual(["POST /a/stop", "DELETE /a", "DELETE /a"]);
});

test("reject a write receipt for another sandbox", async () => {
  const { client } = mock({ id: "other", status: "deleting" });
  await expect(client.done("a")).rejects.toThrow("ID mismatch");
});
