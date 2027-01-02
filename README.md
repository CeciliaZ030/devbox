# Devbox on Daytona

Devbox creates disposable cloud workspaces from a published image and a pushed Git branch. A trusted cloud runner manages the sandbox. The workspace runs T3 and project tools. Users connect through a browser or cloud T3 client. No laptop daemon, shell setup or local tunnel is required.

**Pilot status.** The CLI checks platform state and the in-box T3 listener. The pilot gateway had Linked environments enabled in Labs. The cloud SSH tunnel and registration script were tested independently, and T3 reported `status=reachable`. Real subscription authentication and an end-to-end remote agent task still need verification. Check browser access separately. A successful `new` does not certify these steps.

## Run on the cloud runner

Install the Daytona v2 CLI, SSH client and `devbox`. Provide a scoped project key as `DAYTONA_API_KEY` through the runner's secret manager. Set `DEVBOX_DAYTONA_IMAGE` to the approved workspace image. Keep the project key out of sandboxes, images, browser code and logs.

Creating and running a sandbox incurs charges. Use an approved project and budget. With `DEVBOX_ENROLL_PROGRAM` unset the following example creates one workspace without enrollment or private checkout.

```sh
devbox list
devbox new demo --request-id demo-001
```

- `list` shows sandboxes labeled `managed_by=devbox`. Check the immutable ID before acting on a reused name. Labels help select resources. Project access controls enforce permissions.
- Reuse the same request ID and inputs to retry an uncertain create. Use a fresh ID after deletion. If setup fails, inspect the existing sandbox before retrying. It can still incur charges.
- Set `DEVBOX_ENROLL_PROGRAM` to an absolute executable path on the trusted runner to enable enrollment on `new`. The external helper receives only the immutable sandbox ID as its argument and inherits the runner environment. It must verify the target, privately stage approved inputs, run `devbox auth --install` inside the sandbox and exit zero only on success. Its stdin, stdout and stderr are disabled. Keep it outside workspace control. It must never forward the runner environment or project key.
- With enrollment configured, the entrypoint waits for the runner to write `~/.config/devbox/enrollment/complete` after the helper succeeds. The platform may show running before T3 starts. For a private checkout add `--repo aomi --ref main` or `--repo product-mono --ref main` to clone after success. Use the actual pushed branch. A retry skips completed enrollment. If enrollment fails or is interrupted, verify the credentials on that box before repairing the incomplete `~/.config/devbox/enrollment` claim. Never clear a live claim. The claim protects against accidental retries only. The helper must independently reject duplicate credential issuance for an already provisioned ID.
- `devbox stop <name-or-id>` checks active work and drains a started application stack. Persistent storage remains billable.
- `devbox resume <name-or-id>` resumes paused processes or starts a stopped box. Enrolled boxes sync skills on transition. A retry also resumes pending sync and stack work. A cold start also restores a previously started stack.
- `devbox done <name-or-id> --yes` and `devbox down <name-or-id> --yes` **can commit and push changes and permanently delete the sandbox**. Use only for an authorized target. Run `devbox handoff --dry-run` inside the workspace first to inspect pending work. Retirement requires a running box and checks for active work before and after handoff. Confirm removal and clean up its external route separately.

The default lifetime is 3,600 seconds. Override with `DEVBOX_DAYTONA_TIMEOUT_SECONDS` within the approved limit. The configured timeout action is stop, even during active work. Automatic idle expiry and wake on request are disabled. Automatic timeouts bypass the CLI's drain checks. Plan for long tasks before starting them.

## Inside a workspace

1. An approved cloud enrollment job must stage the required inputs privately in `~/.devbox-new`. Run `devbox auth --install` as the workspace user. It consumes available inputs and removes staged files, including on installation failure. Delivery is a separate integration. Never copy a sibling's bootstrap or OAuth cache. Restart T3 when idle to load new credentials.
2. Use the unnumbered **Z - Devbox** service account and `devbox op` on an enrolled box. Resolve `op://Routine/<item>/<field>` references for the trusted consumer with `devbox op run -- <command>`. Never print resolved values or enable shell tracing.
3. Run `/usr/local/bin/checkout aomi main` or `/usr/local/bin/checkout product-mono main`. This clones the requested branch, runs skills sync and reports HEAD. A retry preserves the current checkout. Verify the SHA against the expected remote revision. Use `devbox sync --status` and `devbox sync --check` for subsequent checks. The installer tracks published main.
4. Run `devbox doctor` to check the listener and configured integrations. Verify provider access on the target, then launch a small task on the selected project. The minimal probe image does not contain the workspace CLI or provider tools.
5. Where the product toolchain, shared database, credentials and browser are available, run `devbox stack` from the workspace. It uses product-mono, `aomi-dev`, `devbox prime` and `devbox warm`. The Portal defaults to port 8078. Validate its private route and login callback separately.

Enrolled workspaces automatically [archive thread history](archive/README.md). A failed checkpoint fails new/resume and blocks stop/deletion. Run `archive-agent status` inside the workspace to check the scheduler and last acknowledged sequence.

## Connect T3

The image starts T3 in the foreground on port 3773. Keep this port private. Inside the box, `/usr/local/bin/ready` prints the environment ID only after checking the anonymous session policy.

On the authorized cloud gateway, supervise `scripts/daytona/tunnel <sandbox-id> <local-port>` with a distinct unprivileged port per active box. It binds to gateway loopback. Keep the gateway's host-key store persistent and investigate unexpected changes. Restrict access to the runner identity. Stop the tunnel when retiring its target.

Check that Linked environments is enabled under Settings → Labs on the gateway. Run `scripts/daytona/register <sandbox-id> <local-port>` after the tunnel opens. This grants full access to the gateway. The script compares the target ID through the control plane and the forwarded port before piping a one-time code to T3. It skips an existing valid link and refuses a conflicting or expired record. After registration, run `scripts/daytona/check-link <environment-id> http://127.0.0.1:<local-port>` on the gateway. This checks inventory and expiry only. Verify live project listing and a real task on the expected SHA. Never put pairing codes in links, logs or chat. Test browser sign-in and WebSocket reconnection independently, using an approved private entry point.

## Build and test

Use Bun 1.3.14 and Python 3. From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bash tests/daytona.sh
bun run build
```

The tests use local Git fixtures and simulated platform responses. Image contract tests do not build containers. To stage a credential-free workspace image after building the CLI:

```sh
context=$(mktemp -d)
cp scripts/daytona/Dockerfile.workspace "$context/Dockerfile"
cp scripts/daytona/{entrypoint,ready,checkout,archive-agent} dist/devbox "$context/"
docker build -t devbox-workspace:pilot "$context"
```

Use a fresh staging directory, never the whole checkout. The smaller [probe image](scripts/daytona/Dockerfile) contains just the T3 startup tools. The separate `scripts/daytona/smoke --test-project <project-id>` is **billable** and creates and deletes disposable test boxes. It tests platform lifecycle only. Run it solely in an approved test project and verify cleanup if interrupted.
