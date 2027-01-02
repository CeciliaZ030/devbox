#!/usr/bin/env bash
set -euo pipefail
check="$(dirname "$0")/../scripts/daytona/check-link"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/t3" <<'STUB'
#!/bin/sh
if [ "$2" = link ]; then
  [ "$*" = "environment link --from - --access full-access" ] || exit 2
  IFS= read -r line || exit 2
  [ "$line" = "https://new.example fixture" ] || exit 2
  echo private-marker
  echo private-marker >&2
  if [ "${DISABLED:-}" = yes ]; then
    echo 'Linked environments is off on this machine.' >&2
    exit 1
  fi
  echo called >> "$CALLS"
  exit 0
fi
[ "$#" = 3 ] && [ "$*" = "environment list --json" ] || exit 2
echo private-marker >&2
printf '%s' "$INVENTORY"
exit "$RESULT"
STUB
chmod +x "$tmp/t3"
# No fallback to a real CLI.
run_case() {
  local expected=$1 status=0 output
  output=$(PATH="$tmp" INVENTORY="$2" RESULT="${3:-0}" "$check" new "${4:-https://new.example}" 2>&1) || status=$?
  [[ $output != *private-marker* && $status == "$expected" ]] || {
    echo "unexpected status or leaked output for case $1" >&2
    exit 1
  }
}
new='{"label":"same","environmentId":"new","urls":["https://new.example:443/"],"expiresAt":"2099-01-01T00:00:00Z"}'
old='{"label":"same","environmentId":"old","urls":["https://old.example"],"expiresAt":"2000-01-01T00:00:00Z"}'
run_case 0 "[$old,$new]"
run_case 1 "[$old]"
run_case 1 "[$new,$new]"
run_case 1 "[${old/old.example/new.example},$new]"
run_case 1 "[${new/443/3773}]"
run_case 1 "[${new/2099/2000}]"
run_case 1 "[${new/expiresAt/other}]"
run_case 1 "[${new/2099/invalid}]"
run_case 1 "[$new]" 1
run_case 1 "[$new]" 0 'https://new.example/?token=private-marker'
run_case 1 'private-marker'
run_case 1 '{}'
pair() {
  PATH="$tmp" CALLS="$tmp/calls" INVENTORY="[$new]" RESULT=0 "$check" --pair-stdin new "$1" <<<"$2" 2>&1
}
output=$(pair https://new.example '{"credential":"fixture"}')
[[ $output == 'T3 link inventory verified' && $(cat "$tmp/calls") == called ]]
if pair https://new.example '{"token":"fixture\nextra"}' >/dev/null; then exit 1; fi
if pair http://new.example '{"token":"fixture"}' >/dev/null; then exit 1; fi
[[ $(cat "$tmp/calls") == called ]]
if output=$(DISABLED=yes pair https://new.example '{"credential":"fixture"}'); then exit 1; fi
[[ $output == 'Enable Linked environments in Settings > Labs on the gateway' ]]
if output=$(pair https://new.example 'private-marker'); then exit 1; fi
[[ $output == 'Invalid pairing JSON' ]]
echo 'daytona check-link tests passed'
