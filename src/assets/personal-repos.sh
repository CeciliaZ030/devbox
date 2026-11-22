# Run on the identified development box as its normal user.
set -eu
umask 077
unset GH_TOKEN GITHUB_TOKEN GIT_SSH GIT_SSH_COMMAND
export GH_CONFIG_DIR="$HOME/.config/gh-devbox"
root="$HOME/.local/share/cecilia-wallet-ledger"
mkdir -p "$root"
chmod 700 "$root"
exec 9>"$root/enroll.lock"
flock 9
key="$root/github-key"
if [ "$1" = public ]; then
  if [ ! -e "$key" ]; then ssh-keygen -q -t ed25519 -N '' -C wallet-ledger -f "$key"; fi
  ssh-keygen -y -f "$key"
  exit
fi
[ "$1" = install ]
# GitHub's ed25519 host key from https://api.github.com/meta.
echo 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$root/known_hosts"
sshcmd="ssh -F /dev/null -o HostName=github.com -o HostKeyAlias=github.com -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$root/known_hosts -i $key"
url=ssh://git@github-wallet-ledger/CeciliaZ030/wallet-ledger.git
if [ ! -e "$root/ledger" ]; then
  git clone -q -c "core.sshCommand=$sshcmd" "$url" "$root/ledger"
fi
cd "$root/ledger"
[ "$(git remote get-url origin)" = "$url" ]
git config core.sshCommand "$sshcmd"
python3 ledger.py read wallets >/dev/null

mkdir -p "$HOME/code" "$HOME/.agents/bin" "$HOME/.agents/skills"
repo="$HOME/code/agent-skills"
if [ ! -e "$repo" ]; then gh repo clone CeciliaZ030/agent-skills "$repo"; fi
cd "$repo"
case "$(git config --get remote.origin.url)" in
  https://github.com/CeciliaZ030/agent-skills|https://github.com/CeciliaZ030/agent-skills.git|git@github.com:CeciliaZ030/agent-skills.git) ;;
  *) echo "Unexpected agent-skills origin" >&2; exit 1 ;;
esac
if [ "$(git branch --show-current)" = main ] && [ -z "$(git status --porcelain)" ]; then
  git pull --ff-only origin main
fi
grep -q 'personal-skills-fetched' bin/skills-sync || { echo "Resolve local agent-skills changes before enrollment" >&2; exit 1; }
ln -sfn "$repo/bin/skills-sync" "$HOME/.agents/bin/skills-sync"
"$HOME/.agents/bin/skills-sync"

if command -v devbox >/dev/null; then devbox skills; fi
