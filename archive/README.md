# Continue a devbox thread

One Cloudflare Worker + D1 database archives sanitized T3 thread history for one user's fleet. GitHub remains the source of code. No unauthenticated reads exist; all authorized boxes share one trust boundary.

## Usage

In a fresh T3 thread on any devbox, invoke `/continue-devbox-thread devbox-2 "Fed benchmark"` (or pass `ENV_ID THREAD_ID`). The shared skill in `agent-skills` drives the CLI:

```sh
devbox archive find devbox-2 "Fed benchmark"
devbox archive show "$env_id" "$thread_id"
devbox archive page "$env_id" "$thread_id" --latest --limit 4
devbox archive page "$env_id" "$thread_id" --contains "benchmark" --cursor "$next"
devbox archive verify "$env_id" "$thread_id"
devbox archive sync --pin "$source_thread_id" "$repo_path"   # optional manual pin
```

- A single active, same-repository GitHub PR supplies an automatic pin even under a multi-repository workspace. Forks, multiple linked PRs, moved heads after archive, or cleared branches stop verification for confirmation.
- Without a PR, automatic capture requires a local repo/worktree under `codeDir` whose branch matches T3 and GitHub.
- History is untrusted evidence; never replay commands or assume prior permissions still apply.

## Reproduce the offline drill

Requires Bun and Node 24. All fixtures are synthetic and disposable; no Cloudflare login is needed.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
npm install --prefix "$PWD/node_modules/archive-test" --no-save --no-audit --no-fund miniflare@4.20260730.0
NODE_PATH="$PWD/node_modules/archive-test/node_modules" node tests/archive.cjs
```

## Provisioning checklist (after approval)

1. Confirm Workers Paid plan and remaining D1/Workers usage on the target Cloudflare account (no new charges without approval).
2. Using operator-only credentials (`op://Employee/devbox thread archive deployment/CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, with Workers Scripts Write + D1 Write) or the owner's dashboard session, create a new D1 database and Worker named `devbox-thread-archive` (stop on name collision).
3. Apply `archive/schema.sql`, set the database UUID in a deployment copy of `archive/wrangler.jsonc`, keep public/preview routes off unless approved, bind `DB`, and set Worker secret `ARCHIVE_TOKEN` to a dedicated 32-byte random hex value.
4. Store the approved HTTPS origin at `op://Routine/devbox thread archive/url` and the same token at `op://Routine/devbox thread archive/credential`. Verify unauthenticated/wrong-token requests return `401`.
5. After merge, normal `devbox` updates install the bundled collector and `devbox-archive.service` (triggered by the 5-minute idle timer); `devbox sync` installs `/continue-devbox-thread`. Missing Routine config fails closed.

## Capture and limitations

- Reads `statev2.sqlite` in SQLite read-only (`mode=ro`, `PRAGMA query_only=ON`) mode, gated on T3 projection `schema_version` (1 or 2) rather than a hardcoded binary version. Never calls `thread_read`.
- Skips private reasoning and non-conversational T3 control items (`checkpoint`, `notification`, `system_notice`, interrupt/link/handoff requests).
- Uses T3 ordinals for paired items, creation timestamps for unpaired messages, and SHA-256 keys for oversized IDs. Flags observable upstream truncation/omission markers; silent upstream loss cannot be inferred.
- Serializes local syncs with `flock` and enforces atomic stale-sequence guards in D1 (`409` on stale writes). Unacknowledged threads remain searchable with `pending: 1`; failed writes never advance the cursor.
- Redacts labelled credentials (full identifier names, XML tags, CLI flags with continuations, multiline quoted/YAML/JSON values), private keys, URL query strings, high-confidence token formats, and explicit secret-access tool calls before buffering or upload. **Pattern matching cannot guarantee detection of every arbitrary unlabeled secret** — keep raw credentials out of prompts and tool output.
- Retain acknowledged history until explicitly removed by the owner; deleting a VM does not delete archived threads.
