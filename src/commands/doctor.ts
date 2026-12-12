import { existsSync, lstatSync } from "node:fs";
import { PG_MAJOR, PG_PORT, type Config } from "../core/config";
import { Exit } from "../core/errors";
import { hasContent, isDir } from "../core/files";
import { prependPath, userName } from "../core/host";
import { log, say } from "../core/out";
import { have, probe, succeeds } from "../core/proc";
import { hasTun } from "./boot";
import { checkAgents } from "./auth";
import { opWithToken } from "./op";

/** One line per check. A check is a command that must succeed, or a fact already known. */
class Checklist {
  failed = false;

  async check(label: string, test: string[] | boolean, env?: Record<string, string | undefined>): Promise<void> {
    const passed = typeof test === "boolean" ? test : await succeeds(test, { env });
    this.report(passed, label);
  }

  report(passed: boolean, label: string): void {
    say(`  ${passed ? "ok  " : "FAIL"}  ${label}`);
    if (!passed) this.failed = true;
  }

  finish(): void {
    if (this.failed) throw new Exit(1);
  }
}

const sh = (script: string): string[] => ["sh", "-c", script];
const T3_ACTIVE = "systemctl --user list-units --all --no-legend 't3*' 2>/dev/null | grep -q ' active '";
const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

export async function doctor(cfg: Config, args: string[]): Promise<void> {
  if (args[0] === "--golden") return doctorGolden(cfg);
  const home = cfg.home;
  const user = await userName();
  const list = new Checklist();
  prependPath(`${home}/.local/bin`, `${home}/.cargo/bin`);

  log("tools");
  await list.check("managed skills match GitHub", ["python3", `${home}/.agents/bin/skills-sync`, "--check"]);
  await list.check("devbox-boot.service enabled", ["systemctl", "is-enabled", "devbox-boot.service"]);
  await list.check("devbox-idle.timer active", ["systemctl", "is-active", "devbox-idle.timer"]);
  const boxId = cfg.get("DEVBOX_BOX_ID") ?? cfg.get("BOAT_ID") ?? "self";
  await list.check(
    "boat can extend this box (idle timer)",
    sh(`PATH="$HOME/.ascii/bin:$PATH" boat --no-update --json info '${boxId}' | jq -e '(.sandbox // .).id'`),
  );
  await list.check("gh can read product-mono", ["gh", "api", "repos/aomi-labs/product-mono"], {
    GITHUB_TOKEN: undefined,
    GH_CONFIG_DIR: `${home}/.config/gh-devbox`,
  });
  await list.check("git fetches product-mono", ["git", "-C", cfg.productMonoDir, "ls-remote", "-q", "origin", "HEAD"]);
  await list.check("rustup toolchain from rust-toolchain.toml", sh(`cd '${cfg.productMonoDir}' && rustup show active-toolchain`));
  await list.check("aomi-dev on PATH", ["aomi-dev", "--help"]);
  await list.check("aomi-dev host dir is the persistent symlink", isLink(`${home}/.cache/aomi-dev`));

  log("PostgreSQL");
  await list.check(
    `postgres ${PG_MAJOR} on 127.0.0.1:${PG_PORT}`,
    sh(`PGPASSWORD=postgres psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d postgres -tAc 'show server_version' | grep -q '^${PG_MAJOR}'`),
  );

  log("Tailscale");
  let tailscale: { BackendState?: unknown; Self?: { DNSName?: unknown; KeyExpiry?: unknown } } | undefined;
  try {
    tailscale = JSON.parse((await probe(["tailscale", "status", "--json"])).stdout);
  } catch {
    tailscale = undefined;
  }
  await list.check("tailscale up", tailscale?.BackendState === "Running");
  if (hasTun()) await list.check("ufw lets tailnet peers in", sh("sudo ufw status | grep -q '^Anywhere on tailscale0 .*ALLOW'"));
  if (tailscale !== undefined) {
    say(`        name: ${tailscale.Self?.DNSName ?? null}`);
    say(`        key expiry: ${tailscale.Self?.KeyExpiry ?? "disabled"}`);
  }

  log("T3 Code");
  await list.check(`lingering enabled for ${user}`, sh(`loginctl show-user '${user}' -p Linger | grep -q yes`));
  await list.check("t3 user service active", sh(T3_ACTIVE));
  await checkAgents(cfg);

  log("1Password");
  await list.check(
    `token file is private (0600 ${user})`,
    sh(`[ "$(stat -c '%a %U' '${cfg.opTokenFile}')" = '600 ${user}' ]`),
  );
  if (hasContent(cfg.opTokenFile) && have("op")) {
    const listed = await opWithToken(cfg, ["vault", "list", "--format", "json"], { stdout: "pipe", stderr: "ignore" });
    let vaults: string[] = [];
    try {
      vaults = (JSON.parse(listed.stdout) as { name: string }[]).map((vault) => vault.name);
    } catch {
      // no readable vault list
    }
    say(`        vaults: ${vaults.join(",")}`);
    const only = vaults.length === 1 && vaults[0] === cfg.opVault;
    list.report(only, only ? `only "${cfg.opVault}" is readable` : `service account must read only "${cfg.opVault}"`);
  }
  list.finish();
}

const TOKEN_SHAPES =
  "(^|[^[:alnum:]_])ops_[A-Za-z0-9_-]{100,}|gh[pousr]_[A-Za-z0-9]{20,}|tskey-(auth|client)-[A-Za-z0-9_-]{40,}";
const SCAN_SKIPS = ["node_modules", "target", ".git", ".cargo", ".rustup", ".t3"];

/** A golden image must hold no credential. Every check here is about absence. */
async function doctorGolden(cfg: Config): Promise<void> {
  const home = cfg.home;
  const list = new Checklist();
  prependPath(`${home}/.local/bin`, `${home}/.cargo/bin`);
  const ghSignedOut = (dir: string): string[] =>
    sh(`! env -u GITHUB_TOKEN -u GH_TOKEN GH_CONFIG_DIR='${dir}' gh auth status 2>/dev/null`);

  log("golden: nothing signed in");
  await list.check("no 1Password token file", !existsSync(cfg.opTokenFile));
  await list.check("no devbox gh login", ghSignedOut(`${home}/.config/gh-devbox`));
  await list.check("no default gh login", ghSignedOut(`${home}/.config/gh`));
  await list.check("tailscale logged out", sh('[ "$(tailscale status --json 2>/dev/null | jq -r .BackendState)" != Running ]'));
  await list.check("no tailscale state", !hasContent("/var/lib/tailscale/tailscaled.state"));
  await list.check("no T3 service", sh(`! ${T3_ACTIVE}`));
  await list.check("no git credentials file", !existsSync(`${home}/.git-credentials`));
  await list.check("no saved SSH host identity", !existsSync(`${home}/.local/state/devbox/ssh-host-keys`));
  await list.check("no joined SSH identity marker", !existsSync(`${home}/.config/devbox/ssh-identity-ready`));
  await list.check("no Codex auth file", !existsSync(`${cfg.codexHome}/auth.json`));
  await list.check("no default Codex auth file", !existsSync(`${home}/.codex/auth.json`));
  await list.check("no Claude auth file", !existsSync(`${home}/.claude/.credentials.json`));
  await list.check("no agent API environment", !existsSync(`${home}/.config/devbox/agents.env`));
  await list.check("no mesh SSH key", !existsSync(`${home}/.ssh/devbox_mesh_ed25519`));

  log("golden: tools present");
  await list.check("aomi-dev on PATH", ["aomi-dev", "--help"]);
  await list.check("product-mono checkout", isDir(`${cfg.productMonoDir}/.git`));
  await list.check("frontend checkout", isDir(`${cfg.frontendDir}/.git`));
  await list.check("chrome for warm", have("google-chrome") || have("chromium"));

  log("golden: secret scan of $HOME");
  const scan = await probe(["grep", "-rIl", ...SCAN_SKIPS.map((dir) => `--exclude-dir=${dir}`), "-E", TOKEN_SHAPES, home]);
  const hits = scan.stdout.split("\n").filter(Boolean).slice(0, 5);
  if (hits.length === 0) {
    say("  ok    no token-shaped strings");
  } else {
    say("  FAIL  token-shaped strings in:");
    for (const hit of hits) say(`        ${hit}`);
    list.failed = true;
  }
  list.finish();
}
