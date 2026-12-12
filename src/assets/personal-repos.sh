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
