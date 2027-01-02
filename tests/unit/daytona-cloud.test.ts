import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { executeCloud } from "../../src/daytona/cloud";
import { DaytonaLifecycle } from "../../src/daytona/lifecycle";

const box = { id: "abc", name: "demo", status: "running", labels: { managed_by: "devbox", request_id: "job1" } };
const listed = { sandboxes: [box] };
function scenario(responses: unknown[], failAt = "", enrollProgram?: string, state = "claimed") {
  const calls: string[] = [];
  const api = new DaytonaLifecycle("test", async (url, init) => {
    calls.push(init.method + " " + url.slice("https://api.daytona.com/sandboxes".length));
    if (init.method === "POST" && typeof init.body === "string") {
      expect(JSON.parse(init.body).env).toEqual(enrollProgram ? { DEVBOX_WAIT_ENROLLMENT: "1" } : undefined);
    }
    if (!responses.length) throw new Error("unexpected request");
    return Response.json(responses.shift());
  });
  const exec = async (id: string, ...args: string[]) => {
    expect(id).toBe(box.id);
    const command = args.join(" ");
    calls.push(command);
    if (command.includes("mkdir enrollment")) return state;
    if (command === failAt) throw new Error("remote failed");
  };
  return { calls, run: (verb: Parameters<typeof executeCloud>[2], ...args: string[]) =>
    executeCloud(api, exec, verb, args, { image: "base", enrollProgram }) };
}

test("new waits on ID, sets stack-off only once, and distinguishes T3 reachability from pairing", async () => {
  const { calls, run } = scenario([listed, { id: box.id, status: "queued" }, box], "", "/bin/true");
  expect(await run("new", "demo", "--request-id", "job1", "--repo", "aomi", "--ref", "main")).toContain("not verified");
  expect(calls[2]).toContain("GET /abc?wait_exact=running");
  expect(calls[3]).toContain('if [ ! -f "$d/initialized" ]');
  expect(calls.at(-3)).toBe("/usr/local/bin/checkout aomi main");
  expect(calls.at(-2)).toContain("exec /usr/local/bin/ready");
  expect(calls.at(-1)).toContain('archive-agent" install');
  await expect(scenario([listed]).run("new", "demo", "--request-id", "job2")).rejects.toThrow("in use");
});

test("reject ambiguous targets, unmanaged boxes, stale labels and missing confirmation", async () => {
  const other = { ...box, labels: {}, id: "other" };
  await expect(scenario([{sandboxes: [box, other]}]).run("stop", "demo")).rejects.toThrow("exactly one");
  await expect(scenario([{sandboxes: [other]}]).run("stop", "other")).rejects.toThrow("not managed");
  await expect(scenario([listed, {...box, labels: {}}]).run("stop", "abc")).rejects.toThrow("not managed");
  await expect(scenario([]).run("done", "abc")).rejects.toThrow("Cloud runner");
  expect(await scenario([{sandboxes: [box, other]}]).run("list")).toEqual("abc\tdemo\trunning");
});

test("active checks and handoff must succeed before destructive operations", async () => {
  for (const verb of ["done", "stop"] as const) {
    const { run, calls } = scenario([listed, box], "devbox check-active");
    await expect(run(verb, "demo", ...(verb === "done" ? ["--yes"] : []))).rejects.toThrow("remote failed");
    expect(calls.at(-1)).toBe("devbox check-active");
  }
  const { run, calls } = scenario([listed, box], "devbox handoff");
  await expect(run("done", "abc", "--yes")).rejects.toThrow("remote failed");
  expect(calls.at(-1)).toBe("devbox handoff");
});

test("done checks again after handoff, logs out of tailscale best-effort, and waits for deletion", async () => {
  const { run, calls } = scenario([listed, box, { ...box, status: "deleting" }, { ...box, status: "deleted" }]);
  expect(await run("done", "abc", "--yes")).toBe("abc\tdeleted");
  expect(calls.slice(2, 5)).toEqual(["devbox check-active", "devbox handoff", "devbox check-active"]);
  expect(calls[5]).toContain('archive-agent" checkpoint');
  expect(calls[6]).toContain("tailscale --socket=/home/user/.local/state/devbox/tailscale/tailscaled.sock logout || true");
  expect(calls[7]).toBe("DELETE /abc");
  expect(calls.at(-1)).toContain("wait_exact=deleted");

  // Tailscale logout is best-effort: even if exec throws, done still deletes the sandbox.
  const bestEffort = scenario(
    [listed, box, { ...box, status: "deleting" }, { ...box, status: "deleted" }],
    "sh -ec tailscale --socket=/home/user/.local/state/devbox/tailscale/tailscaled.sock logout || true",
  );
  expect(await bestEffort.run("done", "abc", "--yes")).toBe("abc\tdeleted");
  expect(bestEffort.calls).toContain("DELETE /abc");
});

test("stop and cold start respect stack-off", async () => {
  const stopped = { ...box, status: "stopped" };
  const stop = scenario([listed, box, { ...box, status: "stopping" }, stopped]);
  await stop.run("stop", "abc");
  expect(stop.calls[4]).toContain('stack-off" ] || aomi-dev down vm');
  expect(stop.calls[3]).toContain('archive-agent" checkpoint');
  expect(stop.calls.at(-1)).toContain("wait_exact=stopped");
  const resume = scenario([listed, stopped, stopped, { ...box, status: "queued" }, box], "", "/bin/true");
  await resume.run("resume", "abc");
  expect(resume.calls).toContain("POST /abc/start");
  expect(resume.calls.at(-1)).toContain('archive-agent" install');
  expect(resume.calls.at(-3)).toContain("restore stopped");
});

test("missing and relative enrollment programs fail before provisioning a private checkout", async () => {
  for (const program of [undefined, "relative"]) {
    const { calls, run } = scenario([], "", program);
    await expect(run("new", "demo", "--request-id", "job1", "--repo", "aomi", "--ref", "main"))
      .rejects.toThrow("DEVBOX_ENROLL_PROGRAM");
    expect(calls).toEqual([]);
  }
  const bare = scenario([listed, box, box]);
  await expect(bare.run("new", "demo", "--request-id", "job1")).resolves.toContain("not verified");
  expect(bare.calls.join(" ")).not.toContain("/usr/local/bin/checkout");
});

test("enrollment failure prevents checkout, completed retries skip delivery and uncertain retries stop", async () => {
  const args = ["demo", "--request-id", "job1", "--repo", "aomi", "--ref", "main"];
  const failed = scenario([listed, box, box], "", "/bin/false");
  await expect(failed.run("new", ...args)).rejects.toThrow("Enrollment failed");
  expect(failed.calls.join(" ")).not.toContain("/usr/local/bin/checkout");
  const pending = scenario([listed, box, box], "", "/bin/true", "pending");
  await expect(pending.run("new", ...args)).rejects.toThrow("incomplete enrollment");
  const retry = scenario([listed, box, box], "", "/bin/false", "enrolled");
  expect(await retry.run("new", ...args)).toContain("enrollment completed");
  expect(retry.calls.at(-3)).toContain("checkout");
});

test("failed sync and stack retry while running, bare resume skips private sync", async () => {
  const home = mkdtempSync(join(tmpdir(), "daytona-restore-"));
  try {
    const d = join(home, ".config/devbox");
    mkdirSync(join(d, "enrollment"), { recursive: true });
    writeFileSync(join(d, "enrollment/complete"), "");
    writeFileSync(join(home, "devbox"), '#!/bin/sh\necho "$1" >> "$HOME/log"\n[ "$1" != "$FAIL" ]\n', { mode: 0o755 });
    const restoreCalls = async (initial: string, fail: string) => {
      const current = { ...box, status: initial };
      const responses = [listed, current, current, box, box];
      const api = new DaytonaLifecycle("test", async () => Response.json(responses.shift()));
      await executeCloud(api, async (_, ...args) => {
        if (args[3] !== "restore") return;
        const result = Bun.spawnSync(args, { env: { HOME: home, PATH: home + ":/usr/bin:/bin", FAIL: fail } });
        if (!result.success) throw new Error("restore failed");
      }, "resume", ["abc"], {});
    };
    await expect(restoreCalls("stopped", "sync")).rejects.toThrow("restore failed");
    await expect(restoreCalls("running", "stack")).rejects.toThrow("restore failed");
    await restoreCalls("running", "");
    await restoreCalls("running", "");
    rmSync(join(d, "enrollment/complete"));
    writeFileSync(join(d, "stack-off"), "");
    await restoreCalls("stopped", "sync");
    expect(readFileSync(join(home, "log"), "utf8")).toBe("sync\nsync\nstack\nstack\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("only a fresh enrolled machine defaults to all message text", async () => {
  const fresh = scenario([{ sandboxes: [] }, box, box], "", "/bin/true");
  await fresh.run("new", "demo", "--request-id", "job1");
  expect(fresh.calls[3]).toContain("echo all");
  const existing = scenario([listed, box, box], "", "/bin/true", "enrolled");
  await existing.run("new", "demo", "--request-id", "job1");
  expect(existing.calls[3]).not.toContain("echo all");
});

test("failed final checkpoint prevents stop and delete", async () => {
  for (const verb of ["done", "stop"] as const) {
    const args = verb === "done" ? ["--yes"] : [];
    const api = new DaytonaLifecycle("test", async (_, init) => {
      if (init.method !== "GET") throw new Error("destructive request");
      return Response.json({ ...box, ...listed });
    });
    await expect(executeCloud(api, async (_, ...cmd) => {
      if (cmd.join(" ").includes("aomi-dev down")) throw new Error("premature shutdown");
      if (cmd.join(" ").includes('archive-agent" checkpoint')) throw new Error("checkpoint failed");
    }, verb, ["abc", ...args], {})).rejects.toThrow("checkpoint failed");
  }
});

test("legacy Routine access never implies archive scope on resume, stop or done", async () => {
  const home = mkdtempSync(join(tmpdir(), "daytona-legacy-"));
  try {
    const d = join(home, ".config/devbox");
    mkdirSync(join(d, "enrollment"), { recursive: true });
    for (const f of ["op.env", "enrollment/complete", "archive-enabled"]) writeFileSync(join(d, f), "");
    for (const verb of ["resume", "stop", "done"] as const) {
      const end = { ...box, status: verb === "done" ? "deleted" : "stopped" };
      const { run, calls } = scenario([listed, box, end, end]);
      await run(verb, "abc", ...(verb === "done" ? ["--yes"] : []));
      const shell = calls.find(c => c.includes("Archive not enrolled"))!;
      const invoke = () => Bun.spawnSync(["sh", "-ec", shell.slice("sh -ec ".length)], {
        env: { HOME: home, PATH: "/usr/bin:/bin" },
      });
      const skipped = invoke();
      expect(skipped.success).toBe(true);
      expect(skipped.stderr.toString()).toContain("Archive not enrolled");
      if (verb !== "resume") {
        writeFileSync(join(d, "archive-scope"), "all");
        expect(invoke().success).toBe(false); // registered, missing agent
        rmSync(join(d, "archive-scope"));
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
