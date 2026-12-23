# Persistent browser gateway for T3

Opt-in mTLS HTTPS entry for interactive T3 workspaces (`browser.<domain>` picker and per-box `vm-<hash>.browser.<domain>` origins) alongside the controller and MCP connector. Each new VM still requires independent T3 pairing over the private channel; never paste pairing codes into chat, URLs or commands.

Voice is unsupported because /ws/voice requires a wsTicket in the URL. Text sessions use cookies. Close idle workspace tabs to avoid extending billable uptime. By default, the five-minute idle check counts any established T3 connection on port 3773 as activity. The picker alone opens no upstream connection.

For a 502, check `journalctl -u devbox-browser.service` for the box ID and reason. Check the Tailscale node, the registered ID against `/.well-known/t3/environment`, or T3 pairing policy as indicated. Never log request URLs or cookies.

## Preflight

Go 1.23+: `go test -race ./... && go vet ./...`. Repo root: `bun run typecheck && bun test tests/unit`. Isolated real-Chromium E2E (Linux namespaces, `iproute2`, OpenSSL, Chrome, T3, Node 24, `playwright-core`): `NODE_PATH=/path/to/node_modules bash test/browser.sh`.

## Install and credentials

Requires a dedicated hostname and one-label wildcard under an existing managed domain, matching server full-chain/key, and a dedicated owner client CA (no general corporate CA; never copy the CA signing key to the gateway). Edge must pass raw TLS SNI to loopback without TLS termination, `PROXY` headers or request logging. Build unprivileged (`go build -trimpath -o browser .`), save prior binary/units on upgrade, and install as root:

```sh
getent passwd devbox-browser >/dev/null || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin devbox-browser
install -d -m 0700 /etc/devbox-browser
install -D -m 0755 browser /opt/devbox-browser/browser
install -m 0644 devbox-browser.service devbox-browser-routes.service devbox-browser-routes.timer /etc/systemd/system/
systemctl daemon-reload && systemd-analyze verify devbox-browser.service devbox-browser-routes.service devbox-browser-routes.timer
```

Provision root-owned `0600` `server.pem` (full chain), `server.key`, `client-ca.pem` in `/etc/devbox-browser` via the secret manager, plus `/etc/devbox-browser/listener` (`BROWSER_DOMAIN=browser.example.invalid`, `BROWSER_LISTEN=127.0.0.1:19443`; replace `.invalid`).

## Canary and rollback

1. Keep edge off. Start `devbox-browser-routes.service`; verify exit 0 (<50s), `devbox-browser` group read, and `jq -r '.[].name' /run/devbox-browser-routes/routes` (no credentials/appliances; exporter failure holds prior routes up to 90s). Start `devbox-browser-routes.timer` and `devbox-browser.service`; verify loopback-only bind, WhoIs as `devbox-browser`, mTLS denial without client cert, and an isolated test-box canary (pairing, WebSocket frames, withdrawal, replacement).
2. After approval, enable edge SNI pass-through and DNS (Clash CONNECT, TLS interception off), verify from Mac with/without client cert, then `systemctl enable devbox-browser.service devbox-browser-routes.timer`. Restart on cert/CA rotation; on lost device, disable edge immediately and replace `client-ca.pem` before restoring access.
3. Rollback: remove edge SNI matches, restore DNS, run the commands below, then restore prior binary/units/credentials (upgrade) or remove installed files/credentials, revoke client cert, `systemctl daemon-reload`, and verify MCP/controller health:

```sh
systemctl disable --now devbox-browser.service devbox-browser-routes.timer && systemctl stop devbox-browser-routes.service
rm -f /run/devbox-browser-routes/routes /run/devbox-browser-routes/next
```
