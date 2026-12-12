set -eu
if [ -d "$HOME/.config/gh-devbox" ]; then
  unset GH_TOKEN GITHUB_TOKEN
  export GH_CONFIG_DIR="$HOME/.config/gh-devbox"
fi
code="${DEVBOX_CODE_DIR:-$HOME/code}"
if [ -z "${DEVBOX_CODE_DIR:-}" ] && [ -d "$HOME/Code" ]; then code="$HOME/Code"; fi
mkdir -p "$code" "$HOME/.agents/bin"
repo="$code/agent-skills"
if [ ! -e "$repo" ]; then gh repo clone CeciliaZ030/agent-skills "$repo"; fi
cd "$repo"
case "$(git config --get remote.origin.url)" in
  https://github.com/CeciliaZ030/agent-skills|https://github.com/CeciliaZ030/agent-skills.git|git@github.com:CeciliaZ030/agent-skills.git) ;;
  *) echo "Unexpected agent-skills origin" >&2; exit 1 ;;
esac
git fetch -q origin +refs/heads/main:refs/remotes/origin/main
if [ "$(git branch --show-current)" = main ] && [ -z "$(git status --porcelain)" ] && git merge-base --is-ancestor HEAD origin/main; then
  git merge --ff-only -q origin/main
fi
# Install the published commands even when a personal checkout has work in progress.
for tool in skills-sync memory-sync; do
  tmp=$(mktemp "$HOME/.agents/bin/.$tool.XXXXXX")
  git show "origin/main:bin/$tool" > "$tmp"
  chmod 755 "$tmp"
  mv -f "$tmp" "$HOME/.agents/bin/$tool"
done
exec python3 "$HOME/.agents/bin/skills-sync"
