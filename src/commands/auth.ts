import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { readText, writePrivate } from "../core/files";
import { readEnvFile, withSetting } from "../core/envfile";
import { have, must, probe, succeeds } from "../core/proc";
import { log, say, warn } from "../core/out";
import { opWithToken } from "./op";
import { editT3Settings } from "../core/t3settings";

const agentEnvFile = (cfg: Config): string => `${cfg.home}/.config/devbox/agents.env`;

export function subscriptionCache(text: string): boolean {
  try {
    const auth = JSON.parse(text);
    return auth.auth_mode !== "apikey" && !auth.OPENAI_API_KEY &&
      typeof auth.tokens?.access_token === "string" && auth.tokens.access_token.length > 0;
  } catch { return false; }
}

function agentEnv(cfg: Config): Record<string, string | undefined> {
  return {
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    ...(existsSync(agentEnvFile(cfg)) ? readEnvFile(agentEnvFile(cfg), () => undefined) : {}),
    OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined, ANTHROPIC_API_KEY: undefined,
    CODEX_HOME: cfg.codexHome,
  };
}

export async function checkAgents(cfg: Config): Promise<void> {
  const cache = `${cfg.codexHome}/auth.json`;
  const env = agentEnv(cfg);
  if (existsSync(cache)) {
    if (!subscriptionCache(readFileSync(cache, "utf8"))) {
      die("Codex needs a ChatGPT subscription login: codex login --device-auth; then devbox auth");
    }
    if (!(await succeeds(["codex", "login", "status"], { env }))) die("Codex is not signed in; run devbox auth on this box");
  }
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !existsSync(`${cfg.home}/.claude/.credentials.json`)) return;
  const result = await probe(["claude", "auth", "status", "--json"], { env });
  let loggedIn = false;
  try {
    const status = JSON.parse(result.stdout);
    loggedIn = status.loggedIn === true && ["claude.ai", "oauth_token"].includes(status.authMethod);
  } catch {}
  if (!result.ok || !loggedIn) die("Claude needs subscription authentication; run claude auth login or install a claude setup-token token, then devbox auth");
}

/** T3 keeps one Antigravity (Gemini) profile per provider instance, named by the instance ID's sha256. */
export const geminiLogin = (cfg: Config): string =>
  `${cfg.t3Home}/userdata/providers/antigravity/${createHash("sha256").update("antigravity").digest("hex")}/antigravity-acp/antigravity-oauth-token`;

/** Gemini in T3 signs in with the Google login kept in Routine, once, so no box signs in by hand. */
async function installGemini(cfg: Config): Promise<void> {
  // T3 leaves Antigravity off until its settings turn the instance on.
  editT3Settings(cfg, (settings) => {
    const instances = (settings.providerInstances ?? {}) as Record<string, Record<string, unknown>>;
    const { enabled: _, ...config } = (instances.antigravity?.config ?? {}) as Record<string, unknown>;
    instances.antigravity = { ...instances.antigravity, driver: "antigravity", enabled: true, config };
    settings.providerInstances = instances;
  });
  if (existsSync(geminiLogin(cfg))) return; // T3 refreshes it in place
  if (!have("op") || !existsSync(cfg.opTokenFile)) return warn("no 1Password service account here; T3 offers no Gemini until you sign in to it");
  const login = await opWithToken(cfg, ["read", "op://Routine/Antigravity/credential"], { stdout: "pipe", stderr: "ignore" });
  if (!login.ok || login.stdout === "") return warn("no Gemini login at op://Routine/Antigravity/credential; T3 offers no Gemini on this box");
  mkdirSync(dirname(geminiLogin(cfg)), { recursive: true, mode: 0o700 });
  writePrivate(geminiLogin(cfg), login.stdout);
}

/** A Claude setup-token, trimmed, or a reason it is not one. */
export function claudeToken(token: string): string {
  const value = token.trim();
  if (!value.startsWith("sk-ant-oat") || /[\s"'\\$`]/.test(value)) die("not a Claude setup-token (expected sk-ant-oat..., from claude setup-token)");
  return value;
}

/**
 * Install a new Claude setup-token on this box. The token comes from a file
 * or stdin, never argv. Use a token made for boxes with claude setup-token;
 * never copy ~/.claude/.credentials.json between hosts, because its refresh
 * token rotates and the copies log each other out.
 */
async function installClaudeToken(cfg: Config, source: string): Promise<void> {
  const text = source === "-" ? await new Response(Bun.stdin.stream()).text() : readFileSync(source, "utf8");
  writePrivate(agentEnvFile(cfg), withSetting(readText(agentEnvFile(cfg)) ?? "", "CLAUDE_CODE_OAUTH_TOKEN", claudeToken(text)));
  log(`Claude setup-token installed in ${agentEnvFile(cfg)}`);
}

/** Consume only files staged by the enrollment job, before the first T3 launch. */
async function install(cfg: Config): Promise<void> {
  const dir = `${cfg.home}/.devbox-new`;
  const inputs = ["op.env", "gh-token", "codex-auth.json", "claude-token"]
    .filter((name) => existsSync(`${dir}/${name}`));
  if (!inputs.length) die("no credentials staged in ~/.devbox-new");
  try {
    if (inputs.includes("op.env")) {
      const token = readFileSync(`${dir}/op.env`, "utf8").trim();
      if (!/^OP_SERVICE_ACCOUNT_TOKEN=[^\s"'\\$`]+$/.test(token)) die("invalid op.env");
      writePrivate(cfg.opTokenFile, `${token}\n`);
    }
    if (inputs.includes("gh-token")) {
      const env = { GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_CONFIG_DIR: cfg.ghConfigDir };
      await must(["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"], {
        stdin: { file: `${dir}/gh-token` }, env, stdout: "ignore", stderr: "ignore",
      });
      await must(["gh", "auth", "setup-git", "--hostname", "github.com"], { env });
    }
    if (inputs.includes("codex-auth.json")) {
      const cache = readFileSync(`${dir}/codex-auth.json`, "utf8");
      if (!subscriptionCache(cache)) die("provided Codex credentials are not a ChatGPT subscription login");
      mkdirSync(cfg.codexHome, { recursive: true, mode: 0o700 });
      chmodSync(cfg.codexHome, 0o700);
      writePrivate(`${cfg.codexHome}/auth.json`, cache);
    }
    if (inputs.includes("claude-token")) await installClaudeToken(cfg, `${dir}/claude-token`);
  } finally {
    for (const name of inputs) rmSync(`${dir}/${name}`, { force: true });
  }
}

export async function auth(cfg: Config, args: string[] = []): Promise<void> {
  const usage = "usage: devbox auth [--install|--claude-token <file|->]";
  if (args[0] === "-h" || args[0] === "--help") return say(usage);
  if (args.length === 1 && args[0] === "--install") await install(cfg);
  else if (args.length === 2 && args[0] === "--claude-token") await installClaudeToken(cfg, args[1]!);
  else if (args.length) die(usage);
  if (existsSync(cfg.opTokenFile)) await installGemini(cfg);
  if (args[0] !== "--install") await checkAgents(cfg);
  if (args.length) log("Restart T3 when idle to load updated credentials.");
}
