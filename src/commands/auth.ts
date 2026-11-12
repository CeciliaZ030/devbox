import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { readText, writePrivate } from "../core/files";
import { readEnvFile } from "../core/envfile";
import { have, must, probe, succeeds } from "../core/proc";
import { log } from "../core/out";
import { checkActive } from "./active";

export const agentEnvFile = (cfg: Config): string => `${cfg.home}/.config/devbox/agents.env`;

export function subscriptionCache(text: string): boolean {
  try {
    const auth = JSON.parse(text);
    return auth.auth_mode !== "apikey" && !auth.OPENAI_API_KEY &&
      typeof auth.tokens?.access_token === "string" && auth.tokens.access_token.length > 0;
  } catch { return false; }
}

export function agentEnv(cfg: Config): Record<string, string | undefined> {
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
    writePrivate(agentEnvFile(cfg), `CLAUDE_CODE_OAUTH_TOKEN=${token}\n`);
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
  log("Claude and Codex subscription credentials available");
}

export async function auth(cfg: Config): Promise<void> {
  const running = await succeeds(["systemctl", "--user", "is-active", "--quiet", "t3code.service"]);
  if (running) await checkActive(cfg);
  await authenticate(cfg);
  if (running) {
    await must(["systemctl", "--user", "restart", "t3code.service"]);
  }
}
