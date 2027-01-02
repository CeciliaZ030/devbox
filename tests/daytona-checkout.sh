#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file DEVBOX_CODE_DIR="$tmp/code"
mkdir "$tmp/bin"
export PATH="$tmp/bin:$PATH"
cat > "$tmp/bin/devbox" <<'STUB'
#!/bin/bash
echo "$*" >> "$HOME/calls"
[[ $* == sync || ( $* == 'sync --check' && -z ${FAIL_CHECK:-} ) ]]
STUB
chmod +x "$tmp/bin/devbox"
# Use the local commit as a stand-in for both private repositories.
git init --quiet --bare "$tmp/source"
git -C "$tmp/source" fetch --quiet "$PWD" HEAD:refs/heads/test/branch
for repo in aomi product-mono; do
  git config --global --add "url.$tmp/source.insteadOf" "https://github.com/aomi-labs/$repo.git"
done
checkout=scripts/daytona/checkout
expect_failure() {
  if "$checkout" "$@" >/dev/null 2>&1; then echo 'unexpected success' >&2; exit 1; fi
}
expect_failure unknown main
expect_failure aomi --help
expect_failure aomi ../escape
[[ $("$checkout" aomi test/branch) == "$(git rev-parse HEAD)" ]]
[[ $(cat "$tmp/calls") == $'sync\nsync --check' ]]
echo keep > "$tmp/code/aomi/README.md"
"$checkout" aomi test/branch >/dev/null
[[ $(cat "$tmp/code/aomi/README.md") == keep ]]
expect_failure aomi other
FAIL_CHECK=1 expect_failure product-mono test/branch
git -C "$tmp/code/aomi" remote set-url origin https://example.invalid/other
expect_failure aomi test/branch
echo 'daytona checkout OK'
