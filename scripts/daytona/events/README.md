# Daytona Gateway native milestones

Gateway-only source overlay for [T3 v0.1.18](https://github.com/pingdotgg/t3code/tree/v0.1.18). No changes to the Desktop, public Worker, OAuth flow, worker images or Dottie callback. The released Gateway executable cannot load this as a script. Build an isolated replacement before scheduling a service cutover.

## Integration

Use a fresh unpack of v0.1.18 on a Linux x64 build host with the upstream Node and pnpm versions. Keep the upstream lockfile and patched Effect dependency. The stock npm version of Effect lacks this events protocol.

```sh
overlay=$PWD/scripts/daytona/events
python3 "$overlay/apply.py" "$T3_SOURCE"
cd "$T3_SOURCE"
pnpm install --frozen-lockfile
cp "$overlay/"*.test.* apps/server/src/milestones/
node --test apps/server/src/milestones/{integration.test.mjs,normalize.test.ts,peerStream.test.mjs}
python3 "$overlay/signed-test.py"
```

The installer validates the three upstream source hashes before editing. Follow the upstream Linux CLI build in .github/workflows/release-desktop.yml including release version stamping, frontend, runtime dependencies and resource monitor. Keep the complete existing release for rollback. Do not copy production state to the build host or run two processes against the same live database.

Enable only on the dedicated Gateway process with T3_DAYTONA_MILESTONES=1. The supervisor reads local link membership every ten seconds. It never polls threads or events. For each eligible full-access loopback link it calls PeerLinks.resolve and opens three authenticated SEP-3415 streams. The existing peer fence and descriptor checks are retained. The source UUID comes from the resolved link. Only root-manager input, resolution and settlement events are admitted. A second peer hop is rejected. External full-access clients with linked environments enabled receive remote events through the existing native hub. No per-client Dottie allowlist is implied. Other clients see local events only.

## Acceptance and rollback

1. Confirm with the receiver that Dottie can re-subscribe after a Gateway process change. Active webhook subscriptions live in memory. Confirm effective full-access client mode and subscriptions for thread.needs_input, thread.input_resolved and thread.run_settled without a Gateway-only project filter.
2. Stage the new binary separately. During a coordinated idle window switch just the Gateway T3 process, retaining its base directory, environment identity, links and supervised ports. Verify original MCP admission, unauthorized denial, Desktop discovery and all expected peers. Do not restart the worker fleet.
3. Refresh Dottie's subscriptions and check active status, expiration and delivery errors. Use a fresh manager canary on an idle worker. Ask one harmless question and complete it. Record the received environmentId, threadId, requestId, resolution, runId and terminal outcome. Open the source through that exact environment and thread. Require Dottie receipt without a fetch loop and no duplicate on reconnect. An old completed canary is not replayed on first connect.
4. If the canary fails, restore the pinned original binary, unset the flag and re-establish receiver subscriptions. No database migration or secret rotation is involved.

Cursors live in memory per link generation and type. Retries reuse their own last consumed cursor. A worker restart or expired buffer may cause a gap. The Gateway logs gaps without event content. On Gateway restart the streams start at the present. The source may deliver resolution and settlement in different orders across streams. This is not a durable queue. Actual webhook receipt must be verified separately from hub and protocol tests.
