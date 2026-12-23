import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { diagnosis, install } from "../../scripts/sync-codex";
import { run } from "../../src/core/proc";

test("only explicit Codex login failures permit a repair", () => {
  const err = (stderr: string) => ({ code: 1, ok: false, stdout: "", stderr, timedOut: false });
  expect(diagnosis(err("ERROR: Not logged in. Run codex login"))).toBe("login");
  expect(diagnosis(err("ERROR: Your access token could not be refreshed because your refresh token was revoked."))).toBe("login");
  expect(diagnosis(err("ERROR: Your access token could not be refreshed. Please log out and sign in again."))).toBe("login");
  expect(diagnosis(err("ERROR: Network timeout"))).toBe("unknown");
  expect(diagnosis({ ...err(""), ok: true, code: 0 })).toBe("working");
});

test("install creates private credentials and refuses a different account or API billing", async () => {
  const dir = mkdtempSync(tmpdir() + "/codex-sync-");
  const file = dir + "/auth.json";
  const session = (id: string, version: string) => JSON.stringify({
    auth_mode: "chatgpt", tokens: { account_id: id, access_token: version },
  });
  const put = (stdin: string) => run(["python3", "-c", install], {
    stdin, env: { CODEX_HOME: dir }, stdout: "pipe", stderr: "pipe",
  });
  try {
    expect((await put(session("a", "old"))).ok).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await put(session("a", "new"))).ok).toBe(true);
    expect((await put(session("b", "other"))).ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(session("a", "new"));
    writeFileSync(file, '{"auth_mode":"apikey"}');
    expect((await put(session("a", "new"))).ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe('{"auth_mode":"apikey"}');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
