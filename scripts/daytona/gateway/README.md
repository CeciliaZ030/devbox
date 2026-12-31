# Daytona Gateway candidate

Dedicated, routing-only T3 server. Do not start a development agent or run untrusted project code on this host. The server and runner share a Unix account, so removing credentials from the server environment does not isolate them from same-user code.

## Parallel deployment

Use a private build context containing only the listed files. From scripts/daytona:

```bash
(cd ../.. && bun run build)
stage=$(mktemp -d)
cp ../../dist/devbox "$stage/"
cp tunnel register register-manager check-link ready "$stage/"
mkdir "$stage/gateway" "$stage/edge"
cp gateway/serve gateway/daytona gateway/devbox "$stage/gateway/"
cp edge/Caddyfile "$stage/edge/"
mkdir "$stage/manager"
cp manager/provision manager/activity manager/enroll "$stage/manager/"
cp gateway/Dockerfile "$stage/Dockerfile"
daytona image build gateway-candidate-v1 --context "$stage"
```

Check the image is ready before creation. For an approved deployment in a dedicated project, create one persistent Linux sandbox with the image, pause on expiry, and enable authenticated wake.

```bash
daytona sandbox create --image gateway-candidate-v1 --name devbox-gateway \
  --env "EDGE_HOST=$verified_bare_hostname" --persistent --lifecycle-timeout 24h --on-lifecycle-timeout pause --wake-on-request
daytona sandbox port expose "$gateway_id" 18081
```

Use a verified bare DNS hostname without scheme or port. The Caddy proxy listens on private Preview port 18081 and fixes the upstream origin. T3 listens only on 127.0.0.1:13783. With no origin, the proxy stays disabled. On cold start /home/user/gateway-state/edge-host overrides EDGE_HOST. Write a new verified hostname there as the runner, mode 0600, then restart only the idle dedicated candidate. The same hostname is required by the external Worker. Keep the preview private. A private Preview request needs Daytona authorization in addition to native T3 authentication. For public access use an authenticated edge with a rotated preview credential or a verified MCP-only ingress. Do not publish the entire T3 endpoint. The 24-hour project ceiling still applies. Resume may require client retries. Neither a local timer nor an outgoing tunnel can wake a paused host.

The image starts /opt/daytona-gateway/gateway/serve in the foreground. Preserve /home/user/gateway-state across starts. A first boot generates a distinct T3 identity, requiring independent client authorization. Do not clone an authenticated image. Replacing the disk loses that identity.

## Admission

T3 Link provisions the worker project's scoped API key directly in /home/user/gateway-state/runner.key (user-owned, mode 0600), and pins the verified regional SSH gateway in /home/user/.daytona-known-hosts before admission. Do not copy a personal login. The project key needs read:sandboxes and write:sandboxes for SSH and exec and can affect all workers in that project. Keep the control plane in a separate project. Renew before expiration. No key is included in the image.

Run inside the gateway with the actual worker ID and a never-reused manager ID and loopback port:

```bash
/opt/daytona-gateway/gateway/serve add "$manager" "$worker_id" "$local_port"
T3CODE_HOME=/home/user/gateway-state/t3 t3 environment list --json
```

If the manager provisioner owns reservations, use /opt/daytona-gateway/manager/provision first. Admission requires an exact ready reservation once the table exists. Use the [manager enrollment flow](../manager/README.md) to authenticate a fresh workspace independently.
The unique assignment persists and retries without allocating more resources. Registration compares the sandbox identity and the tunneled origin, then pipes one-time pairing data into the T3 CLI. Conflicts and expired links require operator review. Check the linked identity through the authorized MCP client, including project enumeration, a two-turn dispatch and history read. CLI inventory alone does not prove a client has that grant.

For a planned worker pause, call /opt/daytona-gateway/gateway/serve suspend MANAGER_ID and wait for its listener to close before pausing the worker. Use resume MANAGER_ID to restore its route. Neither operation deletes the assignment or T3 grant. A broken SSH connection otherwise triggers automatic reconnect and may wake a paused sandbox. Successful registrations are not periodically repeated. On server restart or tunnel recovery registration runs again.

The bundled Gateway devbox wrapper exposes management commands only. Run `devbox new MANAGER REPO BRANCH` with DEVBOX_DAYTONA_IMAGE set, then `devbox new --resume MANAGER` after login. Use `devbox list`, `devbox status ID`, `devbox sync --all --check`, `devbox portal ID`, `devbox stop ID`, and `devbox resume ID`. The ID is the sandbox ID. A failed deletion needs operator review. Never increase a production key's permissions just to unblock it.

For newly provisioned managers the supervisor samples T3 state every five minutes after the idle window or near the lifetime deadline. Active runs, a running stack and ~/.config/devbox/keep-awake defer pause. For long shell jobs outside T3 set that marker manually and remove it when finished. Idle work is paused, never deleted. The supervisor leaves paused managers alone until explicit resume, then detects them within about 30 seconds. A paused or unavailable Gateway cannot renew other machines. Native pause saves processes but interrupts network connections. Manually admitted legacy routes keep their previous behavior.

## Pilot validation

The staged pilot uses 127.0.0.1:13783 and a separate ~/gateway-candidate/state/t3 directory. Its manual, short-lived, SSH-only authorization exercises the direct link and does not provide production reconnection. It has no installed boot hook. Do not add a production assignment there. The image's actual cold start and credential renewal still require verification.

Run gateway/smoke in an isolated candidate shell to exercise assignment uniqueness, T3 restart and tunnel recovery with local fixtures on 16381, 16382 and 16383. It touches no real assignments or cloud credentials.
