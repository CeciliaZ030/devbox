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
4. On an opted-in workspace, run `mkdir -p ~/.config/devbox && touch ~/.config/devbox/archive-enabled`. Schedule `/usr/local/bin/entrypoint archive` separately as the workspace user while the sandbox is running. It invokes `devbox archive sync --if-enabled`. Removing the marker disables sync before any Routine lookup. Verify a canary upload before enabling more workspaces. Run `devbox sync` to install `/continue-devbox-thread`.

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
