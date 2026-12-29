#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$(dirname "$0")"/../scripts/daytona/{register,check-link} "$tmp/"
cat > "$tmp/ready" <<'PY'
import os
def probe(conn):
    assert conn.host == '127.0.0.1' and conn.port == 13773
    return os.environ.get("TARGET", "new")
PY
cat > "$tmp/daytona" <<'STUB'
#!/bin/bash
case "$*" in
  'sandbox exec box -- ready') echo new ;;
  'sandbox exec box -- t3 auth pairing create --ttl 5m --json')
    echo minted >> "$HOME/calls"
    echo '{"credential":"fixture"}' ;;
  *) exit 1 ;;
esac
STUB
cat > "$tmp/t3" <<'STUB'
#!/bin/bash
case "$*" in
  'environment link --from - --access full-access')
    read -r line
    [[ $line == 'http://127.0.0.1:13773 fixture' ]] || exit 1
    touch "$HOME/linked" ;;
  'environment list --json')
    if [[ -f $HOME/linked ]]; then
      echo '[{"environmentId":"new","urls":["http://127.0.0.1:13773"],"expiresAt":"2099-01-01T00:00:00Z"}]'
    else
      echo "${INVENTORY:-[]}"
    fi ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$tmp"/{daytona,t3}
run() {
  env -i HOME="$tmp" PATH="$tmp:/usr/bin:/bin" "$@" "$tmp/register" box 13773
}
if run TARGET=other 2>/dev/null; then exit 1; fi
if run INVENTORY='[{"environmentId":"old","urls":["http://127.0.0.1:13773"]}]' 2>/dev/null; then exit 1; fi
if run INVENTORY=broken 2>/dev/null; then exit 1; fi
[[ ! -e $tmp/calls ]]
run
run
[[ $(cat "$tmp/calls") == minted ]]
echo 'Daytona registration tests passed'
