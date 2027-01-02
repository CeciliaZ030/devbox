import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/core/config";
import { parseEnv } from "../../src/core/envfile";

const lookup = (name: string): string | undefined => ({ HOME: "/home/u", TOKEN: "from-env" })[name];

test("reads plain, exported and quoted assignments", () => {
  const { values, exported, problems } = parseEnv(
    ["# comment", "A=1", "export B=two\\ words", "C='$HOME stays'", 'D="$HOME/x and ${A}"', "E=~/code # trailing"].join("\n"),
    lookup,
  );
  expect(values).toEqual({ A: "1", B: "two words", C: "$HOME stays", D: "/home/u/x and 1", E: "/home/u/code" });
  expect([...exported]).toEqual(["B"]);
  expect(problems).toEqual([]);
});

test("quotes, comments and escapes follow the shell", () => {
  const { values } = parseEnv(
    ['A="$HOME/.ssh/k" # mac key', 'B="$HOME"/x', 'C="\\$HOME"', "D='a b'c", "E=plain#kept", 'F="two words"'].join("\n"),
    lookup,
  );
  expect(values).toEqual({ A: "/home/u/.ssh/k", B: "/home/u/x", C: "$HOME", D: "a bc", E: "plain#kept", F: "two words" });
});

test("export NAME marks a name without assigning it", () => {
  const { values, exported } = parseEnv("TOKEN=abc\nexport TOKEN OTHER", lookup);
  expect(values).toEqual({ TOKEN: "abc" });
  expect([...exported].sort()).toEqual(["OTHER", "TOKEN"]);
});

test("a dot line includes another file", () => {
  const dir = mkdtempSync(join(tmpdir(), "devbox-unit."));
  writeFileSync(join(dir, "op.env"), "OP_SERVICE_ACCOUNT_TOKEN=ops_x\n");
  const { values, problems } = parseEnv(`. "${dir}/op.env"\nexport OP_SERVICE_ACCOUNT_TOKEN\n. ${dir}/missing`, lookup, "cfg");
  expect(values.OP_SERVICE_ACCOUNT_TOKEN).toBe("ops_x");
  expect(problems).toEqual([`cfg line 3: cannot read ${dir}/missing`]);
});

test("a line that is not a setting is reported by number, never by content", () => {
  const { problems } = parseEnv("A=1\nrm -rf / secret-looking-text", lookup, "cfg");
  expect(problems).toEqual(["cfg line 2: not a setting, ignored"]);
});

test("the config file wins over the environment, and exports reach child commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "devbox-unit."));
  const file = join(dir, "env");
  writeFileSync(file, "DEVBOX_LOCAL_PORT=9000\nDEVBOX_CODE_DIR=/work\nexport OP_SERVICE_ACCOUNT_TOKEN=ops_y\nPRIVATE=1\n");
  const environment: Record<string, string | undefined> = { HOME: "/home/u", DEVBOX_CONFIG: file, DEVBOX_LOCAL_PORT: "9001" };
  const cfg = loadConfig(environment);
  expect(cfg.localPort).toBe("9000");
  expect(cfg.codeDir).toBe("/work");
  expect(cfg.productMonoDir).toBe("/work/product-mono");
  expect(cfg.get("PRIVATE")).toBe("1");
  expect(environment.OP_SERVICE_ACCOUNT_TOKEN).toBe("ops_y");
  expect(environment.DEVBOX_LOCAL_PORT).toBe("9000");
  expect(environment.PRIVATE).toBeUndefined();
});

test("defaults follow the home directory and empty counts as unset", () => {
  const cfg = loadConfig({ HOME: "/home/u", DEVBOX_CONFIG: "/nonexistent", DEVBOX_LOCAL_PORT: "", DEVBOX_CODE_DIR: "" });
  expect(cfg.productMonoDir).toBe("/home/u/code/product-mono");
  expect(cfg.localPort).toBe("8078");
  expect(cfg.codeDir).toBe("/home/u/code");
});
