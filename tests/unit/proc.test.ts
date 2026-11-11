import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { Exit } from "../../src/core/errors";
import { withTempDir } from "../../src/core/files";
import { capture, must, probe, run, shq, succeeds } from "../../src/core/proc";

test("shq leaves safe words alone and quotes the rest for bash", async () => {
  expect(shq("aomi-dev")).toBe("aomi-dev");
  expect(shq("it's")).toBe(`'it'\\''s'`);
  const tricky = `a "b" $HOME 'c' \\ \n end`;
  expect((await capture(["bash", "-c", `printf %s ${shq(tricky)}`])).stdout).toBe(tricky);
});

test("run reports the status, captured output and a missing command", async () => {
  const result = await run(["sh", "-c", "echo out; echo err >&2; exit 7"], { stdout: "pipe", stderr: "pipe" });
  expect(result).toMatchObject({ code: 7, ok: false, stdout: "out", stderr: "err" });
  expect((await probe(["devbox-no-such-command"])).code).toBe(127);
});

test("stdin text reaches the command and env removals apply", async () => {
  expect((await capture(["cat"], { stdin: "secret\n" })).stdout).toBe("secret");
  process.env.DEVBOX_UNIT_REMOVED = "x";
  const seen = await capture(["sh", "-c", 'echo "${DEVBOX_UNIT_REMOVED:-gone} $ADDED"'], {
    env: { DEVBOX_UNIT_REMOVED: undefined, ADDED: "yes" },
  });
  expect(seen.stdout).toBe("gone yes");
});

test("a timeout stops the command and reports 124", async () => {
  const result = await run(["sleep", "5"], { timeoutMs: 100 });
  expect(result).toMatchObject({ code: 124, timedOut: true });
});

test("must throws the command's own status", async () => {
  expect(await succeeds(["true"])).toBe(true);
  await expect(must(["sh", "-c", "exit 94"])).rejects.toEqual(new Exit(94));
});

test("a temp dir is removed when the work fails", async () => {
  let seen = "";
  const work = withTempDir(async (dir) => {
    seen = dir;
    expect(existsSync(dir)).toBe(true);
    throw new Error("boom");
  });
  await expect(work).rejects.toThrow("boom");
  await work.catch(() => undefined);
  expect(existsSync(seen)).toBe(false);
});
