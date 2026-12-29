#!/usr/bin/env bash
set -euo pipefail
tunnel="$(dirname "$0")/../scripts/daytona/tunnel"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ln -s "$(command -v bash)" "$tmp/bash"
cat > "$tmp/daytona" <<'STUB'
#!/bin/bash
echo "$$" > "$HOME/pid"
echo "$*" > "$HOME/args"
echo private-marker
echo private-marker >&2
exit 43
STUB
chmod +x "$tmp/daytona"
for args in 'box 22' 'box 65536' 'box 03773' 'box 0.0.0.0:3773' '--debug 3773' 'box 3773 extra' 'box'; do
  status=0
  env -i HOME="$tmp" PATH="$tmp" "$tunnel" $args >/dev/null 2>&1 || status=$?
  [[ $status == 2 && ! -e $tmp/pid ]]
done
env -i HOME="$tmp" PATH="$tmp" "$tunnel" box-1 13773 >"$tmp/log" 2>&1 &
pid=$!
status=0
wait "$pid" || status=$?
[[ $status == 43 && $(cat "$tmp/pid") == "$pid" && ! -s $tmp/log ]]
[[ $(cat "$tmp/args") == 'sandbox ssh box-1 -N -T -o UserKnownHostsFile='"$tmp"'/.daytona-known-hosts -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:13773:127.0.0.1:3773' ]]
echo 'Daytona loopback tunnel tests passed'
