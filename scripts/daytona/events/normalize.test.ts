import assert from "node:assert/strict";
import { test } from "node:test";
import { normalize } from "./normalize.ts";

const base = {
  occurredAt: "2026-12-31T14:00:00.000Z",
  projectId: "project:a",
  threadId: "mcp:launch:fixture",
  parentThreadId: null,
  actor: { type: "agent", id: "omit-me", label: "omit-me" },
  isSubagentChild: false,
  detail: "omit-me",
};
const runId = "run:thread:mcp%3Alaunch%3Afixture:ordinal:3";
const requestId = "runtime-request:provider:codex:native-request:1";
const settled = { ...base, type: "thread.run_settled", id: "thread.run_settled:" + runId, runId, outcome: "completed" };
const ask = { ...base, type: "thread.needs_input", id: "thread.needs_input:" + requestId, requestId, kind: "approval" };

test("binds the source, preserves routing, strips arbitrary fields and isolates peer IDs", () => {
  const event = normalize("worker-a", settled.type, settled);
  assert.ok(event?.type === "thread.run_settled");
  assert.equal(event.environmentId, "worker-a");
  assert.equal(event.threadId, base.threadId);
  assert.equal(event.runId, runId);
  assert.equal(event.outcome, "completed");
  assert.equal(event.id, "peer:worker-a:" + settled.id);
  assert.ok(!JSON.stringify(event).includes("omit-me"));
  assert.deepEqual(normalize("worker-a", settled.type, settled), event);
  assert.notEqual(normalize("worker-b", settled.type, settled)?.id, event.id);
  assert.equal(normalize("worker-b", settled.type, event), undefined);
});

test("questions, approvals and resolutions keep their request identity", () => {
  for (const kind of ["approval", "user_input"]) {
    const event = normalize("worker-a", ask.type, { ...ask, kind });
    assert.ok(event?.type === "thread.needs_input");
    assert.equal(event.kind, kind);
    assert.equal(event.requestId, requestId);
    const type = "thread.input_resolved";
    const result = normalize("worker-a", type, { ...ask, type, kind, id: type + ":" + requestId, resolution: "expired" });
    assert.ok(result?.type === type);
    assert.equal(result.requestId, requestId);
    assert.equal(result.resolution, "expired");
  }
});

test("rejects spoofed, malformed, child and unsupported events", () => {
  for (const bad of [null, [], {}, "text", ...[
    { environmentId: undefined }, { environmentId: "worker-b" }, { id: "unrelated" },
    { isSubagentChild: true }, { threadId: null }, { threadId: " " }, { threadId: "x\ny" },
    { threadId: "x".repeat(2049) }, { type: ask.type }, { occurredAt: "yesterday" },
    { outcome: "running" }, { runId: null },
  ].map((patch) => ({ ...settled, ...patch }))]) {
    assert.equal(normalize("worker-a", settled.type, bad), undefined);
  }
  assert.equal(normalize("worker:a", settled.type, settled), undefined);
  assert.equal(normalize("worker-a", "thread.guest_request", settled), undefined);
  assert.equal(normalize("worker-a", ask.type, { ...ask, kind: "secret" }), undefined);
});
