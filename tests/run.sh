#!/usr/bin/env bash
# Mocked regression checks for devbox handoff, warm and prime.
# Everything runs in a temp dir with local bare repos and a fake browser.
set -euo pipefail
# Tests set HOME per fixture; do not read the invoking agent's real state.
unset T3CODE_HOME CODEX_HOME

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

echo
echo "warm"
# Advance a per-case clock in the fake browser. Real wall-clock seconds can
# roll over even for an instant load. Each call logs its URL. A fake curl
# answers the status in FAKE_CURL_STATUS (default 200), one per line, in
# order, repeating the last one.
mkdir -p "$TMP/bin"
cat >"$TMP/warm-clock.js" <<'EOF'
import { readFileSync } from "node:fs";
Date.now = () => Number(readFileSync(process.env.FAKE_CHROME_LOG + ".clock", "utf8")) * 1000;
EOF
cat >"$TMP/bin/fake-chrome" <<'EOF'
#!/usr/bin/env bash
log="${FAKE_CHROME_LOG:?}"
printf '%s\n' "${@: -1}" >>"$log"
# A cold load costs two seconds, a warm one zero. Error pages keep
# consuming the budget, even with retry sleeps disabled.
if [[ -n ${FAKE_CHROME_DOM:-} ]]; then
  echo "$(( $(cat "$log.clock") + 5 ))" >"$log.clock"
elif [[ $(wc -l <"$log") -eq 1 ]]; then
  echo 2 >"$log.clock"
fi
echo "${FAKE_CHROME_DOM:-<html><script></script></html>}"
EOF
cat >"$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
log="${FAKE_CHROME_LOG:?}.curl"
echo x >>"$log"
n=$(wc -l <"$log")
printf '%s\n' ${FAKE_CURL_STATUS:-200} | awk -v n="$n" 'NR==n{s=$0} {last=$0} END{if(s=="")s=last; printf "%s", s}'
EOF
chmod +x "$TMP/bin/fake-chrome" "$TMP/bin/curl"
warm() { # warm <out> [args]
  local out="$1"
  shift
  echo 0 >"$FAKE_CHROME_LOG.clock"
  PATH="$TMP/bin:$PATH" DEVBOX_CONFIG=/nonexistent DEVBOX_POLL_SCALE=0 DEVBOX_WARM_BROWSER="$TMP/bin/fake-chrome" \
    bun --preload "$TMP/warm-clock.js" "$REPO/bin/devbox" warm "$@" >"$out" 2>&1 || echo "exit $?" >>"$out"
}

export FAKE_CHROME_LOG="$TMP/chrome-1.log"
DEVBOX_WARM_FAST=1 warm "$TMP/warm.out" http://portal.test:3443
expect "slow first load is reported" "pass 1: loaded in [2-9][0-9]*s" "$TMP/warm.out"
expect "stops at the first fast load" "warm: http://portal.test:3443 loads in 0s" "$TMP/warm.out"
expect_not "no third load after a fast one" "pass 3" "$TMP/warm.out"
expect "browser gets the given URL" "^http://portal.test:3443$" "$FAKE_CHROME_LOG"

export FAKE_CHROME_LOG="$TMP/chrome-2.log"
DEVBOX_WARM_FAST=1 DEVBOX_WARM_BUDGET=1 warm "$TMP/warm-budget.out" http://portal.test:3443
expect "budget exhaustion fails with a reason" "still slow after 1s" "$TMP/warm-budget.out"
expect "budget exhaustion exits non-zero" "^exit 1" "$TMP/warm-budget.out"

export FAKE_CHROME_LOG="$TMP/chrome-3.log"
FAKE_CURL_STATUS="503 503 200" DEVBOX_WARM_FAST=5 warm "$TMP/warm-503.out" http://portal.test:3443
expect "a 503 is not a load" "pass 1: status 503" "$TMP/warm-503.out"
expect "a later 200 completes the warm" "pass 3: loaded in" "$TMP/warm-503.out"
if [ "$(wc -l <"$FAKE_CHROME_LOG")" -eq 1 ]; then pass "browser ran once, on the 200"; else fail "browser ran once, on the 200"; fi

export FAKE_CHROME_LOG="$TMP/chrome-4.log"
FAKE_CHROME_DOM='<html><h1>503</h1></html>' DEVBOX_WARM_FAST=5 DEVBOX_WARM_BUDGET=8 warm "$TMP/warm-noscript.out" http://portal.test:3443
expect "a page without a script is not a load" "pass 1: no app page" "$TMP/warm-noscript.out"
expect "it keeps trying until the budget ends" "still slow after 8s" "$TMP/warm-noscript.out"

warm "$TMP/warm-opt.out" --bogus
expect "unknown option is rejected" "unknown warm option: --bogus" "$TMP/warm-opt.out"

echo
python3 "$REPO/tests/prime.py" || FAILED=1
if [ "$FAILED" -eq 0 ]; then echo "all checks passed"; else
  echo "some checks failed"
  exit 1
fi
