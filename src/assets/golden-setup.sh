#!/bin/bash
# devbox golden: runs on the build box right after boat reports it ready.
set -euo pipefail
if [ "$(id -u)" -eq 0 ]; then exec runuser -u user -- env HOME=/home/user bash "$0"; fi
cd "$HOME"
exec >>"$HOME/.devbox-golden/setup.log" 2>&1
echo "=== golden setup $(date -u +%FT%TZ)"
cat >"$HOME/.devbox-golden/askpass" <<'ASK'
#!/bin/sh
cat "$HOME/.devbox-golden/gh-token"
ASK
chmod 700 "$HOME/.devbox-golden/askpass"
mkdir -p "$HOME/code"
if [ ! -d "$HOME/code/devbox/.git" ]; then
  GIT_ASKPASS="$HOME/.devbox-golden/askpass" GIT_TERMINAL_PROMPT=0 git clone --branch "$(cat "$HOME/.devbox-golden/ref")" https://x-access-token@github.com/CeciliaZ030/devbox "$HOME/code/devbox"
fi
# Keep the lent token's user out of the saved remote; boxes sign in with gh.
git -C "$HOME/code/devbox" remote set-url origin https://github.com/CeciliaZ030/devbox 2>/dev/null || true
DEVBOX_GH_TOKEN_FILE="$HOME/.devbox-golden/gh-token" "$HOME/code/devbox/bin/devbox" bootstrap --golden
if [ -f "$HOME/.devbox-golden/warm" ]; then
  export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
  cd "$HOME/code/product-mono"
  # Build without starting services or resolving runtime op:// references.
  mv .env.dev "$HOME/.devbox-golden/env.dev"
  trap 'mv "$HOME/.devbox-golden/env.dev" "$HOME/code/product-mono/.env.dev"' EXIT
  aomi-dev cargo build -p backend -p api-server -p manager -p payment -p commit-service --bins
  aomi-dev exec --repo frontend -- pnpm install --frozen-lockfile
  aomi-dev exec --repo frontend -- pnpm --filter portal build
  mv "$HOME/.devbox-golden/env.dev" .env.dev
  trap - EXIT
fi
"$HOME/code/devbox/bin/devbox" scrub
echo "=== golden setup done $(date -u +%FT%TZ)"
