import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, parseSelection, type Payload } from "../../src/commands/sync";
import { loadConfig } from "../../src/core/config";

const temps: string[] = [];
function home(): string { const dir = mkdtempSync(join(tmpdir(), "devbox-sync-test-")); temps.push(dir); return dir; }
function put(root: string, path: string, text: string): void {
  const full = join(root, path); mkdirSync(join(full, ".."), { recursive: true }); writeFileSync(full, text);
}
const cfg = (root: string) => loadConfig({ HOME: root, DEVBOX_CONFIG: "/nonexistent" });
const selected = (args: string[]) => parseSelection(args).selection;
afterEach(() => { for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("selection defaults, source validation and explicit scopes", () => {
  expect(selected(["box-b"])).toMatchObject({ skills: true, env: true });
  expect(selected(["box-b", "--skill", "aomi-workflow"])).toMatchObject({ skills: false, env: false, names: ["aomi-workflow"] });
  expect(() => parseSelection(["devbox"])).toThrow();
  expect(parseSelection(["box-b", "--from", "devbox"]).from).toBe("devbox");
  expect(() => parseSelection(["-oProxyCommand=bad"])).toThrow();
  expect(() => parseSelection(["box-b", "--from", "../bad"])).toThrow();
});

test("snapshots edited linked skills, skips caches, and keeps env opt-in with a skill", () => {
  const root = home();
  put(root, "checkout/aomi-workflow/SKILL.md", "edited locally");
  put(root, "checkout/aomi-workflow/scripts/tool", "tool");
  put(root, "checkout/aomi-workflow/__pycache__/cache", "skip");
  mkdirSync(join(root, ".codex/skills"), { recursive: true });
  symlinkSync(join(root, "checkout/aomi-workflow"), join(root, ".codex/skills/aomi-workflow"));
  put(root, "code/product-mono/.env.dev", "SECRET=fixture-value");
  put(root, ".config/devbox/env", "DEVBOX_BOX_ID=private-identity");
  const payload = collect(cfg(root), selected(["--skill", "aomi-workflow"]));
  expect(payload.files.map(f => f.path)).toEqual(["skills/aomi-workflow/SKILL.md", "skills/aomi-workflow/scripts/tool"]);
  expect(Buffer.from(payload.files[0]!.data, "base64").toString()).toBe("edited locally");
  expect(collect(cfg(root), selected(["--env"])).files.map(f => f.path)).toEqual(["env/product-mono/.env.dev"]);
});

function receiver(root: string, payload: Payload, mode = "apply", target = "box-b") {
  return Bun.spawnSync(["python3", new URL("../../src/assets/sync.py", import.meta.url).pathname, target, mode], {
    env: { ...process.env, HOME: root }, stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe",
  });
}
function fixture(): { source: string; dest: string; payload: Payload } {
  const source = home(), dest = home();
  put(source, ".codex/skills/probe/SKILL.md", "new skill");
  put(source, "code/product-mono/.env.dev", "VALUE=new-secret");
  put(dest, ".devbox-new/name", "box-b\n");
  put(dest, ".codex/skills/probe/SKILL.md", "old skill");
  put(dest, ".codex/skills/unrelated/SKILL.md", "untouched");
  put(dest, "code/product-mono/.env.dev", "VALUE=old-secret");
  return { source, dest, payload: collect(cfg(source), selected([])) };
}

test("receiver dry run writes nothing; apply backs up and changes only selected files", () => {
  const { dest, payload } = fixture();
  const dry = receiver(dest, payload, "dry");
  expect(dry.exitCode).toBe(0);
  expect(readdirSync(dest).sort()).toEqual([".codex", ".devbox-new", "code"]);
  const result = receiver(dest, payload);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).not.toContain("new-secret");
  expect(readFileSync(join(dest, ".claude/skills/probe/SKILL.md"), "utf8")).toBe("new skill");
  expect(readFileSync(join(dest, ".codex/skills/unrelated/SKILL.md"), "utf8")).toBe("untouched");
  expect(readFileSync(join(dest, "code/product-mono/.env.dev"), "utf8")).toBe("VALUE=new-secret");
  expect(lstatSync(join(dest, "code/product-mono/.env.dev")).mode & 0o777).toBe(0o600);
  const state = join(dest, ".local/state/devbox-sync");
  const batch = readdirSync(state).find(n => n.startsWith("sync-"))!;
  expect(readFileSync(join(state, batch, "backup/.codex/skills/probe/SKILL.md"), "utf8")).toBe("old skill");
  expect(readFileSync(join(state, batch, "backup/code/product-mono/.env.dev"), "utf8")).toBe("VALUE=old-secret");
  expect(receiver(dest, payload).exitCode).toBe(0); // Repeat sync also handles existing symlinks.
});

test("receiver refuses wrong host and path traversal before changing files", () => {
  const { dest, payload } = fixture();
  expect(receiver(dest, payload, "apply", "other-box").exitCode).not.toBe(0);
  payload.files.push({ path: "skills/probe/../../.ssh/authorized_keys", data: "YQ==", executable: false });
  expect(receiver(dest, payload).exitCode).not.toBe(0);
  expect(readFileSync(join(dest, ".codex/skills/probe/SKILL.md"), "utf8")).toBe("old skill");
});

test("env symlinks are replaced without modifying their referent", () => {
  const { dest, payload } = fixture();
  rmSync(join(dest, "code/product-mono/.env.dev"));
  put(dest, "private-original", "keep");
  symlinkSync(join(dest, "private-original"), join(dest, "code/product-mono/.env.dev"));
  expect(receiver(dest, payload).exitCode).toBe(0);
  expect(readFileSync(join(dest, "private-original"), "utf8")).toBe("keep");
});

test("aomi-workflow installer runs and installer failures are propagated with backups retained", () => {
  const { source, dest } = fixture();
  put(source, ".codex/skills/aomi-workflow/SKILL.md", "workflow");
  put(source, ".codex/skills/aomi-workflow/scripts/install", "from pathlib import Path\nPath.home().joinpath('installer-called').touch()\nraise SystemExit(7)\n");
  const result = receiver(dest, collect(cfg(source), selected(["--skill", "aomi-workflow"])));
  expect(result.exitCode).not.toBe(0);
  expect(readdirSync(dest)).toContain("installer-called");
  expect(result.stdout.toString()).toContain("Backup and received files:");
});

test("CLI relay sends the source box's edits, not controller skills, over stdin", () => {
  const controller = home();
  const { source, dest } = fixture();
  put(controller, ".codex/skills/probe/SKILL.md", "wrong controller version");
  put(controller, "bin/ssh", `#!/usr/bin/env python3
import os, shlex, subprocess, sys
args=sys.argv[1:]
i=next(i for i,a in enumerate(args) if a.startswith('user@'))
host=args[i].split('@')[1].split('.')[0]
command=shlex.split(args[i+1])
env=dict(os.environ, HOME=os.environ['TEST_SOURCE' if host=='box-a' else 'TEST_DEST'])
env.pop('CODEX_HOME',None)
env.pop('T3CODE_HOME',None)
raise SystemExit(subprocess.run(['bash','-c',command[2]],env=env).returncode)
`);
  chmodSync(join(controller, "bin/ssh"), 0o755);
  const cli = new URL("../../bin/devbox", import.meta.url).pathname;
  const invoke = (...args: string[]) => Bun.spawnSync([cli, "sync", "box-b", "--from", "box-a", "--skill", "probe", ...args], {
    env: { ...process.env, HOME: controller, CODEX_HOME: join(controller, ".codex"), DEVBOX_CONFIG: "/nonexistent",
      PATH: `${controller}/bin:${process.env.PATH}`, TEST_SOURCE: source, TEST_DEST: dest }, stdout: "pipe", stderr: "pipe",
  });
  const dry = invoke("--dry-run");
  expect(dry.exitCode).toBe(0);
  expect(readFileSync(join(dest, ".codex/skills/probe/SKILL.md"), "utf8")).toBe("old skill");
  const applied = invoke();
  expect(applied.exitCode).toBe(0);
  expect(readFileSync(join(dest, ".codex/skills/probe/SKILL.md"), "utf8")).toBe("new skill");
  put(source, ".codex/skills/probe/SKILL.md", "second edit");
  expect(invoke().exitCode).toBe(0);
  expect(readFileSync(join(dest, ".codex/skills/probe/SKILL.md"), "utf8")).toBe("second edit");
});


test("sync works beside the unwritable legacy devbox state directory", () => {
  const { dest, payload } = fixture();
  const legacy = join(dest, ".local/state/devbox");
  mkdirSync(legacy, { recursive: true });
  chmodSync(legacy, 0o555);
  try {
    expect(receiver(dest, payload).exitCode).toBe(0);
    expect(readFileSync(join(dest, ".codex/skills/probe/SKILL.md"), "utf8")).toBe("new skill");
    expect(readdirSync(legacy)).toEqual([]);
    expect(lstatSync(legacy).mode & 0o777).toBe(0o555);
  } finally { chmodSync(legacy, 0o755); }
});

test("terminal key references follow env scope and reject plaintext before transfer or writes", () => {
  const { source, dest } = fixture();
  const path = ".config/1password-terminal/api-keys.env";
  const refs = "ELEVEN_API_KEY=op://Employee/ELEVEN_API_KEY/credential\n";
  put(source, path, refs);
  expect(collect(cfg(source), selected(["--skills"])).files.some(f => f.path.startsWith("terminal/"))).toBe(false);
  const payload = collect(cfg(source), selected(["--env"]));
  expect(receiver(dest, payload, "dry").exitCode).toBe(0);
  expect(readdirSync(dest)).not.toContain(".config");
  expect(receiver(dest, payload).exitCode).toBe(0);
  expect(readFileSync(join(dest, path), "utf8")).toBe(refs);
  expect(lstatSync(join(dest, path)).mode & 0o777).toBe(0o600);
  const invalid = "ELEVEN_API_KEY=fixture-plaintext\n";
  put(source, path, invalid);
  expect(() => collect(cfg(source), selected([]))).toThrow("only NAME=op:// references");
  payload.files.find(f => f.path === "terminal/api-keys.env")!.data = Buffer.from(invalid).toString("base64");
  expect(receiver(dest, payload).exitCode).not.toBe(0);
  expect(readFileSync(join(dest, path), "utf8")).toBe(refs);
});
