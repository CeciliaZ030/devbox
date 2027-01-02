#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
bun=$(command -v bun)
stage=$tmp/.devbox-new
mkdir -p "$stage" "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/bin/bash
set -eu
[[ $GH_CONFIG_DIR == "$HOME/.config/gh-devbox" ]]
case "$*" in
  'auth login --hostname github.com --git-protocol https --with-token')
    read -r value
    echo "$value" >&2
    [[ $value == fixture-private-gh ]]
    touch "$HOME/login" ;;
  'auth setup-git --hostname github.com')
    [[ -f $HOME/login ]]
    touch "$HOME/setup-git" ;;
  *) exit 1 ;;
esac
STUB
cat > "$tmp/bin/op" <<'STUB'
#!/bin/bash
set -eu
[[ $* == 'read op://Routine/Antigravity/credential' ]]
[[ $OP_SERVICE_ACCOUNT_TOKEN == fixture-private-op ]]
echo fixture-private-gemini
STUB
chmod +x "$tmp/bin/"*
install_auth() {
  local result=ok
  env -i HOME="$tmp" PATH="$tmp/bin:/usr/bin:/bin" "$bun" --no-env-file src/entry.ts auth --install >"$tmp/output" 2>&1 || result=error
  if grep -q fixture-private "$tmp/output"; then echo 'auth disclosed fixture data' >&2; exit 1; fi
  [[ $result == "$1" ]]
  [[ -z $(find "$stage" -type f -print -quit) ]]
}
install_auth error
echo OP_SERVICE_ACCOUNT_TOKEN=fixture-private-op > "$stage/op.env"
echo fixture-private-gh > "$stage/gh-token"
echo '{"tokens":{"access_token":"fixture-private-codex"}}' > "$stage/codex-auth.json"
echo sk-ant-oat-fixture-private-claude > "$stage/claude-token"
install_auth ok
[[ -f $tmp/setup-git ]]
python3 - "$tmp" <<'PY'
from pathlib import Path
import sys
home = Path(sys.argv[1])
gemini, = (home / ".t3").rglob("antigravity-oauth-token")
for path, suffix in [(home/".config/devbox/op.env", "op"), (home/".config/devbox/agents.env", "claude"),
                     (home/".codex/auth.json", "codex"), (gemini, "gemini")]:
    assert path.stat().st_mode & 0o777 == 0o600
    assert "fixture-private-" + suffix in path.read_text()
assert (home / ".codex").stat().st_mode & 0o777 == 0o700
PY
# An invalid first input must also discard every unconsumed staged file.
echo 'OP_SERVICE_ACCOUNT_TOKEN=fixture-private-bad input' > "$stage/op.env"
echo fixture-private-gh > "$stage/gh-token"
echo fixture-private-claude > "$stage/claude-token"
install_auth error
echo '{"auth_mode":"apikey","OPENAI_API_KEY":"fixture-private-invalid"}' > "$stage/codex-auth.json"
install_auth error
echo fixture-private-wrong > "$stage/claude-token"
install_auth error
echo fixture-private-rejected > "$stage/gh-token"
install_auth error
echo 'daytona auth OK'
