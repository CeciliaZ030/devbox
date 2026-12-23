#!/bin/bash
# Linux only. Even a broken test cannot dial a real box. All keys are disposable.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
go build -o "$dir/browser" .
cp test/check.cjs "$dir/"
t3=$(command -v t3)
chrome=$(command -v google-chrome)
node_path=$(node -p "require.resolve('playwright-core')")
cd "$dir"
env -i HOME="$dir" PATH="$PATH" T3="$t3" CHROME="$chrome" PLAYWRIGHT="$node_path" \
  unshare -Urnm --pid --mount-proc --fork --kill-child bash -eu <<'LAB'
ip link set lo up
ip addr add 100.64.1.1/32 dev lo
mount -t tmpfs tmpfs /run/tailscale
touch hosts
mount --bind "$PWD/hosts" /etc/hosts
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=Test -keyout ca.key -out client-ca.pem 2>/dev/null
for role in server client; do
 openssl req -newkey rsa:2048 -nodes -subj /CN=$role -keyout $role.key -out $role.csr 2>/dev/null
 echo "extendedKeyUsage=${role}Auth" >ext
 if [ "$role" = server ]; then echo "subjectAltName=DNS:gateway.test,DNS:*.gateway.test,DNS:localhost" >>ext; fi
 openssl x509 -req -in $role.csr -CA client-ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile ext -out $role.pem 2>/dev/null
done
export BROWSER_DOMAIN=gateway.test:19443 BROWSER_ROUTES=$PWD/routes BROWSER_LISTEN=127.0.0.1:19443
export CREDENTIALS_DIRECTORY=$PWD NODE_EXTRA_CA_CERTS=$PWD/client-ca.pem
./browser &
node check.cjs
LAB
