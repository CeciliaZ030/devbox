# One browser bookmark for all devboxes

Bookmark **https://gateway.localhost:19443/** after enrollment. Chrome reaches the Mac loopback directly. One LaunchAgent uses Clash HTTP CONNECT for Boat API calls and Clash SOCKS5 for SSH to the persistent Boat gateway. TLS terminates inside the gateway. Only the gateway needs Tailscale. No public DNS, inbound firewall rule, paid edge, or per-box Mac configuration is required.

Refresh the picker after a fleet change. The controller publishes running, linked peers. Each `vm-<hash>.gateway.localhost` origin binds to the box, node and T3 environment IDs. Pair each new environment through T3's form using the private channel. Never put codes in URLs, commands or logs. Voice is unsupported because `/ws/voice` requires a URL ticket. Close idle workspaces to avoid extending billable uptime. The five-minute idle check counts established T3 connections on 3773. The picker alone opens none.

## Gateway after explicit approval

Run from this directory on the reviewed release. Confirm the controller update has installed `devbox browser-routes`, Boat ID `bx_vxv78h65` still names `t3-gateway`, and 19443 is free at both ends. Build unprivileged with Go 1.23+ using `go build -trimpath -o browser .`. Back up prior units and binary before upgrading. As administrator:

```sh
getent passwd devbox-browser >/dev/null || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin devbox-browser
install -d -m 0700 /etc/devbox-browser
install -D -m 0755 browser /opt/devbox-browser/browser
install -m 0644 devbox-browser.service devbox-browser-routes.service devbox-browser-routes.timer /etc/systemd/system/
printf '%s\n' BROWSER_DOMAIN=gateway.localhost:19443 BROWSER_LISTEN=127.0.0.1:19443 >/etc/devbox-browser/listener
systemctl daemon-reload && systemd-analyze verify devbox-browser.service devbox-browser-routes.timer devbox-browser-routes.service
```

Provision root-owned mode 0600 files under `/etc/devbox-browser` via the approved secret manager. Keep both CA signing keys offline.

- `server.pem` and `server.key` are the server chain and key. Use a dedicated private server issuer with critical name constraints permitting only the DNS subtree `gateway.localhost` and excluding all IPv4 and IPv6 SANs. Issue a serverAuth leaf with exactly `gateway.localhost` and `*.gateway.localhost` DNS SANs.
- `client-ca.pem` is the public certificate of a separate owner-only issuer named `Devbox Browser Client CA`. Each enrolled Mac gets a distinct clientAuth key and certificate with subject CN `Devbox Browser Owner`.

Start `systemctl start devbox-browser-routes.service`. Require exit 0 within 50 seconds, group read access for devbox-browser, and only expected feature names in `jq -r '.[].name' /run/devbox-browser-routes/routes`. Failed inventory reads preserve the previous snapshot for up to 90 seconds. Then run `systemctl start devbox-browser-routes.timer devbox-browser.service` and confirm only 127.0.0.1:19443 is listening for this service.

## One-time Mac enrollment after approval

1. Use the existing managed identity channel to enroll the client key in the user's login keychain. Prefer a non-exportable key generated on device. Do **not** trust a CA globally or import a CA signing key.
2. In the approved profile manager render [mac/chrome-policy.plist.in](mac/chrome-policy.plist.in) as managed preferences for `com.google.Chrome` on this device. Replace `SERVER_CA_DER_BASE64` only with the verified **public** server CA certificate (base64 DER, no PEM delimiters). Preserve unrelated policies. [Chrome 132+ constrained trust](https://chromeenterprise.google/policies/ca-certificates-with-constraints/) limits DNS and IP separately. [Client auto-selection](https://chromeenterprise.google/policies/auto-select-certificate-for-urls/) matches only HTTPS on port 19443 under gateway.localhost with both CN filters. Require both policies active in `chrome://policy`. If unavailable, stop. Never fall back to unrestricted trust or certificate bypass flags.
3. Confirm the signed-in owner CLI at `$HOME/.ascii/bin/boat`, the Clash mixed listener (HTTP CONNECT and SOCKS5) at 127.0.0.1:7897 and the existing [SSH wrapper](mac/ssh). Its verified options are `-F /dev/null`, SOCKS5 via `/usr/bin/nc -X 5 -x 127.0.0.1:7897 %h %p`, batch mode, 15-second connect timeout and three missed 30-second keepalives. Retain Boat's identity and host-key checks. Run the following in a user shell from this directory. Stop on any error or wrapper mismatch. Leave existing per-box forwards in place during acceptance.

```sh
(
  set -eu
  wrapper="$HOME/.local/libexec/boat-clash"
  agent="$HOME/Library/LaunchAgents/dev.cecilia.devbox-browser.plist"
  mkdir -p "$wrapper" "$HOME/Library/LaunchAgents"
  if [ ! -e "$wrapper/ssh" ]; then install -m 700 mac/ssh "$wrapper/ssh"; fi
  test -x "$HOME/.ascii/bin/boat"
  test -x "$wrapper/ssh"
  test "$(mac/ssh -G -T user@192.0.2.1)" = "$("$wrapper/ssh" -G -T user@192.0.2.1)"
  test ! -e "$agent"
  plutil -lint mac/dev.cecilia.devbox-browser.plist
  install -m 600 mac/dev.cecilia.devbox-browser.plist "$agent"
  launchctl bootstrap "gui/$(id -u)" "$agent"
)
```

[The LaunchAgent](mac/dev.cecilia.devbox-browser.plist) requires the wrapper and puts it first on PATH. It runs `boat --no-update forward bx_vxv78h65 --bind 127.0.0.1 --local 19443 --remote 19443` at login and restarts on exit with a 30-second throttle. Each fresh Boat invocation resolves SSH by ID. An existing socket cannot migrate. Do not pin an endpoint or use the per-box helper targeting 3773. A replacement **gateway** with a new Boat ID needs a reviewed agent update.

Boat 1.0.180 does not reliably use the macOS system proxy. The agent pins both cases of HTTP_PROXY and HTTPS_PROXY to the local HTTP proxy and clears inherited bypass and fallback variables for this job only. In Console, filter for `dev.cecilia.devbox-browser` to see the last stage and exit status. Raw Boat and SSH output is discarded. Check the wrapper if startup stops at `wrapper`. For `forward`, check the mixed listener, Boat sign-in and local port availability.

## Acceptance and rollback

- Offline checks: `go test -race ./... && go vet ./...`. On Linux with user namespaces, iproute2, OpenSSL, Chrome, T3, Node 24 and playwright-core, run `NODE_PATH=/path/to/node_modules bash test/browser.sh`. This uses a simulated WhoIs server and CONNECT proxy. It checks wrong node with correct T3 ID, wrong T3 ID with correct node, withdrawal and clean replacement.
- Live checks after approval: on the Mac with Tailscale off, confirm loopback-only binding, SSH through Clash and no direct fallback. Check that Chrome bypasses its proxy for localhost, rejects an unrelated issuer/name and cannot access the picker without a client certificate. Verify automatic selection, separate T3 pairing, a real text reply, WebSocket reconnect and cached assets. Use an isolated canary to test add/remove/replacement, old socket closure and fresh pairing. Check Mac login, sleep/wake, Clash restart and re-resolution after a controlled endpoint change. Never restart the live gateway just to test this. Enable persistence with `systemctl enable devbox-browser.service devbox-browser-routes.timer` after acceptance.
- For a 502, inspect `journalctl -u devbox-browser.service` for the box ID and reason. Check node identity, T3 discovery ID or pairing policy. Renew before expiration and restart the browser service after rotating files. On device loss, stop the service and replace client trust before restoring access.
- Roll back on the Mac with `launchctl bootout "gui/$(id -u)/dev.cecilia.devbox-browser"`, then remove only its installed plist, dedicated managed policy entries and client identity. Preserve the shared wrapper and prior forwards. On the gateway run `systemctl disable --now devbox-browser.service devbox-browser-routes.timer` and `systemctl stop devbox-browser-routes.service`. Restore prior files or remove only this install's units, binary, credentials and runtime snapshots. Run `systemctl daemon-reload` and verify MCP and controller health.

Optional public ingress requires separate approval, a different domain and matching server certificate, scoped trust and client selection, and raw SNI pass-through to loopback. Leave it disabled for this setup.
