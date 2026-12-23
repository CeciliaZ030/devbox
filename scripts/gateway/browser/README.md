# A permanent browser entry for T3

Bookmark the root of the configured browser domain. Refresh it and select a workspace. The Mac needs HTTPS through Clash and an enrolled browser client certificate. Only the gateway needs Tailscale. Each new VM still requires an independent T3 pairing. Enter the short-lived code in T3's form using the established private pairing channel. Never paste it into chat, a URL or a terminal command. The picker neither mints codes nor uses the controller's full-access grants.

## What changes

The existing gateway MCP connector routes agent operations. Its linked thread reader does not provide an interactive IDE. These optional units run alongside it without changing its service, OAuth configuration, SSH gate or reconciliation job.

* The controller runs `devbox browser-routes` 20 seconds after each previous run finishes. It joins Boat's live feature inventory with the controller's unexpired T3 links and online tagged Tailscale peers. Creation and deletion already maintain these links. Revoked or stopped targets disappear on refresh. Failed publication expires after 90 seconds. A missing link may need the five-minute reconcile cycle.
* The dedicated HTTPS process reads only the resulting inventory and TLS credentials. It accepts a loopback listener behind a TCP pass-through edge. It requires a verified client certificate on every origin, including WebSocket upgrades. Only certificates issued by the dedicated owner CA should be trusted. Anyone enrolled gets the picker and can reach T3's login page on every registered box.
* The browser origin depends on Boat ID, Tailscale stable node ID and T3 environment ID. It survives an IP change with the same identity. Each new TCP connection checks Tailscale WhoIs and the upstream's unauthenticated remote pairing policy before sending browser traffic. The only upstream is the recorded tailnet IPv4 address on port 3773. A deleted route cancels open streams.
* T3 Code 0.1.14 uses a browser-session POST and a cookie-authenticated /ws socket. The proxy maps session cookies to Secure, HttpOnly, SameSite=Strict, host-only cookies. It validates browser origins before rewriting them for T3. Bearer headers and ticket-based WebSocket clients are unsupported. The gateway writes no access logs. Keep request capture and TLS interception disabled at the edge.

## Preflight and isolated verification

From this directory use a supported, patched Go toolchain (module language level 1.23). Run `go test -race ./...` and `go vet ./...`. From the repository root run `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test` and `bun run build`.

Run `bash test/browser.sh` as an ordinary Linux user with unprivileged user namespaces, iproute2, OpenSSL, Google Chrome, T3, Node 24 and playwright-core 1.61.1 available to Node. Set NODE_PATH to a disposable installation if needed. The test creates a private network, PID and mount namespace, a temporary CA, a simulated Tailscale socket, a CONNECT proxy and two real T3 instances, one at a time. Chrome runs without its own sandbox inside this isolated test. The test checks TLS refusal, pairing, bidirectional WebSocket frames, withdrawal, address reuse and replacement. No real Boat, DNS, Clash or gateway service is involved.

## Deployment after approval

No public hostname, wildcard certificate, client CA or spare ingress has been assumed. Do not select an arbitrary domain, use a general corporate CA for client authentication, register a new service or repurpose the MCP endpoint. If the existing edge cannot pass raw TLS for both names, keep this disabled.

1. Confirm a dedicated hostname and its one-label wildcard under an existing managed domain, a matching server chain and key, and a dedicated client CA restricted to Cecilia's approved device. Require the existing approved GitHub environment or Routine references for those materials. Install the client identity in the Mac keychain via its managed channel. Never copy a CA signing key to the gateway. Confirm the edge can pass both SNI patterns to a loopback TCP port without terminating TLS, injecting PROXY headers or logging requests. Reserve a free port, shown as 19443 below. Record the current edge config, DNS records and binary versions for rollback.
2. After repository approval, let the existing controller updater install the reviewed devbox release. Confirm the controller's service account can run the new exporter and the existing T3 wrapper. Check the names and count privately against the current fleet. Verify that no appliance appears. Do not use the forced SSH gate to export routes. Build the browser binary as an unprivileged user from the same reviewed revision with `go build -trimpath -o browser .` in this directory.
3. On the gateway, install only the new files. Run these commands as the gateway administrator from the reviewed build directory. Refuse collisions with unrelated accounts or files. For an upgrade, save the previous binary and units first.

```sh
getent passwd devbox-browser >/dev/null || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin devbox-browser
install -d -m 0700 /etc/devbox-browser
install -D -m 0755 browser /opt/devbox-browser/browser
install -m 0644 devbox-browser.service devbox-browser-routes.service devbox-browser-routes.timer /etc/systemd/system/
systemctl daemon-reload
systemd-analyze verify devbox-browser.service devbox-browser-routes.service devbox-browser-routes.timer
```

4. Have the authorized secret manager render root-owned mode 0600 files `server.pem` (full chain), `server.key` and `client-ca.pem` in `/etc/devbox-browser`. Set `listener` in that directory to the following two lines, substituting the verified external hostname. The .invalid name is deliberately unusable.

```ini
BROWSER_DOMAIN=browser.example.invalid
BROWSER_LISTEN=127.0.0.1:19443
```

5. Keep edge routing off. Run `systemctl start devbox-browser-routes.service`, check its exit status and compare only names via `jq -r '.[].name' /run/devbox-browser-routes/routes`. Confirm no credentials appear, the file is group-readable by devbox-browser, and the publisher completes within 50 seconds. Use `systemctl start devbox-browser-routes.timer devbox-browser.service`. Verify loopback-only binding and rejection without a client certificate. For a private canary, use an approved test identity and isolated test box with a separate test registry before routing live traffic. Verify WhoIs access as the service user, anonymous TLS denial, fresh pairing, WebSocket frames and removal. Do not weaken the policy check for a differing T3 version.
6. Only after the canary and explicit production approval, enable the two SNI pass-through matches and matching DNS records on the existing edge. Route both the root and wildcard through Clash using CONNECT with TLS interception off. Validate from the Mac with Tailscale disabled and an enrolled browser, then repeat without a client certificate. Verify an unauthenticated T3 session before pairing, an interactive thread after pairing and a new session after replacement. Run `systemctl enable devbox-browser.service devbox-browser-routes.timer`. Restart the HTTPS service on server certificate or client CA rotation. For lost-device revocation, disable the edge immediately and replace the dedicated trust bundle before restoring access.

## Rollback

Remove only the new edge matches and restore their previous DNS records. Run the following on the gateway. Stopping the browser service disconnects upgraded sockets immediately.

```sh
systemctl disable --now devbox-browser.service devbox-browser-routes.timer
systemctl stop devbox-browser-routes.service
rm -f /run/devbox-browser-routes/routes /run/devbox-browser-routes/next
```

Restore the prior browser binary, credentials and units if upgrading. On a first install, remove the three installed unit files and the browser binary and revoke the dedicated client identity through its manager. Remove the newly provisioned credential files per the manager's procedure. Run `systemctl daemon-reload`. Verify the listener is gone and the original MCP and controller services are healthy. The unused export command is inert. No feature VM, T3 grant, controller branch or MCP configuration needs to change.
