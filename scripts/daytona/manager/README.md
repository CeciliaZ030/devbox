# Dedicated Gateway provisioning

Only an operator on the dedicated Gateway runs this command. No external API or generic shell access is exposed. Verify credits and quota first. One invocation can buy one persistent Linux sandbox with 4 guaranteed cores, 16384 MiB guaranteed memory, 16 cores and 32768 MiB ceilings. It requests pause after 2 h idle or 24 h lifetime, plus authenticated request wake. Validate the real deployment policy before dispatch. Continuous tunnels can prevent idle pause.

Use an approved workspace image that honors `DEVBOX_WAIT_ENROLLMENT` and includes the versioned checkout helper. The runner needs its own project-scoped `runner.key`, private state directory and verified regional SSH host keys. The enrollment adapter runs on the Gateway, invokes native checks inside the worker, and never reads login files or forwards its project credential to the worker. The workspace image must include /usr/local/bin/activate-routine if Routine is staged or installed. The Gateway image must include the root-owned `manager/enroll` executable.

## Create and enroll

Run on the dedicated Gateway as its runner. Choose a stable manager ID, an allowed repository (`aomi` or `product-mono`) and a pushed branch. The current V4 image is in the worker project in `us-east-ric-1`. Provision pins this region to match the verified SSH gateway host key. Confirm the image is still approved before creating a worker.

```bash
export DEVBOX_GATEWAY_STATE=/home/user/gateway-state
export DEVBOX_DAYTONA_IMAGE=img_5xmXS1vxzJNzKxfsr5avka
/opt/daytona-gateway/manager/provision stable-manager-id product-mono main
```

If enrollment is pending, the command exits nonzero and identifies the reserved worker. T3 intentionally waits for enrollment. Use that worker's authenticated Daytona terminal as `user`, independent of T3. Sign in directly only for accounts missing on that worker. Complete each approval privately in the corresponding service. Never post codes, copy login directories or put any token in a command.

```bash
devbox-login
```

For Claude subscription access, run this in the same private Bash terminal. Use a Claude Code setup-token from the approved subscription item or generate one with `claude setup-token`. Keep the token out of command history. Never copy a rotating OAuth cache.

```bash
set +x
read -rsp 'Claude setup-token: ' token && printf '%s' "$token" | devbox auth --claude-token -
unset token
```

The runner verifies the ChatGPT subscription cache and any configured Claude login before checkout. Full stack work additionally requires enrollment in Routine on this worker. Never copy an existing worker’s service account bootstrap.

Back on the Gateway with the same image setting, resume the reserved worker. This operation never calls create.

```bash
/opt/daytona-gateway/manager/provision --resume stable-manager-id
```

The runner checks ownership, policy and the stored enrollment plan before proceeding. Native GitHub and Codex status checks must pass. The checkout helper checks out the selected repository on the requested branch and its companion repository on main. Each checkout verifies origin and branch, runs canonical skills sync and checks for drift. A retry preserves existing product changes and fails on a branch mismatch. The runner releases T3, waits for readiness, then registers the requested checkout with `t3 project add`. The project is named `Daytona · MANAGER_ID` and tracks the companion product checkout and agent-skills alongside the selected root. The command prints the verified project ID alongside the manager, sandbox and port when requesting routing.

T3 0.1.18 has no project list command. Before admission, the runner opens the worker's local T3 project projection read-only to verify exactly one active project with the expected title, root and both tracked folders. A retry after successful registration reuses the same ID. Legacy single-repository projections, conflicting or archived records and incompatible schemas block admission. Enrollment also refuses older resource profiles. Existing projects and workers remain untouched. Inspect the worker and retry with `--resume` after repair. No project is renamed or removed automatically.

A successful Codex login status alone does not prove a model turn will work. Follow [direct dispatch acceptance](../verify-dispatch.md) with the new expected IDs and project before releasing work.

An ambiguous create stays blocked in `creating`. Reconcile inventory and the reservations table manually. A failed enrollment remains `enrolling` and can be resumed after fixing the reported worker. If its sandbox is paused, resume it before retrying. Do not retry under a second manager ID. If route admission failed after reaching `ready`, retry only the exact existing route via the Gateway supervisor.

Run `python3 -I fixture.py` from this directory for mocked reservation, native login, project failure and admission checks. The fixture never contacts Daytona, GitHub or Codex.

## Routine for full application work

GitHub and provider OAuth grant no access to 1Password. After checkout the manager automatically verifies or activates a locally provisioned account. Failed activation blocks routing. With no staged or installed file, the manager reports full stack pending and allows code work. A trusted enrollment operator with access to the unnumbered Z - Devbox identity must bind it to the verified worker through the approved provisioning system. Do not fetch a bootstrap from another machine, put it in a command, or send it to the Gateway or a chat client. If the provisioning system is unavailable, stop here.

After the approved local provisioner stages only the worker's Routine enrollment at `~/.devbox-new/op.env` (user-owned regular file mode 0600, directory 0700), resume pending enrollment. For an already admitted worker run `/usr/local/bin/activate-routine` on that worker as user. It takes no arguments or token input. It requires the adjacent image-pinned verifier, checks the unnumbered identity and sole vault, and publishes the local file without overwriting an existing enrollment. It does not install other provider credentials. Running it again checks the installed enrollment. It is not a service for delivering credentials.

On the worker, run `python3 -I /usr/local/bin/check-routine.py` and then use the candidate stack command to verify the application's nonempty references. A base doctor pass alone does not certify stack access.
