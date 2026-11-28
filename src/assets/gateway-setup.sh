#!/bin/bash
# devbox gateway setup: runs on a fresh plain Boat box right after boat reports
# it ready, and again over SSH to repair it. It turns the box into the always-on
# T3 entry point: Tailscale, T3 Code as a user service that starts on boot, and
# nothing else (no repos, no stack, no idle timer, no account secrets).
# Signing T3 Connect in to Cecilia's T3 account is a separate, interactive step
# (`devbox gateway connect`). Idempotent.
set -euo pipefail
if [ "$(id -u)" -eq 0 ]; then exec runuser -u user -- env HOME=/home/user bash "$0"; fi
cd "$HOME"
dir="$HOME/.devbox-gateway"
trap 'rm -f "$dir/ts-authkey"' EXIT
mkdir -p "$dir"
exec >>"$dir/setup.log" 2>&1
echo "=== gateway setup $(date -u +%FT%TZ)"
name=$(tr -d '[:space:]' < "$dir/name")

# The controller reaches the box over the tailnet with its own SSH key.
if [ -s "$dir/controller.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  key=$(head -n1 "$dir/controller.pub")
  grep -qxF "$key" "$HOME/.ssh/authorized_keys" 2>/dev/null || printf '%s\n' "$key" >> "$HOME/.ssh/authorized_keys"
  chmod 600 "$HOME/.ssh/authorized_keys"
fi

command -v jq >/dev/null || { sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq jq; }
if ! command -v tailscale >/dev/null; then
  echo "installing tailscale"
  curl -fsSL https://tailscale.com/install.sh | sudo sh
fi
sudo systemctl enable --now tailscaled
if [ "$(tailscale status --json 2>/dev/null | jq -r .BackendState)" != "Running" ]; then
  [ -s "$dir/ts-authkey" ] || { echo "no auth key and not logged in" >&2; exit 1; }
  sudo tailscale up --auth-key "file:$dir/ts-authkey" --hostname="$name" --operator=user
fi
sudo tailscale set --hostname="$name" --operator=user
sudo hostnamectl set-hostname "$name" 2>/dev/null || true
echo "tailnet: $(tailscale status --self --json | jq -r .Self.DNSName)"

# User services run at boot without anyone logged in.
sudo loginctl enable-linger user
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
for _ in $(seq 1 30); do [ -S "$XDG_RUNTIME_DIR/bus" ] && break; sleep 1; done

export PATH="$HOME/.local/bin:$PATH"
grep -q '.local/bin' "$HOME/.bashrc" 2>/dev/null || echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"
if ! command -v t3 >/dev/null; then
  echo "installing t3"
  curl -fsSL https://t3.codes/install.sh | sh
fi
command -v t3 >/dev/null || { echo "t3 installed but not on PATH" >&2; exit 1; }
echo "t3: $(t3 --version)"

# The background service; T3 Connect is turned on by `devbox gateway connect`.
if [ -z "$(systemctl --user list-unit-files --no-legend 't3*' 2>/dev/null)" ]; then
  t3 service install
fi
# Linked environments is a Labs setting; the gateway exists to use it.
settings="$HOME/.t3/userdata/settings.json"
mkdir -p "$(dirname "$settings")"; [ -s "$settings" ] || echo '{}' > "$settings"
jq '.linkedEnvironmentsEnabled = true' "$settings" > "$settings.tmp" && mv "$settings.tmp" "$settings"
unit=$(systemctl --user list-unit-files --no-legend 't3*' | awk '{print $1}' | head -n1)
[ -n "$unit" ] && systemctl --user enable "$unit" >/dev/null 2>&1 || true
echo "service: ${unit:-none} enabled=$(systemctl --user is-enabled "${unit:-t3code.service}" 2>/dev/null || true) active=$(systemctl --user is-active "${unit:-t3code.service}" 2>/dev/null || true)"
echo "linger: $(loginctl show-user user -p Linger --value)"
echo "gateway setup done"
