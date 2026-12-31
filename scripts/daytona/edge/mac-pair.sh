#!/bin/bash
set +x
# Mac only. Paste the dashboard SSH command at the hidden prompt, never into shell history.
set -euo pipefail
umask 077
base=https://t3-gateway.zhangyixin319.workers.dev
identity=c4d72f79-d60c-4f73-84c0-998821a81c2b
actual=$(curl --fail --silent --show-error --max-time 15 "$base/.well-known/t3/environment" |
  /usr/bin/plutil -extract environmentId raw -o - -)
[[ "$actual" == "$identity" ]] || { echo "Unexpected Desktop environment"; exit 1; }
dir=$(mktemp -d)
trap 'rm -f "$dir/config" "$dir/hosts"; rmdir "$dir"' EXIT
printf 'Paste manager-smoke SSH command, then Return (hidden): ' >/dev/tty
IFS= read -rs line </dev/tty
printf '\n' >/dev/tty
pattern="^ssh[[:space:]]+-p[[:space:]]+2222[[:space:]]+['\"]?(sbx_ByMvyzPNogSzDC3FinLMG6-us-east-ric-1#[a-zA-Z0-9._~+/=-]+)['\"]?@ssh[.]ric-1[.]us-east[.]daytona[.]com[[:space:]]*$"
[[ "$line" =~ $pattern ]] || { echo 'Unexpected SSH command or sandbox. Stopped.'; exit 1; }
printf 'User "%s"\n' "${BASH_REMATCH[1]}" > "$dir/config"
unset line BASH_REMATCH
echo '[ssh.ric-1.us-east.daytona.com]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICeIUQzGgdIrpk4kXLR4/8p1dR+OFF/rHApoTDYhoUkR' > "$dir/hosts"
remote='test "$(ready)" = c4d72f79-d60c-4f73-84c0-998821a81c2b && t3 auth pairing create --label smoke-desktop-edge --ttl 5m --json | python3 -c "import json,sys; print(json.load(sys.stdin)[\"credential\"])"'
ssh -F "$dir/config" -p 2222 -T -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$dir/hosts" -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 \
  ssh.ric-1.us-east.daytona.com \
  "$remote" </dev/null 2>/dev/null | (
  IFS= read -r code
  [[ "$code" =~ ^[a-zA-Z0-9._~-]+$ ]] || exit 1
  printf '%s/pair#token=%s' "$base"  "$code" | pbcopy
  unset code
  rm -f "$dir/config"
  echo 'Ready. Paste into Desktop Remote link within 5 minutes. Clear the clipboard after pairing.'
)
