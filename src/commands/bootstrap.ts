import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import envTemplate from "../../secrets/env.dev.op.tpl" with { type: "text" };
import { BOOT_UNIT, INSTALLED, PG_MAJOR, PG_PORT, type Config } from "../core/config";
import { die, Exit } from "../core/errors";
import { hasContent, isDir, isFile, readText, withTempDir, writePrivate } from "../core/files";
import { interactive, osName, prependPath, userId, userName } from "../core/host";
import { log, say, skip, warn } from "../core/out";
import { bash, capture, have, must, probe, run, succeeds, which } from "../core/proc";
import { selfArtifact, selfPath } from "../core/self";
import { hasTun } from "./boot";
import { installIdleTimer, installSystemFile } from "./idle";

// bootstrap turns a fresh boat VM into a build host. Every step checks what
// is already there first, so running it again only fills what is missing.

/** A bash pipeline whose failure ends bootstrap with the same status. */
async function shell(script: string): Promise<void> {
  const result = await bash(script);
  if (!result.ok) throw new Exit(result.code);
}

// Every apt install goes through here so the index refreshes once per run.
let aptFresh = false;
async function aptInstall(...packages: string[]): Promise<void> {
  const missing: string[] = [];
  for (const name of packages) {
    if (!(await succeeds(["dpkg", "-s", name]))) missing.push(name);
  }
  if (missing.length === 0) return;
  if (!aptFresh) {
    await must(["sudo", "apt-get", "update", "-qq"]);
    aptFresh = true;
  }
  log(`apt install ${missing.join(" ")}`);
  await must(["sudo", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "-qq", ...missing]);
}

/** Register a third-party apt repository, then install from it. */
async function aptRepository(keyCommand: string, sourceLine: string, listFile: string, ...packages: string[]): Promise<void> {
  await shell(keyCommand);
  await shell(`echo "${sourceLine}" | sudo tee /etc/apt/sources.list.d/${listFile} >/dev/null`);
  aptFresh = false;
  await aptInstall(...packages);
}

/** The boot unit runs devbox as root, so Bun has to be where root finds it. */
async function bunForRoot(): Promise<void> {
  if (existsSync("/usr/local/bin/bun")) return;
  log("Bun in /usr/local/bin for the boot unit");
  await must(["sudo", "install", "-m", "0755", process.execPath, "/usr/local/bin/bun"]);
}

async function installSelf(user: string): Promise<void> {
  log("devbox on PATH and boot unit");
  // Snapshots keep /usr/local and enabled units. They drop ~/.cache and
  // firewall rules, so a oneshot unit restores both at every resume.
  if (await succeeds(["test", selfPath(), "-ef", INSTALLED])) {
    skip("running the installed copy");
  } else {
    await withTempDir(async (tmp) => {
      await must(["sudo", "install", "-m", "0755", await selfArtifact(tmp), INSTALLED]);
    });
  }
  const unit = `[Unit]
Description=devbox: restore state that boat snapshots drop
Wants=network-online.target
After=network-online.target tailscaled.service ufw.service

[Service]
Type=oneshot
Environment=HOME=/root
ExecStart=/usr/local/bin/devbox boot ${user}

[Install]
WantedBy=multi-user.target`;
  if (await installSystemFile(BOOT_UNIT, unit)) await must(["sudo", "systemctl", "daemon-reload"]);
  else skip("boot unit up to date");
  await must(["sudo", "systemctl", "enable", "--quiet", "devbox-boot.service"]);
  await installIdleTimer();
}

async function github(cfg: Config, golden: boolean): Promise<void> {
  const home = cfg.home;
  log("gh CLI");
  if (have("gh")) {
    skip(`gh ${(await capture(["gh", "--version"])).stdout.split("\n")[0]?.split(/\s+/)[2] ?? ""}`);
  } else {
    await aptRepository(
      "curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg status=none",
      "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main",
      "github-cli.list",
      "gh",
    );
  }
  // boat injects a GITHUB_TOKEN into SSH sessions and rewrites
  // ~/.config/gh/hosts.yml with its own GitHub app token. Neither can read org
  // repos such as aomi-labs/product-mono. gh keeps our login in its own config
  // dir, and shells, git and the T3 service all point at it.
  delete process.env.GITHUB_TOKEN;
  const ghDir = `${home}/.config/gh-devbox`;
  process.env.GH_CONFIG_DIR = ghDir;
  const dropIn = `${home}/.config/systemd/user/t3code.service.d`;
  for (const dir of [ghDir, `${home}/.config/environment.d`, dropIn]) mkdirSync(dir, { recursive: true });
  if (!(readText(`${home}/.bashrc`) ?? "").includes("devbox/op.env")) {
    appendFileSync(
      `${home}/.bashrc`,
      "\n# devbox: GitHub login boat cannot overwrite, plus the 1Password token for op:// refs\n" +
        'unset GITHUB_TOKEN\nexport GH_CONFIG_DIR="$HOME/.config/gh-devbox"\n' +
        `[ -r "${cfg.opTokenFile}" ] && { set -a; . "${cfg.opTokenFile}"; set +a; }\n`,
    );
  }
  writeFileSync(`${home}/.config/environment.d/50-devbox-gh.conf`, `GH_CONFIG_DIR=${ghDir}\n`);
  writeFileSync(
    `${dropIn}/gh.conf`,
    `[Service]\nEnvironment=GH_CONFIG_DIR=${ghDir}\nUnsetEnvironment=GITHUB_TOKEN\nEnvironmentFile=-${cfg.opTokenFile}\n`,
  );
  await succeeds(["systemctl", "--user", "daemon-reload"]);

  const tokenFile = cfg.get("DEVBOX_GH_TOKEN_FILE") ?? "";
  if (await succeeds(["gh", "api", "repos/aomi-labs/product-mono"])) {
    skip("gh signed in with product-mono access");
  } else if (tokenFile !== "" && hasContent(tokenFile)) {
    log(`gh sign-in from ${tokenFile}`);
    await must(["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"], {
      stdin: { file: tokenFile },
    });
  } else if (golden) {
    die("golden needs DEVBOX_GH_TOKEN_FILE to clone the repositories");
  } else {
    log("gh sign-in (interactive)");
    await must(["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--scopes", "repo,read:org,workflow"]);
  }
  const helper = "credential.https://github.com.helper";
  await run(["git", "config", "--global", "--unset-all", helper]);
  await must(["git", "config", "--global", "--add", helper, ""]);
  await must(["git", "config", "--global", "--add", helper, `!env -u GITHUB_TOKEN GH_CONFIG_DIR=${ghDir} gh auth git-credential`]);
}

async function onePassword(cfg: Config, golden: boolean): Promise<void> {
  log("1Password CLI");
  if (have("op")) {
    skip(`op ${(await capture(["op", "--version"])).stdout}`);
  } else {
    await aptRepository(
      "curl -fsSL https://downloads.1password.com/linux/keys/1password.asc | sudo gpg --batch --yes --dearmor --output /usr/share/keyrings/1password-archive-keyring.gpg",
      "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/1password-archive-keyring.gpg] https://downloads.1password.com/linux/debian/$(dpkg --print-architecture) stable main",
      "1password.list",
      "1password-cli",
    );
  }
  if (golden) return skip("golden: no service account token");
  if (hasContent(cfg.opTokenFile)) return skip("service account token present");
  if (!interactive()) return warn(`no token at ${cfg.opTokenFile}; rerun bootstrap in a terminal to paste it`);
  log(`paste the service account token for the "${cfg.opVault}" vault (input hidden)`);
  // bash reads the line so the terminal does not echo it.
  const token = (await capture(["bash", "-c", 'IFS= read -rs token; printf %s "$token"'])).stdout;
  say();
  if (token === "") die("empty token");
  writePrivate(cfg.opTokenFile, `OP_SERVICE_ACCOUNT_TOKEN=${token}\n`);
}

async function postgres(): Promise<void> {
  log(`PostgreSQL ${PG_MAJOR} on 127.0.0.1:${PG_PORT}`);
  if (await succeeds(["dpkg", "-s", `postgresql-${PG_MAJOR}`])) {
    skip(`postgresql-${PG_MAJOR} installed`);
  } else {
    await aptInstall("postgresql-common");
    // Ubuntu 24.04 ships PostgreSQL 16; aomi-dev needs 17 or newer.
    await must(["sudo", "/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh", "-y"]);
    aptFresh = false;
    await aptInstall(`postgresql-${PG_MAJOR}`);
  }
  const listening = await probe(["sudo", "-u", "postgres", "psql", "-p", PG_PORT, "-tAc", "show listen_addresses"]);
  if (listening.stdout !== "localhost") {
    await must(["sudo", "pg_conftool", PG_MAJOR, "main", "set", "port", PG_PORT]);
    await must(["sudo", "pg_conftool", PG_MAJOR, "main", "set", "listen_addresses", "localhost"]);
    await must(["sudo", "systemctl", "restart", `postgresql@${PG_MAJOR}-main`]);
  } else {
    skip("port and listen address set");
  }
  await must(["sudo", "systemctl", "enable", "--quiet", `postgresql@${PG_MAJOR}-main`]);
  // aomi-dev connects as postgres/postgres over loopback. The server only
  // listens on localhost, so this password never leaves the VM.
  const login = ["psql", "-h", "127.0.0.1", "-p", PG_PORT, "-U", "postgres", "-d", "postgres", "-tAc", "select 1"];
  if (await succeeds(login, { env: { PGPASSWORD: "postgres" } })) {
    skip("postgres login works");
  } else {
    await must(["sudo", "-u", "postgres", "psql", "-p", PG_PORT, "-qc", "alter user postgres password 'postgres'"]);
  }
}

async function checkouts(cfg: Config): Promise<void> {
  log("product-mono and frontend checkouts");
  if (isDir(`${cfg.productMonoDir}/.git`)) {
    skip(`${cfg.productMonoDir} exists (${(await capture(["git", "-C", cfg.productMonoDir, "remote", "get-url", "origin"])).stdout})`);
  } else {
    mkdirSync(cfg.codeDir, { recursive: true });
    await must(["git", "clone", "--filter=blob:none", cfg.productMonoUrl, cfg.productMonoDir]);
  }
  if (isDir(`${cfg.frontendDir}/.git`)) {
    skip(`${cfg.frontendDir} exists`);
  } else {
    await must(["git", "clone", "--filter=blob:none", cfg.frontendUrl, cfg.frontendDir]);
  }
  // .env.dev holds op:// references only, so it is safe in the snapshot.
  if (isFile(`${cfg.productMonoDir}/.env.dev`)) skip(".env.dev present");
  else writeFileSync(`${cfg.productMonoDir}/.env.dev`, envTemplate.replaceAll("/home/<user>", cfg.home));
}

async function rust(cfg: Config): Promise<void> {
  log("Rust toolchain from product-mono/rust-toolchain.toml");
  // boat images ship rustup in /usr/local/cargo with RUSTUP_HOME set and
  // CARGO_HOME unset. rustup then looks for itself in ~/.cargo and fails, so
  // point CARGO_HOME at the directory that holds the existing rustup.
  const rustup = which("rustup");
  if (rustup !== null) {
    process.env.CARGO_HOME ||= dirname(dirname(rustup));
  } else {
    await shell("curl -fsSL https://sh.rustup.rs | sh -s -- -y --default-toolchain none --profile minimal");
    process.env.CARGO_HOME ||= `${cfg.home}/.cargo`;
  }
  prependPath(`${process.env.CARGO_HOME}/bin`);
  const toolchainFile = `${cfg.productMonoDir}/rust-toolchain.toml`;
  const toolchain = readFileSync(toolchainFile, "utf8");
  const channel = /^channel *= *"(.*)"/m.exec(toolchain)?.[1] ?? "";
  const components = (/^components *= *\[(.*)\]/m.exec(toolchain)?.[1] ?? "").replace(/[" ]/g, "");
  if (channel === "") die(`no channel in ${toolchainFile}`);
  const installed = (await capture(["rustup", "toolchain", "list"])).stdout.split("\n");
  if (installed.some((line) => line.startsWith(channel))) {
    skip(`toolchain ${channel} installed`);
  } else {
    await must(["rustup", "toolchain", "install", channel, "--profile", "minimal", ...(components === "" ? [] : ["--component", components])]);
  }
}

const POLICY = { cache_gib: 60, reserve_gib: 15, stop_free_gib: 8, memory_reserve_gib: 2, rust_worker_gib: 3 };

async function aomiDev(cfg: Config): Promise<void> {
  const home = cfg.home;
  log("aomi-dev");
  // The installer is idempotent: it reuses an existing version directory.
  await must(["python3", `${cfg.productMonoDir}/.agents/skills/aomi-workflow/scripts/install`]);
  prependPath(`${home}/.local/bin`);

  log("aomi-dev workspace vm (both repos)");
  let registered = false;
  try {
    const workspaces: unknown = JSON.parse((await probe(["aomi-dev", "workspace", "list"])).stdout);
    registered = Object.values(workspaces as object).some((workspace) => (workspace as { name?: unknown })?.name === "vm");
  } catch {
    // no workspace list yet
  }
  if (registered) skip("workspace vm registered");
  else {
    await must(
      ["aomi-dev", "workspace", "adopt", "vm", "--repos", "both", "--backend", cfg.productMonoDir, "--frontend", cfg.frontendDir],
      { cwd: cfg.productMonoDir },
    );
  }

  log("aomi-dev host policy (cache_gib 60, reserve_gib 15, stop_free_gib 8, memory_reserve_gib 2, rust_worker_gib 3)");
  // aomi-dev reads ~/.cache/aomi-dev/policy.json and has no other override.
  // boat snapshots drop ~/.cache, so that directory lives in ~/.local/state
  // and the boot unit links it back at every resume.
  const host = `${home}/.cache/aomi-dev`;
  const keep = `${home}/.local/state/aomi-dev`;
  const isLink = (): boolean => {
    try {
      return lstatSync(host).isSymbolicLink();
    } catch {
      return false;
    }
  };
  if (isDir(host) && !isLink()) {
    if (existsSync(keep)) die(`both ${host} and ${keep} exist; merge them by hand`);
    mkdirSync(dirname(keep), { recursive: true });
    renameSync(host, keep);
  }
  mkdirSync(keep, { recursive: true });
  mkdirSync(dirname(host), { recursive: true });
  if (!isLink()) await must(["ln", "-s", keep, host]);
  const policyPath = `${keep}/policy.json`;
  const current = existsSync(policyPath) ? (JSON.parse(readFileSync(policyPath, "utf8")) as Record<string, unknown>) : {};
  // aomi-dev no longer has Cargo lanes; drop the old keys.
  const { cargo_lanes: _lanes, max_jobs: _jobs, ...kept } = current;
  const wanted = { ...kept, ...POLICY };
  if (Bun.deepEquals(wanted, current)) {
    say("    skip: policy up to date");
  } else {
    writeFileSync(policyPath, `${JSON.stringify(wanted, null, 2)}\n`);
    say(`    wrote ${policyPath}`);
  }
}

async function tailscale(cfg: Config, golden: boolean, user: string): Promise<void> {
  log("Tailscale");
  if (have("tailscale")) skip(`tailscale ${(await capture(["tailscale", "version"])).stdout.split("\n")[0]}`);
  else await shell("curl -fsSL https://tailscale.com/install.sh | sh");
  let flags = "";
  if (hasTun()) {
    skip("/dev/net/tun present; kernel networking");
  } else {
    flags = "--tun=userspace-networking";
    warn(`/dev/net/tun missing; tailscaled runs with ${flags}`);
  }
  const wanted = `FLAGS="${flags}"`;
  if (!(readText("/etc/default/tailscaled") ?? "").split("\n").includes(wanted)) {
    await run(["sudo", "sed", "-i", "/^FLAGS=/d", "/etc/default/tailscaled"], { stderr: "ignore" });
    await must(["sudo", "tee", "-a", "/etc/default/tailscaled"], { stdin: `${wanted}\n`, stdout: "ignore" });
    await must(["sudo", "systemctl", "restart", "tailscaled"]);
  }
  await must(["sudo", "systemctl", "enable", "--quiet", "tailscaled"]);
  if (golden) {
    skip("golden: tailscale stays logged out; devbox join signs each box in");
  } else {
    if (await succeeds(["tailscale", "status"])) skip("tailscale is up");
    else {
      // A fixed --hostname keeps the MagicDNS name stable; boat resets the OS
      // hostname at every resume. --operator lets aomi-dev run `tailscale serve`.
      await must(["sudo", "tailscale", "up", `--hostname=${cfg.tsHostname}`, `--operator=${user}`]);
    }
    await must(["sudo", "tailscale", "set", `--hostname=${cfg.tsHostname}`, `--operator=${user}`]);
  }
  await must(["sudo", "systemctl", "start", "devbox-boot.service"]);
}

async function chrome(): Promise<void> {
  log("headless Chrome for devbox warm");
  if (have("google-chrome") || have("chromium")) return skip("chrome installed");
  await aptRepository(
    "curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | sudo gpg --batch --yes --dearmor --output /usr/share/keyrings/google-chrome.gpg",
    "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main",
    "google-chrome.list",
    "google-chrome-stable",
  );
}

async function t3(cfg: Config, golden: boolean): Promise<void> {
  log("T3 Code (headless)");
  prependPath(`${cfg.home}/.local/bin`);
  if (have("t3")) skip("t3 installed");
  else {
    await shell("curl -fsSL https://t3.codes/install.sh | sh");
    if (!have("t3")) die("t3 installed but not on PATH; open a new shell and rerun bootstrap");
  }
  if (golden) {
    skip("golden: no T3 account; devbox join starts the service with tailnet access");
  } else if (await succeeds(["sh", "-c", "systemctl --user list-units --all --no-legend 't3*' 2>/dev/null | grep -q ' active '"])) {
    skip("t3 user service active");
  } else {
    await must(["t3", "up", "--connect", "--yes"]);
  }
}

export async function bootstrap(cfg: Config, args: string[]): Promise<void> {
  // --golden builds the snapshot every box starts from: tools, checkouts and
  // caches, but no 1Password token, no Tailscale identity and no GitHub
  // login. DEVBOX_GH_TOKEN_FILE lends a token for the clones; `devbox scrub`
  // removes it afterwards.
  let golden = false;
  for (const arg of args) {
    if (arg === "--golden") golden = true;
    else if (arg === "-h" || arg === "--help") return say("usage: devbox bootstrap [--golden]");
    else die(`unknown bootstrap option: ${arg}`);
  }
  if ((await osName()) !== "Linux") die("bootstrap runs on the Linux VM only");
  if ((await userId()) === "0") die("run bootstrap as the normal user; it uses sudo where needed");
  if (!(await succeeds(["sudo", "-n", "true"]))) die("bootstrap needs passwordless sudo");
  const user = await userName();

  log("base packages and Rust build dependencies");
  await aptInstall(
    "ca-certificates", "curl", "gnupg", "jq", "git", "build-essential", "pkg-config",
    "libssl-dev", "libpq-dev", "protobuf-compiler", "clang", "cmake", "python3",
  );
  await bunForRoot();
  await installSelf(user);
  await github(cfg, golden);
  await onePassword(cfg, golden);
  await postgres();
  await checkouts(cfg);
  await rust(cfg);
  await aomiDev(cfg);
  await tailscale(cfg, golden, user);
  await chrome();
  await t3(cfg, golden);

  say();
  if (golden) {
    log("golden bootstrap done. Run: devbox scrub, then devbox doctor --golden");
    return;
  }
  log("bootstrap done. Next:");
  say(`    - Disable key expiry for '${cfg.tsHostname}' in the Tailscale admin console (Machines > ... > Disable key expiry).`);
  say("    - Run: devbox doctor");
}
