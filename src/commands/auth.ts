import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { readText, writePrivate } from "../core/files";
import { readEnvFile, withSetting } from "../core/envfile";
import { have, must, probe, succeeds } from "../core/proc";
import { log, say, warn } from "../core/out";
import { checkActive } from "./active";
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
  if (!existsSync(cache) || !subscriptionCache(readFileSync(cache, "utf8"))) {
    die("Codex needs a ChatGPT subscription login: codex login --device-auth; then devbox auth");
  }
  const env = agentEnv(cfg);
  if (!(await succeeds(["codex", "login", "status"], { env }))) die("Codex is not signed in; run devbox auth on this box");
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

/** Install supplied subscription credentials once; resume preserves refreshed credentials. */
export async function authenticate(cfg: Config): Promise<void> {
  for (const cli of ["claude", "codex"]) if (!have(cli)) die(`${cli} is not installed on this box`);
  const inputs = `${cfg.home}/.devbox-new`;
  if (existsSync(`${inputs}/codex-auth.json`)) {
    const cache = readFileSync(`${inputs}/codex-auth.json`, "utf8");
    if (!subscriptionCache(cache)) die("provided Codex credentials are not a ChatGPT subscription login");
    mkdirSync(cfg.codexHome, { recursive: true, mode: 0o700 });
    chmodSync(cfg.codexHome, 0o700);
    writePrivate(`${cfg.codexHome}/auth.json`, cache);
  }
  if (existsSync(`${inputs}/claude-token`)) {
    const token = readFileSync(`${inputs}/claude-token`, "utf8").trim();
    if (!token.startsWith("sk-ant-oat") || /[\s"\\]/.test(token)) die("invalid Claude subscription token");
    writePrivate(agentEnvFile(cfg), withSetting(readText(agentEnvFile(cfg)) ?? "", "CLAUDE_CODE_OAUTH_TOKEN", token));
  }
  if (existsSync(`${cfg.codexHome}/auth.json`)) chmodSync(`${cfg.codexHome}/auth.json`, 0o600);
  const dropIn = `${cfg.home}/.config/systemd/user/t3code.service.d`;
  mkdirSync(dropIn, { recursive: true });
  writePrivate(`${dropIn}/agents.conf`, `[Service]\nUnsetEnvironment=OPENAI_API_KEY CODEX_API_KEY ANTHROPIC_API_KEY\nEnvironment=CODEX_HOME=${cfg.codexHome}\nEnvironmentFile=-${agentEnvFile(cfg)}\n`);
  await must(["systemctl", "--user", "daemon-reload"]);
  await checkAgents(cfg);
  const bashrc = `${cfg.home}/.bashrc`;
  if (!(readText(bashrc) ?? "").includes("# devbox subscription login")) {
    appendFileSync(bashrc, '\n# devbox subscription login\n' +
      '[ ! -r "$HOME/.config/devbox/agents.env" ] || { . "$HOME/.config/devbox/agents.env"; export CLAUDE_CODE_OAUTH_TOKEN; }\n');
  }
  await installGemini(cfg);
  log("Claude and Codex subscription credentials available");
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

export async function auth(cfg: Config, args: string[] = []): Promise<void> {
  if (args[0] === "-h" || args[0] === "--help") {
    say("usage: devbox auth [--claude-token <file|->]");
    say("Repairs agent logins and restarts T3 when no work is active. --claude-token installs a new");
    say("token from claude setup-token (read from a file, or - for stdin) first.");
    return;
  }
  let tokenSource: string | undefined;
  if (args[0] === "--claude-token") tokenSource = args[1] ?? die("--claude-token needs a file, or - for stdin");
  else if (args.length > 0) die(`unknown auth option: ${args[0]}`);
  const running = await succeeds(["systemctl", "--user", "is-active", "--quiet", "t3code.service"]);
  if (running) await checkActive(cfg);
  if (tokenSource !== undefined) await installClaudeToken(cfg, tokenSource);
  await authenticate(cfg);
  if (running) {
    await must(["systemctl", "--user", "restart", "t3code.service"]);
  }
}
