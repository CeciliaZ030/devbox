#!/bin/bash
# devbox new: runs on the box right after boat reports it ready. It makes the
# box usable in T3 (tailnet, T3, code, branches); devbox stack starts the stack.
set -euo pipefail
if [ "$(id -u)" -eq 0 ]; then exec runuser -u user -- env HOME=/home/user bash "$0"; fi
cd "$HOME"
# Also cover failures before join (controller install or hydration gate).
trap 'rm -f "$HOME/.devbox-new/"{op.env,gh-token,ts-authkey,codex-auth.json,claude-token}' EXIT
exec >>"$HOME/.devbox-new/setup.log" 2>&1
echo "=== new setup $(date -u +%FT%TZ)"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
# Use this controller's join fixes even when the warm image is older.
sudo install -m0755 "$HOME/.devbox-new/devbox" /usr/local/bin/devbox
# The controller releases this gate only after Boat's disk hydration is done.
hydration_start=$(date +%s)
until [ -f "$HOME/.devbox-new/hydrated" ]; do
  [ $(($(date +%s) - hydration_start)) -lt 2100 ] || { echo "hydration release did not arrive" >&2; exit 1; }
  sleep 5
done
devbox join
devbox idle --install
# No stack has been started. Keep stop safe even if repository setup fails.
mkdir -p "$HOME/.config/devbox"
touch "$HOME/.config/devbox/stack-off"
unset GITHUB_TOKEN
export GH_CONFIG_DIR="$HOME/.config/gh-devbox"
# Tailnet DNS can take a few seconds to converge immediately after join.
fetch_origin() {
  local repo=$1 delay
  shift
  for delay in 2 4 8 16; do
    git -C "$repo" fetch -q origin "$@" && return 0
    sleep "$delay"
  done
  git -C "$repo" fetch -q origin "$@"
}
# The golden image's devbox checkout was cloned through a lent token: its URL
# names a user with no password and it has no remote refs, so handoff would
# count every commit as unpushed and devbox done would refuse to delete.
if [ -d "$HOME/code/devbox/.git" ]; then
  git -C "$HOME/code/devbox" remote set-url origin https://github.com/CeciliaZ030/devbox
  fetch_origin "$HOME/code/devbox" || true
fi
# Resolve paths on the box, not on the Mac or VM that created it.
[ ! -f "$HOME/.config/devbox/env" ] || . "$HOME/.config/devbox/env"
box_code_dir="${DEVBOX_CODE_DIR:-$HOME/code}"
box_backend="${DEVBOX_PRODUCT_MONO_DIR:-$box_code_dir/product-mono}"
box_frontend="${DEVBOX_FRONTEND_DIR:-$box_code_dir/aomi}"
set -a; . "${DEVBOX_OP_TOKEN_FILE:-$HOME/.config/devbox/op.env}"; set +a
for repo in "$box_backend" "$box_frontend"; do
  fetch_origin "$repo" main
  git -C "$repo" checkout -q -B "@@BRANCH@@" origin/main
done
cd "$box_backend"
python3 "$box_backend/.agents/skills/aomi-workflow/scripts/install" --no-links
echo "=== new setup done $(date -u +%FT%TZ)"
