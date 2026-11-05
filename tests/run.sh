#!/usr/bin/env bash
# Mocked regression checks for devbox handoff and the phase 1 import script.
# Everything runs in a temp dir with local bare repos and a fake `op`.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILED=0

pass() { printf '  ok    %s\n' "$1"; }
fail() {
  printf '  FAIL  %s\n' "$1"
  FAILED=1
}
expect() { # expect <label> <pattern> <file>
  if grep -q -- "$2" "$3"; then pass "$1"; else
    fail "$1"
    sed 's/^/        /' "$3"
  fi
}
expect_not() {
  if grep -q -- "$2" "$3"; then
    fail "$1"
    sed 's/^/        /' "$3"
  else pass "$1"; fi
}

# Isolated git identity and settings.
export GIT_CONFIG_GLOBAL="$TMP/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name devbox-test
git config --global user.email devbox-test@example.invalid
git config --global init.defaultBranch main
git config --global protocol.file.allow always
git config --global advice.detachedHead false

# origin <name>: a bare repo with one commit on main.
origin() {
  git init -q --bare "$TMP/remotes/$1.git"
  git clone -q "$TMP/remotes/$1.git" "$TMP/seed-$1" 2>/dev/null
  echo seed >"$TMP/seed-$1/file"
  git -C "$TMP/seed-$1" add file
  git -C "$TMP/seed-$1" commit -qm seed
  git -C "$TMP/seed-$1" push -q origin main
}
commit() { # commit <dir> <text>
  echo "$2" >>"$1/file"
  git -C "$1" commit -qam "$2"
}
handoff() { # handoff <out> [args]
  local out="$1"
  shift
  DEVBOX_CONFIG=/nonexistent DEVBOX_ROOTS="$TMP/root" "$REPO/bin/devbox" handoff "$@" >"$out" 2>&1 || echo "exit $?" >>"$out"
}

echo "handoff"
mkdir -p "$TMP/root"

# Bug 1: a detached HEAD with an unpushed commit and a clean tree.
origin detached
git clone -q "$TMP/remotes/detached.git" "$TMP/root/detached"
git -C "$TMP/root/detached" checkout -q --detach
commit "$TMP/root/detached" local-only

# Bug 2: upstream (origin/main) contains HEAD, origin/<branch> does not.
origin mismatch
git clone -q "$TMP/remotes/mismatch.git" "$TMP/root/mismatch"
git -C "$TMP/root/mismatch" checkout -q -b cecilia/claude/mismatch
git -C "$TMP/root/mismatch" push -q origin cecilia/claude/mismatch 2>/dev/null
commit "$TMP/root/mismatch" on-main-only
git -C "$TMP/root/mismatch" push -q origin HEAD:main 2>/dev/null
git -C "$TMP/root/mismatch" fetch -q origin
git -C "$TMP/root/mismatch" branch -q -u origin/main

# Bug 3: a cecilia/* parent whose submodule has uncommitted work.
origin sub
origin parent
git clone -q "$TMP/remotes/parent.git" "$TMP/root/parent"
git -C "$TMP/root/parent" checkout -q -b cecilia/claude/parent
git -C "$TMP/root/parent" submodule -q add "$TMP/remotes/sub.git" sub 2>/dev/null
git -C "$TMP/root/parent" commit -qm "add sub"
git -C "$TMP/root/parent" push -q -u origin cecilia/claude/parent 2>/dev/null
echo change >>"$TMP/root/parent/sub/file"

# Control: a dirty cecilia/* branch gets a WIP commit and a push.
origin wip
git clone -q "$TMP/remotes/wip.git" "$TMP/root/wip"
git -C "$TMP/root/wip" checkout -q -b cecilia/claude/wip
echo dirty >>"$TMP/root/wip/file"

# Bug 6: a conflicted revert leaves REVERT_HEAD and conflict markers.
origin revert
git clone -q "$TMP/remotes/revert.git" "$TMP/root/revert"
git -C "$TMP/root/revert" checkout -q -b cecilia/claude/revert
commit "$TMP/root/revert" first
commit "$TMP/root/revert" second
git -C "$TMP/root/revert" push -q -u origin cecilia/claude/revert 2>/dev/null
git -C "$TMP/root/revert" revert --no-edit HEAD~1 >/dev/null 2>&1 || true

handoff "$TMP/dry.out" --dry-run
expect "detached HEAD with unpushed commit is reported" "REPORT.*root/detached: detached HEAD, 0 changed, 1 unpushed" "$TMP/dry.out"
expect "push decision uses origin/<branch>" "WOULD.*root/mismatch: cecilia/claude/mismatch, 0 changed, 1 unpushed" "$TMP/dry.out"
expect "dirty submodule is reported" "REPORT.*root/parent: submodule work not pushed in sub" "$TMP/dry.out"
expect "conflicted revert is reported" "REPORT.*root/revert: cecilia/claude/revert has a merge, rebase or revert in progress" "$TMP/dry.out"
expect "dry run exits non-zero when work needs attention" "^exit 1" "$TMP/dry.out"

handoff "$TMP/real.out"
expect "parent with dirty submodule is not pushed" "REPORT.*root/parent: submodule" "$TMP/real.out"
expect_not "parent with dirty submodule gets no WIP commit" "PUSHED.*root/parent" "$TMP/real.out"
expect "mismatch branch is pushed to origin/<branch>" "PUSHED.*root/mismatch" "$TMP/real.out"
expect_not "conflicted revert is not pushed" "PUSHED.*root/revert" "$TMP/real.out"
expect "dirty cecilia branch is pushed" "PUSHED.*root/wip: cecilia/claude/wip" "$TMP/real.out"
if [ "$(git -C "$TMP/remotes/wip.git" log -1 --format=%s cecilia/claude/wip 2>/dev/null)" = "wip: devbox handoff from $(hostname -s 2>/dev/null || hostname)" ]; then
  pass "WIP commit reached origin"
else fail "WIP commit reached origin"; fi
if [ "$(git -C "$TMP/remotes/mismatch.git" rev-parse cecilia/claude/mismatch)" = "$(git -C "$TMP/root/mismatch" rev-parse HEAD)" ]; then
  pass "origin/<branch> now matches HEAD"
else fail "origin/<branch> now matches HEAD"; fi
if [ -z "$(git -C "$TMP/root/parent" log origin/cecilia/claude/parent..HEAD --oneline)" ] &&
  [ -n "$(git -C "$TMP/root/parent/sub" status --porcelain)" ]; then
  pass "submodule change left untouched"
else fail "submodule change left untouched"; fi

echo "op-import-phase1"
# Fake op. FAKE_OP_MODE picks the item-lookup behaviour. Calls are logged.
mkdir -p "$TMP/bin"
cat >"$TMP/bin/op" <<'SH'
#!/bin/sh
echo "$*" >>"$FAKE_OP_LOG"
case "$1 $2" in
  "whoami "*|"vault get") exit 0 ;;
  "item edit")
    if [ "$3" = --help ]; then echo "  --template string"; fi
    exit 0 ;;
  "item create") exit 0 ;;
  "item list")
    case "$FAKE_OP_MODE" in
      list_fail) echo "transient error" >&2; exit 1 ;;
      empty) ;;
      object) echo '{}' ;;
      dup) echo '[{"id":"a1","title":"Backend Dev Keys"},{"id":"a2","title":"Backend Dev Keys"}]' ;;
      present|get_fail) echo '[{"id":"bdk1","title":"Backend Dev Keys"},{"id":"x9","title":"Backend Dev Keys old"}]' ;;
      *) echo '[]' ;;
    esac ;;
  "item get")
    [ "$FAKE_OP_MODE" = get_fail ] && exit 1
    echo "{\"id\":\"$3\",\"title\":\"Backend Dev Keys\",\"fields\":[]}" ;;
esac
SH
chmod +x "$TMP/bin/op"
: >"$TMP/zshenv"
import() { # import <mode> <out> [args]
  : >"$TMP/op-$1.log"
  env -i PATH="$TMP/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" HOME="$TMP" \
    FAKE_OP_MODE="$1" FAKE_OP_LOG="$TMP/op-$1.log" \
    "$REPO/secrets/op-import-phase1.py" --zshenv "$TMP/zshenv" "${@:3}" >"$2" 2>&1 || echo "exit $?" >>"$2"
}

import list_fail "$TMP/i1.out" --apply
expect "failed lookup stops the run" "op item list failed" "$TMP/i1.out"
expect_not "failed lookup creates nothing" "item create" "$TMP/op-list_fail.log"

import dup "$TMP/i2.out" --apply
expect "duplicate titles stop the run" "2 items are titled 'Backend Dev Keys'" "$TMP/i2.out"
expect_not "duplicate titles create nothing" "item create" "$TMP/op-dup.log"
expect_not "duplicate titles edit nothing" "item edit a" "$TMP/op-dup.log"

for mode in empty object; do
  import "$mode" "$TMP/i-$mode.out" --apply
  expect "$mode listing stops the run" "op item list returned unreadable output" "$TMP/i-$mode.out"
  expect_not "$mode listing creates nothing" "item create" "$TMP/op-$mode.log"
done

import get_fail "$TMP/i3.out" --apply
expect "failed get by id stops the run" "op item get bdk1 failed" "$TMP/i3.out"
expect_not "failed get by id creates nothing" "item create" "$TMP/op-get_fail.log"

import present "$TMP/i4.out" --apply
expect "existing item is read by id" "item get bdk1 " "$TMP/op-present.log"
expect "existing item is edited by id" "item edit bdk1 " "$TMP/op-present.log"
expect_not "existing item is not created again" "item create" "$TMP/op-present.log"

import absent "$TMP/i5.out" --apply
expect "absent item is created once" "Backend Dev Keys: created" "$TMP/i5.out"
if [ "$(grep -c "item create" "$TMP/op-absent.log")" = 1 ]; then pass "exactly one create"; else fail "exactly one create"; fi

printf '[apps.lifi]\nLIFI_API_KEY = "lifi-test"\n[apps.dune]\nDUNE_API_KEY = "https://api.aomi.dev/x"\n' >"$TMP/official.toml"
import toml "$TMP/i6.out" --official-toml "$TMP/official.toml"
expect "official app key is read from --official-toml" "Official Apps/LIFI_API_KEY .* ready" "$TMP/i6.out"
expect "production host in the toml is refused" "DUNE_API_KEY (toml): production host in value" "$TMP/i6.out"
expect_not "dry run never calls op" "item" "$TMP/op-toml.log"
expect_not "dry run prints no secret value" "lifi-test" "$TMP/i6.out"

echo
if [ "$FAILED" -eq 0 ]; then echo "all checks passed"; else
  echo "some checks failed"
  exit 1
fi
