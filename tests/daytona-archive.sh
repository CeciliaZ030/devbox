#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
agent="$PWD/scripts/daytona/archive-agent"
export HOME=$(mktemp -d)
trap 'rm -rf "$HOME"' EXIT
export PATH="$HOME:$PATH" T3CODE_HOME="$HOME/.t3"
mkdir -p "$HOME/.t3/userdata"
echo test > "$HOME/.t3/userdata/environment-id"
cat > "$HOME/devbox" <<'SH'
#!/bin/sh
test "$*" = 'archive sync --text-only' || exit 9
case "${FAULT:-}" in
  error) echo sensitive >&2; exit 13 ;;
  wrong) echo '{"env":"other","seq":10}' ;;
  empty) exit 0 ;;
  *) echo '{"env":"test","seq":9}' ;;
esac
SH
chmod +x "$HOME/devbox"
if "$agent" install; then exit 1; fi
touch "$HOME/.config/devbox/op.env"
"$agent" install --all
if "$agent" install --only-thread something; then exit 1; fi
"$agent" start
"$agent" status | grep -q '"healthy": true'
for fault in error wrong empty; do
  if FAULT="$fault" "$agent" checkpoint; then exit 1; fi
  if "$agent" status > "$HOME/result"; then exit 1; fi
  grep -q '"seq": 9' "$HOME/result"
  grep -q '"healthy": false' "$HOME/result"
  if grep -q sensitive "$HOME/result"; then exit 1; fi
done
"$agent" checkpoint
"$agent" status
rm "$HOME/.config/devbox/archive-enabled"
if "$agent" status; then exit 1; fi

