import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boat, boatError, boxInfo, createdId, listBoxes, waitHydrated, waitSetup } from "../../src/boat";
import { resolveBox } from "../../src/box";
import { loadConfig } from "../../src/core/config";
import { Fail } from "../../src/core/errors";

// A fake boat on PATH that answers from FAKE_BOAT_<COMMAND> and fails when
// FAKE_BOAT_FAIL names the command.
const dir = mkdtempSync(join(tmpdir(), "devbox-unit."));
const path = process.env.PATH;

beforeAll(() => {
  writeFileSync(
    join(dir, "boat"),
    `#!/bin/sh
shift 2
cmd=$1
eval "reply=\\$FAKE_BOAT_$cmd"
printf '%s\\n' "$reply"
echo "note on stderr" >&2
[ "$FAKE_BOAT_FAIL" != "$cmd" ]
`,
  );
  chmodSync(join(dir, "boat"), 0o755);
  process.env.PATH = `${dir}:${path}`;
  process.env.DEVBOX_POLL_SCALE = "0";
});
afterAll(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

const cfg = loadConfig({ HOME: dir, DEVBOX_CONFIG: "/nonexistent" });

test("JSON on stdout is parsed even when boat also writes to stderr", async () => {
  process.env.FAKE_BOAT_list = '{"sandboxes":[{"id":"bx_a","name":"alpha","state":"idle","type":"large"}]}';
  expect(await listBoxes()).toEqual([{ id: "bx_a", name: "alpha", state: "idle", type: "large" }]);
});

test("box fields are read from .sandbox or from the top level", async () => {
  process.env.FAKE_BOAT_info = '{"sandbox":{"state":"idle","hydrated":false,"hydration":{"phase":"hydrating","percent":27}}}';
  expect(await boxInfo("bx_a")).toMatchObject({ state: "idle", hydrated: false, hydration: "hydrating (27%)", setupStatus: "pending" });
  process.env.FAKE_BOAT_info = '{"state":"stopped","hydrated":true,"hydration":null,"setupStatus":"completed"}';
  expect(await boxInfo("bx_a")).toMatchObject({ state: "stopped", hydrated: true, hydration: "pending (0%)", setupStatus: "completed" });
});

test("a new box id is found in every shape boat has used", async () => {
  for (const [reply, id] of [
    ['{"sandbox":{"id":"bx_one"}}', "bx_one"],
    ['{"id":"bx_two"}', "bx_two"],
    ['{"sandboxId":"bx_three"}', "bx_three"],
    ["created bx_four0 ok", "bx_four0"],
  ] as const) {
    process.env.FAKE_BOAT_new = reply;
    expect(createdId(await boat(["new"]))).toBe(id);
  }
});

test("an error is reported in boat's words", async () => {
  process.env.FAKE_BOAT_extend = '{"error":"not signed in"}';
  process.env.FAKE_BOAT_FAIL = "extend";
  const reply = await boat(["extend", "bx_a"]);
  expect(reply.ok).toBe(false);
  expect(boatError(reply)).toBe("not signed in");
  delete process.env.FAKE_BOAT_FAIL;
});

test("waits end on the terminal states", async () => {
  process.env.FAKE_BOAT_info = '{"sandbox":{"state":"error","hydrated":false}}';
  await expect(waitHydrated("bx_a")).rejects.toBeInstanceOf(Fail);
  process.env.FAKE_BOAT_info = '{"sandbox":{"setupStatus":"failed","setupError":"broke"}}';
  expect(await waitSetup("bx_a")).toBe(false);
  process.env.FAKE_BOAT_info = '{"sandbox":{"setupStatus":"succeeded"}}';
  expect(await waitSetup("bx_a")).toBe(true);
});

test("a box is found by name or id, and the original VM is refused", async () => {
  process.env.FAKE_BOAT_list =
    '{"sandboxes":[{"id":"bx_a","name":"alpha","state":"idle","type":"large"},{"id":"bx_d","name":"devbox","state":"idle","type":"large"}]}';
  expect(await resolveBox(cfg, "alpha")).toEqual({ id: "bx_a", name: "alpha" });
  expect(await resolveBox(cfg, "bx_a")).toEqual({ id: "bx_a", name: "alpha" });
  await expect(resolveBox(cfg, "missing")).rejects.toThrow("no box for 'missing'");
  await expect(resolveBox(cfg, "devbox")).rejects.toThrow("original VM");
  await expect(resolveBox(cfg, "bx_d")).rejects.toThrow("original VM");
});
