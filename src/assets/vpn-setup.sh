#!/bin/bash
# devbox vpn setup: runs on a fresh plain Boat box right after boat reports it
# ready. It turns the box into a Tailscale exit-node appliance: no repos, no T3,
# no idle timer. Idempotent, so rerunning it repairs a half-done box.
set -euo pipefail
if [ "$(id -u)" -eq 0 ]; then exec runuser -u user -- env HOME=/home/user bash "$0"; fi
cd "$HOME"
dir="$HOME/.devbox-vpn"
trap 'rm -f "$dir/ts-authkey"' EXIT
mkdir -p "$dir"
exec >>"$dir/setup.log" 2>&1
echo "=== vpn setup $(date -u +%FT%TZ)"
name=$(tr -d '[:space:]' < "$dir/name")

# The controller reaches the box over the tailnet with its own SSH key.
if [ -s "$dir/controller.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  key=$(head -n1 "$dir/controller.pub")
  grep -qxF "$key" "$HOME/.ssh/authorized_keys" 2>/dev/null || printf '%s\n' "$key" >> "$HOME/.ssh/authorized_keys"
  chmod 600 "$HOME/.ssh/authorized_keys"
fi

if ! command -v tailscale >/dev/null; then
  echo "installing tailscale"
  curl -fsSL https://tailscale.com/install.sh | sudo sh
fi
command -v jq >/dev/null || { sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq jq; }

conf=/etc/sysctl.d/99-tailscale-exit-node.conf
want=$'net.ipv4.ip_forward = 1\nnet.ipv6.conf.all.forwarding = 1'
[ "$(cat "$conf" 2>/dev/null)" = "$want" ] || printf '%s\n' "$want" | sudo tee "$conf" >/dev/null
sudo sysctl -q -p "$conf"
echo "forwarding: ipv4=$(sysctl -n net.ipv4.ip_forward) ipv6=$(sysctl -n net.ipv6.conf.all.forwarding)"

# Faster UDP forwarding for exit-node traffic (https://tailscale.com/s/ethtool-config-udp-gro), kept across reboots.
command -v ethtool >/dev/null || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ethtool || true
if command -v ethtool >/dev/null && [ ! -f /etc/systemd/system/tailscale-udp-gro.service ]; then
  sudo tee /etc/systemd/system/tailscale-udp-gro.service >/dev/null <<'UNIT'
[Unit]
Description=UDP GRO forwarding for the Tailscale exit node
After=network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'dev=$(ip -o route get 8.8.8.8 | sed -n "s/.* dev \\([^ ]*\\).*/\\1/p"); ethtool -K "$dev" rx-udp-gro-forwarding on rx-gro-list off || true'
[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable --now tailscale-udp-gro.service || true
fi

sudo systemctl enable --now tailscaled
if [ "$(tailscale status --json 2>/dev/null | jq -r .BackendState)" != "Running" ]; then
  [ -s "$dir/ts-authkey" ] || { echo "no auth key and not logged in" >&2; exit 1; }
  sudo tailscale up --auth-key "file:$dir/ts-authkey" --hostname="$name" --operator=user --advertise-exit-node
fi
sudo tailscale set --hostname="$name" --operator=user --advertise-exit-node
sudo hostnamectl set-hostname "$name" 2>/dev/null || true
echo "tailnet: $(tailscale status --self --json | jq -r .Self.DNSName)"
echo "advertised: $(tailscale debug prefs | jq -c .AdvertiseRoutes)"
echo "vpn setup done"
