#!/usr/bin/env bash
set -euo pipefail
entry="$(cd "$(dirname "$0")/.." && pwd)/scripts/daytona/entrypoint"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/.config/devbox" "$tmp/t3 data/userdata"
ln -s "$(command -v python3)" "$tmp/bin/python3"
cat > "$tmp/bin/devbox" <<'STUB'
#!/bin/sh
echo "$*" >> "$HOME/log"
exit "${FAIL_SYNC:-0}"
STUB
cat > "$tmp/bin/t3" <<'STUB'
#!/bin/sh
set -eu
[ "$#" = 8 ] && [ "$7" = "$HOME/t3 data" ] || exit 1
[ "$*" = "serve --host 0.0.0.0 --port 3773 --base-dir $HOME/t3 data --no-browser" ]
[ -z "${DAYTONA_API_KEY+x}${OPENAI_API_KEY+x}" ]
[ "$CODEX_HOME" = "$HOME/.codex" ]
[ "$GH_CONFIG_DIR" = "$HOME/.config/gh-devbox" ]
[ "$CLAUDE_CODE_OAUTH_TOKEN" = fixture ]
echo pairing-fixture
echo pairing-fixture >&2
echo serve >> "$HOME/log"
exit "${SERVE_EXIT:-0}"
STUB
ln -s devbox "$tmp/bin/archive-agent"
chmod +x "$tmp/bin/"{devbox,t3}
printf '%s\n' 'CLAUDE_CODE_OAUTH_TOKEN=fixture' 'exit 9' > "$tmp/.config/devbox/agents.env"
settings="$tmp/t3 data/userdata/settings.json"
echo '{"other": 1}' > "$settings"
run() {
  env -i HOME="$tmp" PATH="$tmp/bin" T3CODE_HOME="$tmp/t3 data" \
    DAYTONA_API_KEY=fixture OPENAI_API_KEY=fixture "${@:2}" "$entry" "$1"
}
run sync-serve >"$tmp/output" 2>&1
[[ ! -s "$tmp/output" ]]
grep -q '"other": 1' "$settings"
grep -q '"linkedEnvironmentsEnabled": true' "$settings"
run archive
run serve SERVE_EXIT=17 && exit 1 || [[ $? == 17 ]]
if run sync-serve FAIL_SYNC=1 2>/dev/null; then exit 1; fi
echo '[]' > "$settings"
if run serve 2>/dev/null; then exit 1; fi
[[ $(cat "$settings") == '[]' ]]
[[ $(cat "$tmp/log") == $'sync\nserve\ncheckpoint\nserve\nsync' ]]
# Start without credentials. Verify the wait before staging a synthetic token.
rm "$settings" "$tmp/.config/devbox/agents.env"
mkdir -p "$tmp/.config/devbox/enrollment"
run serve DEVBOX_WAIT_ENROLLMENT=1 &
pid=$!
sleep 0.3
if [[ -f $settings ]]; then wait "$pid" || true; exit 1; fi
printf '%s\n' 'CLAUDE_CODE_OAUTH_TOKEN=fixture' > "$tmp/.config/devbox/agents.env"
echo all > "$tmp/.config/devbox/archive-scope"
touch "$tmp/.config/devbox/enrollment/complete"
wait "$pid"
[[ $(tail -2 "$tmp/log") == $'start\nserve' ]]
[[ -f $settings ]]
echo "Daytona entrypoint offline tests passed"
