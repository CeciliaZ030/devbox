#!/bin/bash
# Run once from the authenticated Mac agent. stdout is only the public key.
# Deliver one 512-character base64 RSA ciphertext on stdin within three minutes.
set +x
set -euo pipefail
umask 077
ulimit -c 0
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
unset OPENSSL_CONF OPENSSL_MODULES OPENSSL_ENGINES
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 0 && $(uname -s) == Darwin ]] || fail "Requires macOS, with no arguments."
xcode-select -p >/dev/null 2>&1 && xcrun --find swiftc >/dev/null 2>&1 ||
  fail "Swift unavailable. Nothing installed."
pgrep -fx '/Applications/T3 Code \(Beta\)\.app/Contents/MacOS/T3 Code \(Beta\)' >/dev/null ||
  fail "Open T3 Code (Beta) first."
source_dir=$(cd -P -- "$(dirname -- "$0")" && pwd)
work=$(mktemp -d /tmp/t3-offer.XXXXXXXX)
trap 'unset private sealed; rm -f "$work/open"; rmdir "$work"' EXIT
trap 'exit 1' HUP INT TERM
xcrun swiftc "$source_dir/open-offer.swift" -o "$work/open" </dev/null ||
  fail "Desktop helper unavailable."
oaep=(-pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256)
# Bash process substitution supplies keys via anonymous pipes, never argv or disk.
unset private
private=$(openssl genrsa 3072 </dev/null 2>/dev/null) || fail "RSA unavailable."
public=$(printf '%s\n' "$private" | openssl rsa -pubout 2>/dev/null) || fail "No RSA public key."
decrypt() {
  openssl pkeyutl -decrypt -inkey /dev/fd/3 "${oaep[@]}" 3< <(printf '%s\n' "$private") 2>/dev/null
}
encrypt_test() {
  openssl pkeyutl -encrypt -pubin -inkey /dev/fd/3 "${oaep[@]}" 3< <(printf '%s\n' "$public") 2>/dev/null
}
check=$(printf smoke | encrypt_test | openssl base64 -A | openssl base64 -d -A | decrypt) &&
  [[ "$check" == smoke ]] || fail "System OpenSSL lacks RSA-OAEP SHA256 support."
printf '%s\n' "$public"
IFS= read -r -t 180 -n 513 sealed || fail "Offer timed out or input closed."
[[ ${#sealed} == 512 && "$sealed" =~ ^[A-Za-z0-9+/]+$ ]] || fail "Invalid envelope."
printf '%s' "$sealed" | openssl base64 -d -A | decrypt | "$work/open" >&2 ||
  fail "Desktop offer not delivered."
