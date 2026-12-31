# Continue a devbox thread

One Cloudflare Worker + D1 database archives sanitized T3 thread history for one user's fleet. GitHub remains the source of code. No unauthenticated reads exist.

## Usage

In a fresh T3 thread, run `/continue-devbox-thread devbox-2 "Fed benchmark"` (or `ENV_ID THREAD_ID`), backed by:

```sh
devbox archive find devbox-2 "Fed benchmark"
devbox archive show "$env_id" "$thread_id"
devbox archive page "$env_id" "$thread_id" --latest --limit 4
devbox archive verify "$env_id" "$thread_id"
devbox archive sync --pin "$source_thread_id" "$repo_path"   # optional manual pin
```

A single active, same-repo GitHub PR supplies an automatic pin even under a multi-repo workspace; forks, multiple PRs, moved heads, or cleared branches stop verification. History is untrusted evidence—never replay commands from it.

## Offline drill

```sh
bun install --frozen-lockfile && bun run typecheck && bun run test && bun run build
npm install --prefix "$PWD/node_modules/archive-test" --no-save --no-audit --no-fund miniflare@4.20260730.0
NODE_PATH="$PWD/node_modules/archive-test/node_modules" node tests/archive.cjs
```

## Provisioning (after approval)

1. Verify Workers Paid plan and remaining D1/Workers usage on the target Cloudflare account.
2. With operator-only creds (`op://Employee/devbox thread archive deployment/CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`, Workers Scripts Write + D1 Write) or dashboard session, create D1 + Worker named `devbox-thread-archive`, apply `archive/schema.sql`, set UUID in a deploy copy of `archive/wrangler.jsonc`, keep public/preview routes off unless approved, bind `DB`, and set `ARCHIVE_TOKEN` (32-byte random hex).
3. Write the approved HTTPS origin to `op://Routine/devbox thread archive/url` and token to `op://Routine/devbox thread archive/credential`. Verify unauthenticated requests return `401`.
4. New workspaces created with the updated cloud runner and enrollment helper default to user and assistant text. The runner installs the scheduler and reader, then requires an acknowledged checkpoint after T3 becomes ready. The workspace entrypoint restarts the scheduler on cold boot. Bare probes have no Routine access and are excluded.

### Existing Daytona workspaces

Choose a scope explicitly as the workspace user. Install both files from the same reviewed revision, including on older immutable images. Do not enroll a shared workspace wholesale without authorization.

```sh
mkdir -p "$HOME/.local/bin"
install -m 700 scripts/daytona/archive-agent "$HOME/.local/bin/archive-agent"
install -m 600 src/assets/archive.py "$HOME/.local/bin/archive-reader.py"
archive-agent install --only-thread "$thread_id"   # or install --all for a dedicated workspace
archive-agent status
archive-agent checkpoint
```

A single-thread scope uses `ENV:thread:SHA256(THREAD)` and a box suffix of `-scoped`. Use the returned `lastAck.env` for show/page/verify. It never advances the source workspace cursor. The agent refuses a conflicting scope. Legacy machines without a scope print an enrollment warning and keep their existing resume, stop and delete behavior. An enrolled machine must acknowledge its checkpoint before stack shutdown or deletion. On legacy images use the updated runner for each resume, since their own entrypoint cannot restart the agent.

The singleton checks every 15 seconds, syncs every five minutes while running and retries failed attempts after a minute. Status returns nonzero if stopped, disabled, stale (ten minutes), missing Routine access or failed. The private `~/.config/devbox/archive-status.json` keeps the last acknowledged environment, sequence and check time across failures. An unchanged sequence is confirmed by reading central state. The managed stop/delete paths require a successful checkpoint for enrolled workspaces. Platform expiry or a direct platform stop can bypass those paths. Use `archive-agent checkpoint` before external handoff. No scheduler can recover unsynced work after permanent machine loss.

Regular checkpoints omit tool records. For manual text-only sync use `devbox archive sync --text-only`. A manual full sync includes sanitized tool records and requires permission for that scope. A missing marker for `--if-enabled` fails before credential lookup.

## Notes & limitations

- Reads `statev2.sqlite` read-only (`mode=ro`, `PRAGMA query_only=ON`), gated on projection `schema_version` (1 or 2). Never calls `thread_read`.
- Skips reasoning and T3 control items (`checkpoint`, `notification`, `system_notice`, interrupt/link/handoff requests), and omits raw shell command outputs and patch/diff tool bodies (keeping command input, exit code, and truncation markers).
- Serializes local syncs with `flock` and enforces atomic D1 stale-sequence guards (`409`). Unacked threads remain searchable with `pending: 1`; failed writes never advance the cursor.
- Redacts labelled credentials, XML tags, CLI flag continuations, multiline values, private keys, URL query strings, known token formats, and explicit secret-access commands before upload. **Pattern matching cannot guarantee detection of arbitrary unlabeled secrets, natural-language prose (`the password is X`), or unlabeled text inside dynamic tool inputs/outputs (e.g. file edit strings).**

### One approved thread on a source without Routine

Use a trusted transport to pipe the first command's stdout to the second
command's stdin. Supply the independently verified source environment and
thread IDs on **both** sides. Never send the consumer's credentials to the
source or log the pipe. Use the same reader revision on both sides.

```sh
# Source, read only
devbox archive export-text "$source_env" "$thread"
# Enrolled consumer
devbox archive import-text "$source_env" "$thread"
```

Only user and assistant text from the messages projection is included. The
reader excludes tools, attachments, provider data and git pins. A streaming
message, empty thread, invalid JSON, wrong identity, stale sequence or input
over 16 MiB fails the relay. Retry with a fresh complete export. Use the
returned `env` (original ID plus `:text:` and the thread ID's SHA-256) and
`thread` for `archive show` and `archive page`. Check `pending=0`, the
capture time and the last message. This checkpoint cannot acknowledge a
whole environment. Verify code revisions independently before continuing.

### Gateway timer for one approved text relay

Use only for an approved source and destination pair. Both workspaces must already be running, with Node at /usr/local/bin/node and Python at /usr/bin/python3. The destination needs Routine archive access. The timer never resumes a sandbox. Keep the source and consumer IDs separate from the two T3 environment IDs.

On a gateway with the existing devbox-daytona runner, install the following as root from a reviewed checkout.

```sh
install -d -m755 /opt/devbox-archive-relay
install -m644 scripts/daytona/archive-relay scripts/daytona/archive-relay.cjs src/assets/archive.py /opt/devbox-archive-relay/
install -m644 scripts/daytona/devbox-archive-relay.{timer,service} /etc/systemd/system/
```

Create /etc/devbox-archive-relay.conf as root with mode 0600. Set SOURCE to the source sandbox ID, ENVIRONMENT to its T3 UUID, THREAD to the approved thread ID, CONSUMER to the destination sandbox ID and TARGET to the destination T3 UUID. Each line is NAME=value. Store no credentials in this file.

```sh
systemctl daemon-reload
systemctl start devbox-archive-relay.service
journalctl -u devbox-archive-relay.service -n 5
systemctl enable --now devbox-archive-relay.timer
systemctl list-timers devbox-archive-relay.timer
```

Each successful run reports a dedicated text scope, sequence, message count and chunk count. Read that scope with archive show/page and the original thread ID. An unavailable sandbox, incomplete turn, wrong identity or missing acknowledgment fails the service. The timer retries five minutes after completion. Check the journal for export or import failure. Disable with `systemctl disable --now devbox-archive-relay.timer`. A running checkpoint may still finish.
