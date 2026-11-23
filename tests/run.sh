#!/usr/bin/env bash
# Mocked regression checks for devbox handoff, warm, the boxes and the idle timer.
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
# A fake browser: the first load sleeps 2 seconds (Vite's cold bundle), later
# loads return at once. Each call appends its URL to a log. A fake curl
# answers the status in FAKE_CURL_STATUS (default 200), one per line, in
# order, repeating the last one.
mkdir -p "$TMP/bin"
cat >"$TMP/bin/fake-chrome" <<'EOF'
#!/usr/bin/env bash
log="${FAKE_CHROME_LOG:?}"
printf '%s\n' "${@: -1}" >>"$log"
[ "$(wc -l <"$log")" -gt 1 ] || sleep 2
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
  PATH="$TMP/bin:$PATH" DEVBOX_CONFIG=/nonexistent DEVBOX_WARM_BROWSER="$TMP/bin/fake-chrome" "$REPO/bin/devbox" warm "$@" >"$out" 2>&1 || echo "exit $?" >>"$out"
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
echo "pool"
# Fake boat, op, gh, ssh and t3. boat records every argv line to BOAT_LOG and
# answers from canned JSON. The fake box's setup completes on the second poll.
# DEVBOX_POLL_SCALE=0 makes devbox's own waits between polls instant.
mkdir -p "$TMP/pool/bin" "$TMP/pool/home/.config/devbox"
cat >"$TMP/pool/bin/boat" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${BOAT_LOG:?}"
args=("$@")
cmd=""
for a in "${args[@]}"; do case "$a" in --json|--no-update) ;; *) cmd=$a; break ;; esac; done
case "$cmd" in
  list)
    # The real CLI defaults to running boxes; retained stopped boxes need --all.
    case " $* " in
      *' --all '*) jq --arg id "$(cat "${BOAT_LOG}.deleted" 2>/dev/null || true)" '.sandboxes |= map(select(.id != $id))' "${BOAT_LIST:?}" ;;
      *) jq '.sandboxes |= map(select(.state != "stopped"))' "${BOAT_LIST:?}" ;;
    esac
    ;;
  usage) echo '{"seconds":7200,"dollars":0.14}' ;;
  new)
    if [ "${FAKE_CREATE_FAIL:-0}" = 1 ]; then echo '{"error":"fixture create rejected"}'; exit 24; fi
    # Interrupt devbox while it holds its credential temp dir, then linger.
    if [ "${FAKE_CREATE_INTERRUPT:-0}" = 1 ]; then kill -TERM "$PPID"; exec /bin/sleep 5; fi
    for ((i=0; i<${#args[@]}; i++)); do
      [ "${args[$i]}" != --setup-file ] || cp "${args[$((i+1))]}" "${BOAT_LOG}.setup"
      case "${args[$i]}" in .devbox-new/devbox=*) cp "${args[$i]#*=}" "${BOAT_LOG}.devbox" ;; esac
    done
    echo '{"sandbox":{"id":"bx_new00001","name":"x"}}'
    ;;
  info)
    if [ -n "${FAKE_INFO:-}" ]; then echo "$FAKE_INFO"; exit 0; fi
    if [ -n "${FAKE_STATE:-}" ]; then echo "{\"sandbox\":{\"state\":\"$FAKE_STATE\"}}"; exit 0; fi
    n=$(( $(grep -c '^--json --no-update info' "$BOAT_LOG") ))
    if grep -q '^stop ' "$BOAT_LOG"; then
      if [ "${FAKE_STOP_ERROR:-0}" = 1 ]; then echo '{"sandbox":{"state":"error"}}'
      elif [ "$n" -ge 2 ]; then echo '{"sandbox":{"state":"stopped"}}'
      else echo '{"sandbox":{"state":"stopping"}}'; fi
      exit 0
    fi
    if [ "${FAKE_HYDRATION_ERROR:-0}" = 1 ]; then
      echo '{"sandbox":{"state":"error","hydrated":false,"hydration":{"phase":"failed","percent":27}}}'
      exit 0
    fi
    if [ "${FAKE_SETUP_FAIL:-0}" = 1 ]; then
      echo true >"${BOAT_LOG}.hydrated"
      echo '{"sandbox":{"state":"idle","hydrated":true,"setupStatus":"failed","setupError":"test bootstrap failure"}}'
    else
      if [ "$n" -ge 2 ]; then
        echo true >"${BOAT_LOG}.hydrated"
        echo '{"sandbox":{"state":"idle","hydrated":true,"hydration":null,"setupStatus":"completed"}}'
      else
        echo false >"${BOAT_LOG}.hydrated"
        echo '{"sandbox":{"state":"idle","hydrated":false,"hydration":{"phase":"hydrating","percent":27,"entriesDone":267077,"entriesTotal":959051},"setupStatus":"running"}}'
      fi
    fi
    ;;
  exec)
    [ "$(cat "${BOAT_LOG}.hydrated")" = true ] || { echo 'release before hydration' >&2; exit 22; }
    if [ "${FAKE_RELEASE_FAIL:-0}" = 1 ]; then echo '{"success":false,"exitCode":1}'
    else echo '{"success":true,"exitCode":0}'; fi
    ;;
  stop|resume|snapshot) echo ok ;;
  api-key)
    case " $* " in
      *' create '*)
        if [ "${FAKE_KEY_FAIL:-0}" = 1 ]; then echo '{"error":"key rejected"}'; exit 29; fi
        echo '{"apiKey":{"id":"key_new0001"},"secret":"boat_FAKESECRET0001"}'
        ;;
      *' list '*) echo '{"apiKeys":[{"id":"key_scratch1","name":"devbox-scratch"},{"id":"key_phone001","name":"devbox-phone"}]}' ;;
      *) echo '{"ok":true}' ;;
    esac
    ;;
  delete)
    printf '%s\n' "${args[1]}" >"${BOAT_LOG}.deleted"
    [ "${FAKE_DELETE_FAIL:-0}" = 0 ] || exit 26
    echo ok
    ;;
  extend)
    if [ "${FAKE_EXTEND_FAIL:-0}" = 1 ]; then echo '{"error":"not signed in"}'; exit 1; fi
    echo '{"sandbox":{"id":"bx_self0001"}}'
    ;;
  ssh) case "${*: -1}" in
      *"devbox public") echo 'ssh-ed25519 QUJD fixture' ;;
      *"devbox install") exit 0 ;;
      *) echo "ssh: $*" ;;
    esac ;;
  *) echo "fake boat: $*" >&2; exit 1 ;;
esac
EOF
cat >"$TMP/pool/bin/op" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "read op://Employee/Tailscale API/credential") echo tskey-api-fixture ;;
  "read op://Employee/Claude Code subscription/credential") echo sk-ant-oat-fixture ;;
  "read op://Aomi Dev/Tailscale devbox auth key/credential")
    if [ "${REQUIRE_OP_FILE:-0}" = 1 ]; then
      [ "${OP_SERVICE_ACCOUNT_TOKEN:-}" = ops_HOSTTOKEN0002 ] || exit 27
      printf 'tailscale: service-account\n' >>"$POOL_OP_LOG"
    fi
    echo tskey-auth-FAKE1234-abcdef
    ;;
  "read op://Employee/box token/credential")
    if [ "${REQUIRE_OP_FILE:-0}" = 1 ]; then
      [ "${OP_SERVICE_ACCOUNT_TOKEN:-}" = desktop-unavailable ] || exit 28
      printf 'employee: caller-auth\n' >>"$POOL_OP_LOG"
    fi
    echo ops_FAKETOKEN0001
    ;;
  *) echo "fake op: $*" >&2; exit 1 ;;
esac
EOF
cat >"$TMP/pool/bin/uname" <<'EOF'
#!/usr/bin/env bash
if [ "${FAKE_UNAME_S:-}" = Darwin ] && [ "$*" = -s ]; then echo Darwin; else exec /usr/bin/uname "$@"; fi
EOF
cat >"$TMP/pool/bin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$*" = "auth token" ] && { echo gho_FAKEGH0001; exit 0; }
case "$*" in
  "api --paginate --slurp repos/CeciliaZ030/wallet-ledger/keys") echo '[[]]'; exit 0 ;;
  "api -X POST repos/CeciliaZ030/wallet-ledger/keys "*) exit 0 ;;
esac
echo "fake gh: $*" >&2; exit 1
EOF
cat >"$TMP/pool/bin/ssh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${SSH_LOG:?}"
if grep -q '^resume ' "$BOAT_LOG"; then
  [ "$(cat "${BOAT_LOG}.hydrated")" = true ] || exit 23
fi
case "${@: -1}" in
  *'systemctl --user start t3code.service'*) exit 0 ;;
esac
if [ "${EXEC_REMOTE:-0}" = 1 ]; then
  command="${@: -1}"
  # Isolate login-shell host configuration while executing the generated command.
  command="${command/#bash -lc /bash -c }"
  env -u DEVBOX_OP_TOKEN_FILE -u OP_SERVICE_ACCOUNT_TOKEN HOME="$REMOTE_HOME" bash -c "$command"
  exit $?
fi
case "$*" in
  *devbox*check-active*) [ "${FAKE_ACTIVE:-0}" = 0 ] || exit 33 ;;
  *pairing*create*) echo '{"id":"x","credential":"PAIRCODE1234"}' ;;
  *boat*--no-update*--json*info*)
    [ "${FAKE_BOX_SIGNED_OUT:-0}" = 0 ] || exit 32
    ;;
  *login*--key-stdin*)
    cat >"${SSH_LOG}.stdin"
    [ "${FAKE_KEY_INSTALL_FAIL:-0}" = 0 ] || exit 30
    ;;
  *aomi-dev*status*origins.portal*)
    [ "${FAKE_PORTAL+set}" = set ] && printf '%s\n' "$FAKE_PORTAL" || echo 'http://localhost:8078'
    ;;
  *devbox*handoff*)
    [ "${FAKE_HANDOFF_FAIL:-0}" = 0 ] || { echo 'handoff exploded'; exit 31; }
    printf '%s\n' "${FAKE_HANDOFF:-==> scanning /home/user/code}"
    ;;
esac
exit 0
EOF
cat >"$TMP/pool/bin/lsof" <<'EOF'
#!/usr/bin/env bash
printf 'lsof %s\n' "$*" >>"$T3_LOG"
exit "${FAKE_DESKTOP_EXIT:-0}"
EOF
cat >"$TMP/pool/bin/t3" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${T3_LOG:?}"
case "$*" in
  'environment list --json') echo '[{"environmentId":"env_scratch1","label":"scratch","urls":["http://scratch.ratfish-drum.ts.net:3773"]},{"environmentId":"env_other001","label":"other","urls":["http://other.ratfish-drum.ts.net:3773"]}]' ;;
esac
EOF
# On a Mac, new pairs the T3 desktop app through open(1). The real one would
# hand the app a pairing link for a fixture box that does not exist.
cat >"$TMP/pool/bin/open" <<'EOF'
#!/usr/bin/env bash
printf 'open %s\n' "$*" >>"${T3_LOG:?}"
EOF
# Activity probes for devbox idle: each reports what its FAKE_ variable says.
cat >"$TMP/pool/bin/ss" <<'EOF'
#!/usr/bin/env bash
[ "${FAKE_T3_CONN:-0}" = 0 ] || echo '0 0 127.0.0.1:3773 127.0.0.1:51842'
EOF
cat >"$TMP/pool/bin/pgrep" <<'EOF'
#!/usr/bin/env bash
[ "${FAKE_SSH:-0}" = 1 ]
EOF
cat >"$TMP/pool/bin/curl" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n' "$*" >>"${BOAT_LOG}.tailscale"
if [ "${FAKE_TS_FAIL:-0}" = 1 ]; then printf '{}\n403'; exit 0; fi
case "$*" in
  *DELETE*) if [ "${FAKE_TS_DELETE_FAIL:-0}" = 1 ]; then printf '{}\n503'; exit 0; fi; touch "${BOAT_LOG}.ts-deleted"; printf '{}\n200' ;;
  *)
    if [ -e "${BOAT_LOG}.ts-deleted" ]; then printf '{"devices":[]}\n200'
    else printf '{"devices":[{"id":"ts-scratch","name":"scratch.ratfish-drum.ts.net"}]}\n200'; fi ;;
esac
EOF
mkdir -p "$TMP/pool/home/.codex"
printf '{"auth_mode":"chatgpt","tokens":{"access_token":"fixture"}}\n' >"$TMP/pool/home/.codex/auth.json"
chmod +x "$TMP/pool/bin/"*
cat >"$TMP/pool/list.json" <<'EOF'
{"sandboxes":[
 {"id":"bx_devbox000","name":"devbox","state":"idle","type":"large"},
 {"id":"bx_slot10000","name":"devbox-1","state":"stopped","type":"large"},
 {"id":"bx_other0000","name":"scratch","state":"idle","type":"small"}
]}
EOF
printf 'devbox-1 old-feature\n' >"$TMP/pool/home/.config/devbox/slots"
printf 'OP_SERVICE_ACCOUNT_TOKEN=ops_HOSTTOKEN0002\n' >"$TMP/pool/home/.config/devbox/op.env"
chmod 600 "$TMP/pool/home/.config/devbox/op.env"
export BOAT_LOG="$TMP/pool/boat.log" BOAT_LIST="$TMP/pool/list.json" SSH_LOG="$TMP/pool/ssh.log" T3_LOG="$TMP/pool/t3.log"
pool() { # pool <out> <args...>
  local out="$1"
  shift
  : >"$BOAT_LOG"; : >"$SSH_LOG"; : >"$T3_LOG"
  rm -f "${BOAT_LOG}.hydrated" "${BOAT_LOG}.deleted" "${BOAT_LOG}.ts-deleted" "${BOAT_LOG}.tailscale"
  HOME="$TMP/pool/home" PATH="$TMP/pool/bin:$PATH" DEVBOX_CONFIG=/nonexistent DEVBOX_OP_TOKEN_FILE="$TMP/pool/home/.config/devbox/op.env" \
    DEVBOX_POLL_SCALE=0 "$REPO/bin/devbox" "$@" >"$out" 2>&1 || echo "exit $?" >>"$out"
}

pool "$TMP/list.out" list
expect "pool inventory includes stopped boxes explicitly" '^--json --no-update list --all$' "$BOAT_LOG"
expect "list maps an older devbox-N box to its feature" "^devbox-1 *bx_slot10000 *stopped *large *2.0 *0.14  old-feature" "$TMP/list.out"
expect "list shows the original VM" "^devbox *bx_devbox000 *idle .* -$" "$TMP/list.out"
expect "list shows every box, feature-named ones included" "^scratch *bx_other0000 *idle *small .* -$" "$TMP/list.out"

pool "$TMP/stop.out" stop old-feature
expect "feature lookup includes stopped boxes explicitly" '^--json --no-update list --all$' "$BOAT_LOG"
expect "stop resolves a feature to its box id" "^stop bx_slot10000 --yes" "$BOAT_LOG"
expect "stop waits for asynchronous stopped state" '^--json --no-update info bx_slot10000$' "$BOAT_LOG"
expect "stop reports completed state only after polling" 'devbox-1 stopped' "$TMP/stop.out"
if [ "$(grep -c '^--json --no-update info bx_slot10000$' "$BOAT_LOG")" -ge 2 ]; then pass "stop waits beyond stopping response"; else fail "stop waits beyond stopping response"; fi
expect "stop brings the stack down first" "aomi-dev.*down.*vm" "$SSH_LOG"
pool "$TMP/stop-devbox.out" stop devbox
expect "stop refuses the original VM" "'devbox' is the original VM" "$TMP/stop-devbox.out"
pool "$TMP/stop-none.out" stop nothing-here
expect "stop fails on an unknown feature" "no box for 'nothing-here'" "$TMP/stop-none.out"
FAKE_STOP_ERROR=1 pool "$TMP/stop-error.out" stop old-feature
expect "stop fails on terminal Boat error" '^exit 1' "$TMP/stop-error.out"
expect_not "failed stop never announces stopped" 'devbox-1 stopped' "$TMP/stop-error.out"

pool "$TMP/resume.out" resume old-feature
expect "resume can find a retained stopped feature" '^--json --no-update list --all$' "$BOAT_LOG"
expect "resume calls boat" "^resume bx_slot10000" "$BOAT_LOG"
expect "resume waits for parent-observed hydration" 'hydration: hydrating (27%)' "$TMP/resume.out"
if [ "$(grep -c '^--json --no-update info bx_slot10000$' "$BOAT_LOG")" -ge 2 ]; then pass "resume polls until hydrated"; else fail "resume polls until hydrated"; fi
expect "resume primes before startup then warms and verifies" "devbox.*prime.*vm.*aomi-dev.*up.*vm.*--no-build.*--no-verify.*devbox.*warm.*https://devbox-1.ratfish-drum.ts.net:3443.*aomi-dev.*verify.*vm" "$SSH_LOG"
expect "resume installs the idle timer" 'devbox.*idle.*--install' "$SSH_LOG"
expect_not "resume leaves a working box key alone" 'api-key create' "$BOAT_LOG"
if [ "$(uname)" = Darwin ]; then
  expect "resume waits for the desktop socket" 'lsof .*T3 Code .*devbox-1.ratfish-drum.ts.net:3773 .*ESTABLISHED' "$T3_LOG"
  FAKE_DESKTOP_EXIT=1 pool "$TMP/resume-disconnected.out" resume old-feature
  expect "resume reports desktop reconnect failure" 'T3 desktop did not reconnect' "$TMP/resume-disconnected.out"
  expect_not "disconnected resume cannot report ready" 'ready in T3' "$TMP/resume-disconnected.out"
fi
FAKE_BOX_SIGNED_OUT=1 pool "$TMP/resume-nokey.out" resume old-feature
expect "resume gives a box without a key its own key" '^--json --no-update api-key create devbox-devbox-1 --sandbox bx_slot10000 --actions sandbox.read,sandbox.update --ttl never$' "$BOAT_LOG"
expect "resume reports the new key" 'devbox-1 can extend its own lifetime' "$TMP/resume-nokey.out"
pool "$TMP/resume-id.out" resume bx_slot10000
expect "id lookup includes stopped boxes explicitly" '^--json --no-update list --all$' "$BOAT_LOG"
expect "resuming a stopped box id resolves its tailnet name" 'user@devbox-1.ratfish-drum.ts.net' "$SSH_LOG"
expect "resuming a stopped box id reaches Boat" '^resume bx_slot10000$' "$BOAT_LOG"
FAKE_HYDRATION_ERROR=1 pool "$TMP/resume-hydration-error.out" resume old-feature
expect "resume rejects hydration failure" '^exit 1' "$TMP/resume-hydration-error.out"
expect_not "resume never connects to an unhydrated failed box" 'user@' "$SSH_LOG"

mkdir -p "$TMP/private-credential-temps"
TMPDIR="$TMP/private-credential-temps" pool "$TMP/new.out" new para-key
if [ -d "$TMP/private-credential-temps" ] && [ -z "$(ls -A "$TMP/private-credential-temps")" ]; then pass "successful new removes only its private credential temp"; else fail "successful new removes only its private credential temp"; fi
expect "name lookup sees stopped boxes explicitly" '^--json --no-update list --all$' "$BOAT_LOG"
expect "new names the box after the feature" "para-key for 'para-key'" "$TMP/new.out"
expect "new creates from the golden snapshot with the idle lifetime" "^--json --no-update new --from golden --no-env --type large --ttl 7200 --name para-key " "$BOAT_LOG"
expect "new gives the box a key limited to itself" '^--json --no-update api-key create devbox-para-key --sandbox bx_new00001 --actions sandbox.read,sandbox.update --ttl never$' "$BOAT_LOG"
expect "the box key reaches the box on stdin" '^boat_FAKESECRET0001$' "${SSH_LOG}.stdin"
expect "the box learns its own id for the idle timer" "DEVBOX_BOX_ID=bx_new00001" "$SSH_LOG"
expect_not "the box key is absent from SSH argv" 'boat_FAKESECRET0001' "$SSH_LOG"
expect_not "the box key is absent from output" 'boat_FAKESECRET0001' "$TMP/new.out"
expect "credentials go in as files" "--file .devbox-new/ts-authkey=" "$BOAT_LOG"
expect "the creating host's public SSH key goes in as a file" "--file .devbox-new/controller.pub=" "$BOAT_LOG"
expect "new injects the controller tool into an older image" "--file .devbox-new/devbox=" "$BOAT_LOG"
if [ "$(DEVBOX_CONFIG=/nonexistent "${BOAT_LOG}.devbox" --help 2>/dev/null | head -1)" = "$(DEVBOX_CONFIG=/nonexistent "$REPO/bin/devbox" --help | head -1)" ]; then
  pass "injected tool is one file that runs by itself"
else fail "injected tool is one file that runs by itself"; fi
expect_not "injected tool does not import from the checkout" "$REPO/src" "${BOAT_LOG}.devbox"
expect_not "no token value on boat argv" "tskey-auth-FAKE1234\|ops_HOSTTOKEN0002\|gho_FAKEGH0001" "$BOAT_LOG"
expect "new waits for setup" "^--json --no-update info bx_new00001" "$BOAT_LOG"
expect "new reports hydration progress" 'hydration: hydrating (27%)' "$TMP/new.out"
expect "new releases child only after successful hydration" '^--json --no-update exec bx_new00001 touch /home/user/.devbox-new/hydrated$' "$BOAT_LOG"
if [ "$(uname)" = Darwin ]; then expect "new pairs the desktop app through the fake open" '^open t3code://pair' "$T3_LOG"; fi
expect "new links the box through T3 LAN listener" "^environment link http://para-key.ratfish-drum.ts.net:3773 --pairing-code PAIRCODE1234 --access full-access" "$T3_LOG"
expect_not "new writes no slot" "para-key" "$TMP/pool/home/.config/devbox/slots"
expect "new points at devbox open and the fixed local address" "Portal:  after the stack, devbox open para-key, then http://localhost:8078" "$TMP/new.out"
expect "new says the stack is a separate step" "Stack:   not started; run devbox stack para-key" "$TMP/new.out"
expect_not "new setup does not plan the stack" 'aomi-dev plan' "${BOAT_LOG}.setup"
expect_not "new setup does not start the stack" 'aomi-dev up' "${BOAT_LOG}.setup"
expect "new setup marks the stack as not started" 'touch "$HOME/.config/devbox/stack-off"' "${BOAT_LOG}.setup"
: >"$SSH_LOG"
pool "$TMP/stack.out" stack old-feature
expect "stack keeps the Portal on the box's loopback at the fixed port" 'aomi-dev plan .*--expose local --port portal_edge=8078 --llm env vm' "$SSH_LOG"
expect "stack warms the fixed local address" 'devbox warm .*http://localhost:8078' "$SSH_LOG"
expect "stack primes, starts, warms and verifies in order" "devbox.*prime.*vm.*aomi-dev.*up.*vm.*--no-verify.*devbox.*warm.*aomi-dev.*verify.*vm" "$SSH_LOG"
expect "stack clears the not-started marker" 'rm -f .*stack-off' "$SSH_LOG"
expect "stack reports ready" 'devbox-1 stack ready' "$TMP/stack.out"
pool "$TMP/stack-devbox.out" stack devbox
expect "stack refuses the original VM" "'devbox' is the original VM" "$TMP/stack-devbox.out"
pool "$TMP/stack-here.out" stack
expect "stack off a feature box asks for a name" "name one: devbox stack <feature>" "$TMP/stack-here.out"
DEVBOX_EXPOSE=tailscale pool "$TMP/new-tailnet.out" new tailnet-box
expect "tailscale exposure still publishes the box address" "Portal:  after the stack, https://tailnet-box.ratfish-drum.ts.net:3443" "$TMP/new-tailnet.out"
DEVBOX_EXPOSE=tailscale pool "$TMP/stack-tailnet.out" stack old-feature
expect "tailscale exposure plans the HTTPS port" 'aomi-dev plan .*--expose tailscale --port https=3443 --llm env vm' "$SSH_LOG"
DEVBOX_EXPOSE=wide pool "$TMP/new-badexpose.out" new bad-expose
expect "an unknown exposure is rejected" "DEVBOX_EXPOSE must be local or tailscale" "$TMP/new-badexpose.out"
expect_not "an unknown exposure creates nothing" '^--json --no-update new ' "$BOAT_LOG"
TMPDIR="$TMP/private-credential-temps" pool "$TMP/new.out" new para-key
expect "generated setup installs the idle timer after joining" '^devbox idle --install$' "${BOAT_LOG}.setup"
expect "generated setup repairs the golden devbox checkout's remote" 'remote set-url origin https://github.com/CeciliaZ030/devbox$' "${BOAT_LOG}.setup"
FAKE_KEY_FAIL=1 pool "$TMP/new-nokey.out" new no-key
expect "a box without a key fails readiness" "no-key has no working idle key" "$TMP/new-nokey.out"
expect_not "a box without a key never reports ready" "no-key ready in T3" "$TMP/new-nokey.out"
# Execute the generated setup under another home, as when a Mac launches Linux.
cp "${BOAT_LOG}.setup" "$TMP/new-setup.sh"
mkdir -p "$TMP/remote/bin" "$TMP/remote/.config/devbox" "$TMP/remote/repos/backend" "$TMP/remote/repos/frontend"
printf 'DEVBOX_PRODUCT_MONO_DIR=%s\nDEVBOX_FRONTEND_DIR=%s\n' "$TMP/remote/repos/backend" "$TMP/remote/repos/frontend" >"$TMP/remote/.config/devbox/env"
cat >"$TMP/remote/bin/devbox" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = join ]; then
  grep -q '^sudo: install ' "$REMOTE_LOG" || exit 98
  printf 'join\n' >>"$REMOTE_LOG"
  printf 'OP_SERVICE_ACCOUNT_TOKEN=fixture-child-op-token\n' >"$HOME/.config/devbox/op.env"
fi
if [ "$1" = warm ]; then
  printf 'warm: %s\n' "$*" >>"$REMOTE_LOG"
  grep -q '^up-complete$' "$REMOTE_LOG" || exit 93
  [ "${FAIL_REMOTE_WARM:-0}" = 0 ] || exit 94
  printf 'warm-complete\n' >>"$REMOTE_LOG"
fi
if [ "$1" = prime ]; then
  if [ "${LEGACY_REMOTE_CLI:-0}" = 1 ]; then grep -q '^controller-refreshed$' "$REMOTE_LOG" || exit 127; fi
  [ "${FAIL_REMOTE_PRIME:-0}" = 0 ] || exit 110
  printf 'prime-complete\n' >>"$REMOTE_LOG"
fi
EOF
cat >"$TMP/remote/bin/git" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$REMOTE_LOG"
EOF
cat >"$TMP/remote/bin/sudo" <<'EOF'
#!/usr/bin/env bash
printf 'sudo: %s\n' "$*" >>"$REMOTE_LOG"
if [ "$*" = 'install -m0755 /dev/stdin /usr/local/bin/devbox' ]; then
  cat >"$HOME/refreshed-devbox"
  grep -q 'devbox prime' "$HOME/refreshed-devbox" || exit 112
  printf 'controller-refreshed\n' >>"$REMOTE_LOG"
  exit 0
fi
[ "$1" = install ] && [ "$2" = -m0755 ] && [ -f "$3" ] && [ "$4" = /usr/local/bin/devbox ] || exit 99
[ "${FAIL_REMOTE_INSTALL:-0}" = 0 ] || exit 100
# Deliberately do not execute install: the test must never write /usr/local/bin.
EOF
cat >"$TMP/remote/bin/aomi-dev" <<'EOF'
#!/usr/bin/env bash
[ "${OP_SERVICE_ACCOUNT_TOKEN:-}" = fixture-child-op-token ] || exit 107
[ "$1" != plan ] || grep -q '^aomi-install:' "$REMOTE_LOG" || exit 101
printf '%s %s\n' "$PWD" "$*" >>"$REMOTE_LOG"
if [ "$1" = up ]; then
  grep -q '^prime-complete$' "$REMOTE_LOG" || exit 111
  case "$*" in *--no-verify*) ;; *) exit 104 ;; esac
  sleep 0.1
  printf 'up-complete\n' >>"$REMOTE_LOG"
  [ "${FAIL_REMOTE_UP:-0}" = 0 ] || exit 95
fi
if [ "$1" = verify ]; then
  grep -q '^warm-complete$' "$REMOTE_LOG" || exit 105
  [ "${FAIL_REMOTE_VERIFY:-0}" = 0 ] || exit 106
  printf 'verify-complete\n' >>"$REMOTE_LOG"
fi
EOF
cat >"$TMP/remote/bin/python3" <<'EOF'
#!/usr/bin/env bash
# Only emulate this known installer; never execute an arbitrary Python path.
[ "$#" = 1 ] && [ "$1" = "$HOME/repos/backend/.agents/skills/aomi-workflow/scripts/install" ] || exit 102
printf 'aomi-install: %s\n' "$1" >>"$REMOTE_LOG"
[ "${FAIL_REMOTE_AOMI_INSTALL:-0}" = 0 ] || exit 103
EOF
cat >"$TMP/remote/bin/sleep" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = 5 ] && [ "${RELEASE_HYDRATION_MARKER:-0}" = 1 ]; then
  grep -q '^sudo: install ' "$REMOTE_LOG" || exit 108
  ! grep -q '^join$\|^-C .* fetch\| plan ' "$REMOTE_LOG" || exit 109
  printf 'parent-released-hydration\n' >>"$REMOTE_LOG"
  touch "$HOME/.devbox-new/hydrated"
  exit 0
fi
exec /bin/sleep "$@"
EOF
chmod +x "$TMP/remote/bin/"*
mkdir -p "$TMP/remote/.devbox-new"
cp "${BOAT_LOG}.devbox" "$TMP/remote/.devbox-new/devbox"
touch "$TMP/remote/.devbox-new/hydrated"
HOME="$TMP/remote" PATH="$TMP/remote/bin:$PATH" REMOTE_LOG="$TMP/remote.log" bash "$TMP/new-setup.sh" || fail "generated setup executes on the remote host"
expect "generated setup installs the uploaded tool before joining" "^sudo: install -m0755 $TMP/remote/.devbox-new/devbox /usr/local/bin/devbox$" "$TMP/remote.log"
expect "generated setup checks out remote backend path" "^-C $TMP/remote/repos/backend fetch" "$TMP/remote.log"
expect "generated setup refreshes aomi-dev before planning" "^aomi-install: $TMP/remote/repos/backend/.agents/skills/aomi-workflow/scripts/install$" "$TMP/remote.log"
expect_not "generated setup leaves the stack to devbox stack" ' up vm\| plan \|^prime-complete$' "$TMP/remote.log"
if [ -f "$TMP/remote/.config/devbox/stack-off" ]; then pass "generated setup marks the stack as not started"; else fail "generated setup marks the stack as not started"; fi
expect "generated setup completes" '=== new setup done' "$TMP/remote/.devbox-new/setup.log"
expect_not "generated setup does not use caller home" "$TMP/pool/home" "$TMP/new-setup.sh"
: >"$TMP/remote.log"
rm "$TMP/remote/.devbox-new/hydrated"
HOME="$TMP/remote" PATH="$TMP/remote/bin:$PATH" REMOTE_LOG="$TMP/remote.log" RELEASE_HYDRATION_MARKER=1 bash "$TMP/new-setup.sh" || fail "child setup resumes after parent hydration release"
expect "child performs no heavy join or checkout before parent release" '^parent-released-hydration$' "$TMP/remote.log"
: >"$TMP/remote.log"
if HOME="$TMP/remote" PATH="$TMP/remote/bin:$PATH" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_INSTALL=1 bash "$TMP/new-setup.sh"; then
  fail "failed tool installation blocks join"
else pass "failed tool installation blocks join"; fi
expect_not "join never runs with a stale tool after install failure" '^join$' "$TMP/remote.log"
: >"$TMP/remote.log"
if HOME="$TMP/remote" PATH="$TMP/remote/bin:$PATH" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_AOMI_INSTALL=1 bash "$TMP/new-setup.sh"; then
  fail "failed aomi-dev refresh blocks startup"
else pass "failed aomi-dev refresh blocks startup"; fi
expect_not "plan never runs with stale aomi-dev after refresh failure" ' plan ' "$TMP/remote.log"
echo "aomi-install: installed by new" >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_PRIME=1 pool "$TMP/stack-prime-failed.out" stack old-feature
expect "stack propagates frontend prime failure" '^exit 110' "$TMP/stack-prime-failed.out"
expect_not "stack never starts full stack after failed prime" ' up vm' "$TMP/remote.log"
if [ -f "$TMP/remote/.config/devbox/stack-off" ]; then pass "failed stack keeps the not-started marker"; else fail "failed stack keeps the not-started marker"; fi
echo "aomi-install: installed by new" >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_WARM=1 pool "$TMP/stack-warm-failed.out" stack old-feature
expect "stack propagates browser warm failure" '^exit 94' "$TMP/stack-warm-failed.out"
expect_not "stack never verifies after failed warm" ' verify vm' "$TMP/remote.log"
echo "aomi-install: installed by new" >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_VERIFY=1 pool "$TMP/stack-verify-failed.out" stack old-feature
expect "stack propagates verification failure" '^exit 106' "$TMP/stack-verify-failed.out"
expect_not "failed stack verification never reports ready" 'stack ready' "$TMP/stack-verify-failed.out"
echo "aomi-install: installed by new" >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_UP=1 pool "$TMP/stack-up-failed.out" stack old-feature
expect "stack propagates stack startup failure" '^exit 95' "$TMP/stack-up-failed.out"
expect_not "stack does not warm before successful startup" "^warm:" "$TMP/remote.log"
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" pool "$TMP/resume-nostack.out" resume old-feature
expect "resume leaves a never-started stack alone" 'its stack is not started: devbox stack devbox-1' "$TMP/resume-nostack.out"
expect_not "resume does not start a never-started stack" ' up vm' "$TMP/remote.log"
echo "aomi-install: installed by new" >"$TMP/remote.log"
# Existing Linux boxes can carry reference paths from the old snapshot.
if [ "$(uname)" = Linux ]; then
  fixture_env="$TMP/remote/repos/backend/.env.dev"
  cat >"$fixture_env" <<'EOF'
NEXT_PUBLIC_PARA_API_KEY=op://Aomi Dev/Para Staging/public_api_key
NEXT_PUBLIC_PRIVY_APP_ID=op://Aomi Dev/Privy/app_id
PRIVY_APP_ID=custom-override
EOF
fi
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" pool "$TMP/stack-ok.out" stack old-feature
if [ "$(uname)" = Linux ]; then
  for key in NEXT_PUBLIC_PARA_API_KEY NEXT_PUBLIC_PRIVY_APP_ID; do
    grep -Fxq "$(grep "^$key=" "$REPO/secrets/env.dev.op.tpl")" "$fixture_env" || fail "stack migrates $key to the template reference"
  done
  expect "stack preserves explicit values" '^PRIVY_APP_ID=custom-override$' "$fixture_env"
fi
expect "stack runs on the box in order" '^verify-complete$' "$TMP/remote.log"
expect "stack plans from the backend checkout" "^$TMP/remote/repos/backend plan " "$TMP/remote.log"
if [ ! -f "$TMP/remote/.config/devbox/stack-off" ]; then pass "a started stack clears the not-started marker"; else fail "a started stack clears the not-started marker"; fi
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_WARM=1 pool "$TMP/resume-warm-failed.out" resume old-feature
expect "resume propagates browser warm failure" "^exit 94" "$TMP/resume-warm-failed.out"
expect_not "resume does not announce ready on warm failure" "ready:" "$TMP/resume-warm-failed.out"
expect_not "resume never verifies after failed warm" ' verify vm' "$TMP/remote.log"
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_VERIFY=1 pool "$TMP/resume-verify-failed.out" resume old-feature
expect "resume propagates verification failure" '^exit 106' "$TMP/resume-verify-failed.out"
expect_not "resume does not announce ready on verification failure" 'ready:' "$TMP/resume-verify-failed.out"
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" LEGACY_REMOTE_CLI=1 pool "$TMP/resume-ready.out" resume old-feature
expect "resume verifies only after successful browser warm" '^verify-complete$' "$TMP/remote.log"
expect "resume refreshes an older controller before prime" '^controller-refreshed$' "$TMP/remote.log"
expect "resume announces ready after verification" 'ready:' "$TMP/resume-ready.out"
expect_not "resume keeps the child token off SSH argv" 'fixture-child-op-token' "$SSH_LOG"
expect_not "resume keeps the child token out of output" 'fixture-child-op-token' "$TMP/resume-ready.out"
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_PRIME=1 pool "$TMP/resume-prime-failed.out" resume old-feature
expect "resume propagates frontend prime failure" '^exit 110' "$TMP/resume-prime-failed.out"
expect_not "resume never starts full stack after failed prime" ' up vm' "$TMP/remote.log"
expect_not "resume never announces ready after failed prime" 'ready:' "$TMP/resume-prime-failed.out"
mkdir -p "$TMP/remote/credentials"
mv "$TMP/remote/.config/devbox/op.env" "$TMP/remote/credentials/op.env"
printf 'DEVBOX_OP_TOKEN_FILE=%s\n' "$TMP/remote/credentials/op.env" >>"$TMP/remote/.config/devbox/env"
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" pool "$TMP/resume-custom-token.out" resume old-feature
expect "resume loads the box's configured token path" 'ready:' "$TMP/resume-custom-token.out"
mv "$TMP/remote/credentials/op.env" "$TMP/remote/credentials/op.saved"
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" pool "$TMP/resume-missing-token.out" resume old-feature
expect "missing child token blocks resume" '^exit 1' "$TMP/resume-missing-token.out"
expect_not "missing child token never announces ready" 'ready:' "$TMP/resume-missing-token.out"
expect_not "missing child token never starts the stack" ' up vm' "$TMP/remote.log"
mv "$TMP/remote/credentials/op.saved" "$TMP/remote/credentials/op.env"
: >"$TMP/remote.log"
PATH="$TMP/remote/bin:$PATH" EXEC_REMOTE=1 REMOTE_HOME="$TMP/remote" REMOTE_LOG="$TMP/remote.log" FAIL_REMOTE_UP=1 pool "$TMP/resume-up-failed.out" resume old-feature
expect "resume propagates stack startup failure" "^exit 95" "$TMP/resume-up-failed.out"
expect_not "resume does not warm after failed startup" "^warm:" "$TMP/remote.log"
expect_not "resume does not announce ready on startup failure" "ready:" "$TMP/resume-up-failed.out"
pool "$TMP/new-dup.out" new scratch
expect "new refuses a name that already has a box" "box 'scratch' already exists (bx_other0000" "$TMP/new-dup.out"
expect "a duplicate name points at resume" "devbox resume scratch" "$TMP/new-dup.out"
expect_not "a duplicate name creates nothing" '^--json --no-update new ' "$BOAT_LOG"
pool "$TMP/new-dup-legacy.out" new old-feature
expect "new refuses a feature held by a stopped older box" "already has box devbox-1" "$TMP/new-dup-legacy.out"
expect_not "a duplicate feature creates nothing" '^--json --no-update new ' "$BOAT_LOG"
pool "$TMP/new-bad.out" new "Bad Name"
expect "new rejects a bad feature name" "feature must be a short lowercase name" "$TMP/new-bad.out"
pool "$TMP/new-dot.out" new has.dot
expect "new rejects a name that is not one DNS label" "feature must be a short lowercase name" "$TMP/new-dot.out"
pool "$TMP/new-reserved.out" new devbox
expect "new refuses the original VM's name" "'devbox' is reserved" "$TMP/new-reserved.out"
# There is no pool size: six stopped boxes do not block a seventh.
jq '{sandboxes: [range(1; 7) | {id: ("bx_slot" + tostring), name: ("devbox-" + tostring), state: "stopped", type: "large"}]}' "$BOAT_LIST" >"$TMP/pool/full.json"
BOAT_LIST="$TMP/pool/full.json" pool "$TMP/new-full.out" new extra-feature
expect "six existing boxes do not block another" "extra-feature ready in T3" "$TMP/new-full.out"
TMPDIR="$TMP/private-credential-temps" FAKE_SETUP_FAIL=1 pool "$TMP/new-failed.out" new failed-setup
expect "nested setup failure is reported" "test bootstrap failure" "$TMP/new-failed.out"
expect "nested setup failure exits non-zero" "^exit 1" "$TMP/new-failed.out"
if [ -d "$TMP/private-credential-temps" ] && [ -z "$(ls -A "$TMP/private-credential-temps")" ]; then pass "failed new setup removes its private credential temp"; else fail "failed new setup removes its private credential temp"; fi
TMPDIR="$TMP/private-credential-temps" FAKE_CREATE_FAIL=1 pool "$TMP/new-create-error.out" new failed-create
expect "new create failure exits non-zero" '^exit 1' "$TMP/new-create-error.out"
if [ -d "$TMP/private-credential-temps" ] && [ -z "$(ls -A "$TMP/private-credential-temps")" ]; then pass "failed new create removes its private credential temp"; else fail "failed new create removes its private credential temp"; fi
TMPDIR="$TMP/private-credential-temps" FAKE_CREATE_INTERRUPT=1 pool "$TMP/new-interrupted.out" new interrupted
expect "an interrupted new exits with the signal's status" '^exit 143' "$TMP/new-interrupted.out"
if [ -d "$TMP/private-credential-temps" ] && [ -z "$(ls -A "$TMP/private-credential-temps")" ]; then pass "an interrupted new removes its private credential temp"; else fail "an interrupted new removes its private credential temp"; fi
FAKE_HYDRATION_ERROR=1 pool "$TMP/new-hydration-error.out" new failed-hydration
expect "new rejects hydration failure" '^exit 1' "$TMP/new-hydration-error.out"
expect_not "new never releases a box whose hydration failed" '^--json --no-update exec ' "$BOAT_LOG"
FAKE_RELEASE_FAIL=1 pool "$TMP/new-release-error.out" new failed-release
expect "new validates marker command exit status" 'hydration release command failed' "$TMP/new-release-error.out"
expect "failed marker release blocks readiness" '^exit 1' "$TMP/new-release-error.out"
expect_not "failed marker release never announces ready" 'ready for' "$TMP/new-release-error.out"

# open: forward the fixed local Portal port, or just print a tailnet address.
pool "$TMP/open.out" open scratch
expect "open forwards the box's Portal port to this machine" '^-N -o ExitOnForwardFailure=yes .*-L 127.0.0.1:8078:127.0.0.1:8078 user@scratch.ratfish-drum.ts.net$' "$SSH_LOG"
expect "open prints the fixed local address" 'scratch Portal: http://localhost:8078' "$TMP/open.out"
FAKE_PORTAL=https://devbox-1.ratfish-drum.ts.net:3443 pool "$TMP/open-tailnet.out" open old-feature
expect "open prints a tailnet Portal as is" 'Portal:  https://devbox-1.ratfish-drum.ts.net:3443' "$TMP/open-tailnet.out"
expect_not "a tailnet Portal is not forwarded" '^-N ' "$SSH_LOG"
FAKE_PORTAL= pool "$TMP/open-noplan.out" open scratch
expect "open explains a box with no Portal plan" 'has no saved Portal plan' "$TMP/open-noplan.out"

# done: push, check, ask, then delete.
pool "$TMP/done.out" done scratch --yes
expect "done pushes the box's work first" "devbox.*handoff" "$SSH_LOG"
expect "done removes the tailnet registration" "api/v2/device/ts-scratch" "${BOAT_LOG}.tailscale"
expect "done unlinks the box's T3 environment" '^environment unlink env_scratch1$' "$T3_LOG"
expect_not "done leaves other T3 environments linked" 'unlink env_other001' "$T3_LOG"
expect "done revokes the box's key" '^--json --no-update api-key revoke key_scratch1$' "$BOAT_LOG"
expect_not "done leaves other keys alone" 'revoke key_phone001' "$BOAT_LOG"
expect "done deletes the box" '^delete bx_other0000 --yes$' "$BOAT_LOG"
expect "done reports the deletion" 'scratch: VM, Boat key, Tailscale device and T3 environment removed' "$TMP/done.out"
expect_not "done leaves no tailnet-name warning" "Tailscale still lists 'scratch'" "$TMP/done.out"
FAKE_HANDOFF='  REPORT  /home/user/code/aomi: detached HEAD, 0 changed, 1 unpushed' pool "$TMP/done-unpushed.out" done scratch --yes
expect "done refuses while work is unpushed" 'still holds work that is not pushed' "$TMP/done-unpushed.out"
expect "done shows what is unpushed" 'detached HEAD, 0 changed, 1 unpushed' "$TMP/done-unpushed.out"
expect_not "unpushed work blocks the delete" '^delete ' "$BOAT_LOG"
expect_not "unpushed work keeps the key" 'api-key revoke' "$BOAT_LOG"
FAKE_HANDOFF_FAIL=1 pool "$TMP/done-handoff-failed.out" done scratch --yes
expect "a failed handoff blocks the delete" 'nothing was deleted' "$TMP/done-handoff-failed.out"
expect_not "a failed handoff deletes nothing" '^delete ' "$BOAT_LOG"
FAKE_STATE=stopped pool "$TMP/done-stopped.out" done old-feature --yes
expect "done refuses a stopped box it cannot check" 'devbox-1 is stopped, so its work cannot be checked' "$TMP/done-stopped.out"
expect_not "a stopped box is not deleted unchecked" '^delete ' "$BOAT_LOG"
FAKE_STATE=stopped pool "$TMP/done-force.out" done old-feature --yes --force
expect "--force deletes a stopped box" '^delete bx_slot10000 --yes$' "$BOAT_LOG"
expect_not "--force on a stopped box does not SSH into it" 'user@' "$SSH_LOG"
pool "$TMP/done-noconfirm.out" done scratch </dev/null
expect "done without a terminal needs --yes" 'rerun with --yes' "$TMP/done-noconfirm.out"
expect_not "an unconfirmed done deletes nothing" '^delete ' "$BOAT_LOG"
pool "$TMP/done-devbox.out" done devbox --yes
expect "done refuses the original VM" "'devbox' is the original VM" "$TMP/done-devbox.out"
expect_not "the original VM is never deleted" '^delete ' "$BOAT_LOG"
FAKE_DELETE_FAIL=1 pool "$TMP/done-delete-failed.out" done scratch --yes
expect "a failed delete is reported" 'boat delete failed' "$TMP/done-delete-failed.out"
expect_not "a failed delete never announces deletion" 'scratch: VM, Boat key, Tailscale device and T3 environment removed' "$TMP/done-delete-failed.out"

FAKE_ACTIVE=1 pool "$TMP/done-active.out" down scratch --yes --force
expect "even force refuses active work" 'active T3 work' "$TMP/done-active.out"
expect_not "active work blocks deletion" '^delete ' "$BOAT_LOG"
FAKE_ACTIVE=1 pool "$TMP/stop-active.out" stop scratch
expect_not "active work blocks stopping" '^stop ' "$BOAT_LOG"
FAKE_TS_DELETE_FAIL=1 pool "$TMP/down-partial.out" down scratch --yes
expect "partial cleanup reports retry command" 'Retry: devbox down scratch --yes' "$TMP/down-partial.out"
expect "tailnet deletion failure still revokes Boat key" 'api-key revoke key_scratch1' "$BOAT_LOG"
expect "tailnet deletion failure still unlinks T3" 'environment unlink env_scratch1' "$T3_LOG"
FAKE_TS_FAIL=1 pool "$TMP/done-ts-failed.out" down scratch --yes
expect "invalid cleanup access fails before deletion" 'Tailscale GET failed' "$TMP/done-ts-failed.out"
expect_not "invalid cleanup access preserves VM" '^delete ' "$BOAT_LOG"
pool "$TMP/down-absent.out" down already-gone --yes
expect_not "absent-box cleanup never deletes another box" '^delete ' "$BOAT_LOG"
expect "absent-box cleanup can be retried" 'already-gone: VM, Boat key' "$TMP/down-absent.out"

# idle: extend the box while it is in use, do nothing when it is not.
DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-quiet.out" idle
expect "idle reports no activity" 'no activity' "$TMP/idle-quiet.out"
expect_not "an unused box is not extended" ' extend ' "$BOAT_LOG"
FAKE_T3_CONN=1 DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-t3.out" idle
expect "a connected T3 client counts as in use" 'in use (t3)' "$TMP/idle-t3.out"
expect "a box in use is extended to the idle window" '^--json --no-update extend bx_self0001 --ttl 7200$' "$BOAT_LOG"
FAKE_SSH=1 DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-ssh.out" idle
expect "an SSH session counts as in use" 'in use (ssh)' "$TMP/idle-ssh.out"
mkdir -p "$TMP/pool/home/.t3/userdata/logs/provider"
touch "$TMP/pool/home/.t3/userdata/logs/provider/events.fixture.log"
DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-agent.out" idle
expect "a recent agent event counts as in use" 'in use (agent)' "$TMP/idle-agent.out"
touch -d '30 minutes ago' "$TMP/pool/home/.t3/userdata/logs/provider/events.fixture.log"
DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-agent-old.out" idle
expect "an old agent event does not count" 'no activity' "$TMP/idle-agent-old.out"
FAKE_T3_CONN=1 DEVBOX_IDLE_SIGNALS="agent ssh" DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-signals.out" idle
expect "a signal left out of DEVBOX_IDLE_SIGNALS is ignored" 'no activity' "$TMP/idle-signals.out"
FAKE_SSH=1 DEVBOX_IDLE_SECONDS=3600 DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-window.out" idle
expect "the idle window is configurable" '^--json --no-update extend bx_self0001 --ttl 3600$' "$BOAT_LOG"
FAKE_SSH=1 DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-dry.out" idle --dry-run
expect "a dry run reports activity" 'in use (ssh); dry run' "$TMP/idle-dry.out"
expect_not "a dry run extends nothing" ' extend ' "$BOAT_LOG"
FAKE_SSH=1 FAKE_EXTEND_FAIL=1 DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-failed.out" idle
expect "a failed extend exits non-zero" '^exit 1' "$TMP/idle-failed.out"
expect "a failed extend says why" 'boat extend failed: not signed in' "$TMP/idle-failed.out"
BOAT_ID= FAKE_SSH=1 pool "$TMP/idle-noid.out" idle
expect "idle needs the box id" 'no box id' "$TMP/idle-noid.out"
DEVBOX_IDLE_SIGNALS="t3 typo" DEVBOX_BOX_ID=bx_self0001 pool "$TMP/idle-badsignal.out" idle
expect "an unknown signal is rejected" "unknown idle signal 'typo'" "$TMP/idle-badsignal.out"

# A separate token ref for the box, read through op.
DEVBOX_OP_TOKEN_REF="op://Employee/box token/credential" pool "$TMP/new-ref.out" new other-thing
expect_not "the ref's token is not on boat argv" "ops_FAKETOKEN0001" "$BOAT_LOG"
expect "new with a token ref still creates the box" "^--json --no-update new --from golden" "$BOAT_LOG"

# On macOS, the Dev vault read must use the configured service account even
# when arbitrary token refs still use the caller's normal authentication.
FAKE_UNAME_S=Darwin REQUIRE_OP_FILE=1 POOL_OP_LOG="$TMP/pool/mac-op.log" OP_SERVICE_ACCOUNT_TOKEN=desktop-unavailable \
  DEVBOX_OP_TOKEN_REF="op://Employee/box token/credential" pool "$TMP/new-mac.out" new mac-service-account
expect "Darwin new reads Tailscale key with token file auth" '^tailscale: service-account$' "$TMP/pool/mac-op.log"
expect "Darwin arbitrary token ref retains caller auth" '^employee: caller-auth$' "$TMP/pool/mac-op.log"
expect "Darwin new creates the feature box without desktop auth" '^--json --no-update new --from golden' "$BOAT_LOG"
expect_not "Darwin credentials are absent from boat argv" 'ops_HOSTTOKEN0002\|ops_FAKETOKEN0001\|tskey-auth-FAKE1234\|gho_FAKEGH0001' "$BOAT_LOG"

TMPDIR="$TMP/private-credential-temps" pool "$TMP/golden.out" golden
if [ -d "$TMP/private-credential-temps" ] && [ -z "$(ls -A "$TMP/private-credential-temps")" ]; then pass "successful golden removes only its private credential temp"; else fail "successful golden removes only its private credential temp"; fi
expect "golden creates a no-env box" "^--json --no-update new --no-env --type large --ttl 10800 --name golden-build --file .devbox-golden/gh-token=" "$BOAT_LOG"
expect_not "golden keeps the gh token off argv" "gho_FAKEGH0001" "$BOAT_LOG"
expect "golden checks the box before saving" "^ssh bx_new00001 bash -lc \"~/code/devbox/bin/devbox doctor --golden\"" "$BOAT_LOG"
expect "golden saves the snapshot" "^snapshot bx_new00001 golden" "$BOAT_LOG"
expect "golden stops the build box" "^stop bx_new00001 --yes" "$BOAT_LOG"
TMPDIR="$TMP/private-credential-temps" FAKE_CREATE_FAIL=1 pool "$TMP/golden-create-error.out" golden
expect "golden create failure exits non-zero" '^exit 1' "$TMP/golden-create-error.out"
if [ -d "$TMP/private-credential-temps" ] && [ -z "$(ls -A "$TMP/private-credential-temps")" ]; then pass "failed golden removes its private credential temp"; else fail "failed golden removes its private credential temp"; fi
TMPDIR="$TMP/private-credential-temps" FAKE_CREATE_INTERRUPT=1 pool "$TMP/golden-interrupted.out" golden
expect "an interrupted golden exits with the signal's status" '^exit 143' "$TMP/golden-interrupted.out"
if [ -d "$TMP/private-credential-temps" ] && [ -z "$(ls -A "$TMP/private-credential-temps")" ]; then pass "an interrupted golden removes its private credential temp"; else fail "an interrupted golden removes its private credential temp"; fi
pool "$TMP/golden-warm.out" golden --warm
cp "${BOAT_LOG}.setup" "$TMP/golden-setup.sh"
mkdir -p "$TMP/build-home/.devbox-golden" "$TMP/build-home/code/devbox/.git" "$TMP/build-home/code/devbox/bin" "$TMP/build-home/code/product-mono" "$TMP/build-home/bin"
: >"$TMP/build-home/.devbox-golden/warm"
: >"$TMP/build-home/.devbox-golden/gh-token"
printf 'reference-only\n' >"$TMP/build-home/code/product-mono/.env.dev"
cat >"$TMP/build-home/code/devbox/bin/devbox" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"$TMP/build-home/bin/aomi-dev" <<'EOF'
#!/usr/bin/env bash
[ ! -e "$HOME/code/product-mono/.env.dev" ] || exit 91
printf '%s\n' "$*" >>"$WARM_BUILD_LOG"
[ "${FAIL_WARM_BUILD:-0}" = 0 ] || exit 92
EOF
chmod +x "$TMP/build-home/code/devbox/bin/devbox" "$TMP/build-home/bin/aomi-dev"
HOME="$TMP/build-home" PATH="$TMP/build-home/bin:$PATH" WARM_BUILD_LOG="$TMP/build-warm.log" bash "$TMP/golden-setup.sh" || fail "golden warm build succeeds"
expect "golden warm builds managed Rust service packages" "^cargo build -p backend -p api-server -p manager -p payment -p commit-service --bins$" "$TMP/build-warm.log"
expect "golden warm builds Portal without starting runtime" "^exec --repo frontend -- pnpm --filter portal build$" "$TMP/build-warm.log"
if [ "$(cat "$TMP/build-home/code/product-mono/.env.dev")" = reference-only ]; then pass "golden warm restores runtime references"; else fail "golden warm restores runtime references"; fi
if HOME="$TMP/build-home" PATH="$TMP/build-home/bin:$PATH" WARM_BUILD_LOG="$TMP/build-warm.log" FAIL_WARM_BUILD=1 bash "$TMP/golden-setup.sh"; then
  fail "golden warm propagates build failure"
else pass "golden warm propagates build failure"; fi
if [ "$(cat "$TMP/build-home/code/product-mono/.env.dev")" = reference-only ]; then pass "failed golden warm restores runtime references"; else fail "failed golden warm restores runtime references"; fi

echo
echo "golden credential scan"
# Run the actual golden doctor against a cloned source tree. Stubs only
# isolate host services; the recursive credential scan is the production one.
mkdir -p "$TMP/golden/code/devbox" "$TMP/golden/code/product-mono/.git" "$TMP/golden/code/aomi/.git" "$TMP/golden/bin"
cp -R "$REPO/bin" "$REPO/src" "$REPO/tests" "$TMP/golden/code/devbox/"
printf 'ops_copy_and_modify_an_ordinary_identifier\n' >"$TMP/golden/code/example.rs"
cat >"$TMP/golden/bin/gh" <<'EOF'
#!/usr/bin/env bash
[ ! -s "$GH_CONFIG_DIR/hosts.yml" ]
exit $((1 - $?))
EOF
printf '#!/bin/sh\necho "{\"BackendState\":\"NeedsLogin\"}"\n' >"$TMP/golden/bin/tailscale"
printf '#!/bin/sh\nexit 0\n' >"$TMP/golden/bin/aomi-dev"
cp "$TMP/golden/bin/aomi-dev" "$TMP/golden/bin/google-chrome"
cp "$TMP/golden/bin/aomi-dev" "$TMP/golden/bin/systemctl"
chmod +x "$TMP/golden/bin/"*
golden_doctor() {
  HOME="$TMP/golden" PATH="$TMP/golden/bin:$PATH" DEVBOX_CONFIG=/nonexistent "$REPO/bin/devbox" doctor --golden >"$1" 2>&1 || true
}
golden_doctor "$TMP/doctor-clean.out"
expect "golden scan accepts its own source and fixtures" "ok    no token-shaped strings" "$TMP/doctor-clean.out"
printf 'ops_%0800d\n' 1 >"$TMP/golden/leaked-token"
golden_doctor "$TMP/doctor-leak.out"
expect "golden scan rejects a full token" "FAIL  token-shaped strings" "$TMP/doctor-leak.out"
mkdir -p "$TMP/golden/.config/gh"
printf 'fixture login\n' >"$TMP/golden/.config/gh/hosts.yml"
golden_doctor "$TMP/doctor-gh.out"
expect "golden doctor rejects default gh credentials" "FAIL  no default gh login" "$TMP/doctor-gh.out"
mkdir -p "$TMP/golden/.codex"
printf '{"fixture":"saved-auth"}\n' >"$TMP/golden/.codex/auth.json"
golden_doctor "$TMP/doctor-codex.out"
expect "golden doctor rejects Codex auth" "FAIL  no Codex auth file" "$TMP/doctor-codex.out"
mkdir -p "$TMP/golden/.local/state/devbox/ssh-host-keys"
golden_doctor "$TMP/doctor-hostkey.out"
expect "golden doctor rejects saved SSH host identity" "FAIL  no saved SSH host identity" "$TMP/doctor-hostkey.out"

echo
echo "child agent authentication"
mkdir -p "$TMP/join/home" "$TMP/join/bin"
export JOIN_AUTH_LOG="$TMP/join/auth.log"
export JOIN_SYSTEM_LOG="$TMP/join/system.log"
cat >"$TMP/join/bin/op" <<'EOF'
#!/usr/bin/env bash
printf 'op: %s\n' "$*" >>"$JOIN_AUTH_LOG"
[ "${FAIL_AGENT_KEY:-0}" = 0 ] || exit 17
[ "$OP_SERVICE_ACCOUNT_TOKEN" = fixture-op ] || exit 18
[ "$*" = 'read op://Aomi Dev/OpenAI/credential' ] || exit 19
printf 'sk-fixture-agent-key\n'
EOF
cat >"$TMP/join/bin/codex" <<'EOF'
#!/usr/bin/env bash
printf 'codex: %s\n' "$*" >>"$JOIN_AUTH_LOG"
case "$*" in
  'login status') test -s "$CODEX_HOME/auth.json" ;;
  'login --with-api-key')
    key=$(cat)
    # Deliberately echo the fixture: the caller must suppress CLI output.
    printf 'received %s\n' "$key"
    [ "$key" = sk-fixture-agent-key ] || exit 20
    printf '%s\n' "$key" >"$CODEX_HOME/auth.json"
    ;;
  *) exit 21 ;;
esac
EOF
cat >"$TMP/join/bin/claude" <<'EOF'
#!/bin/sh
[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] || exit 1
echo '{"loggedIn":true,"authMethod":"oauth_token"}'
EOF
printf '#!/bin/sh\nexit 0\n' >"$TMP/join/bin/gh"
cat >"$TMP/join/bin/sudo" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$JOIN_SYSTEM_LOG"
case "$*" in
  "rm -rf $HOME/.local/state/devbox/ssh-host-keys") rm -rf "$HOME/.local/state/devbox/ssh-host-keys" ;;
  'ssh-keygen -A')
    [ "${FAIL_HOST_KEYS:-0}" = 0 ] || exit 96
    printf 'new child identity\n' >"$HOME/generated-host-key"
    ;;
  'systemctl restart devbox-boot.service')
    [ -s "$HOME/generated-host-key" ] || exit 97
    mkdir -p "$HOME/.local/state/devbox/ssh-host-keys"
    cp "$HOME/generated-host-key" "$HOME/.local/state/devbox/ssh-host-keys/ssh_host_ed25519_key"
    ;;
esac
EOF
cat >"$TMP/join/bin/t3" <<'EOF'
#!/usr/bin/env python3
import json, os, pathlib
settings = pathlib.Path(os.environ.get("T3CODE_HOME", str(pathlib.Path.home() / ".t3"))) / "userdata/settings.json"
assert json.loads(settings.read_text())["linkedEnvironmentsEnabled"] is True
EOF
cp "$TMP/join/bin/gh" "$TMP/join/bin/systemctl"
printf '#!/bin/sh\nexit 1\n' >"$TMP/join/bin/tailscale"
chmod +x "$TMP/join/bin/"*
seed_join() {
  mkdir -p "$TMP/join/home/.devbox-new"
  printf 'devbox-3\n' >"$TMP/join/home/.devbox-new/name"
  printf 'OP_SERVICE_ACCOUNT_TOKEN=fixture-op\n' >"$TMP/join/home/.devbox-new/op.env"
  printf 'fixture-gh\n' >"$TMP/join/home/.devbox-new/gh-token"
  printf 'fixture-ts\n' >"$TMP/join/home/.devbox-new/ts-authkey"
  printf '{"auth_mode":"chatgpt","tokens":{"access_token":"fixture"}}\n' >"$TMP/join/home/.devbox-new/codex-auth.json"
  printf 'sk-ant-oat-fixture\n' >"$TMP/join/home/.devbox-new/claude-token"
}
mkdir -p "$TMP/join/home/.t3/userdata"
printf '{"fixture":"preserved","linkedEnvironmentsEnabled":false}\n' >"$TMP/join/home/.t3/userdata/settings.json"
join_box() {
  HOME="$TMP/join/home" CODEX_HOME="$TMP/join/home/.codex" T3CODE_HOME="$TMP/join/home/.t3" PATH="$TMP/join/bin:$PATH" DEVBOX_CONFIG=/nonexistent \
    "$REPO/bin/devbox" "$@"
}
seed_join
mkdir -p "$TMP/join/home/.local/state/devbox/ssh-host-keys"
printf 'inherited golden identity\n' >"$TMP/join/home/.local/state/devbox/ssh-host-keys/ssh_host_ed25519_key"
printf 'ssh-ed25519 AAAAFIXTUREKEY controller\n' >"$TMP/join/home/.devbox-new/controller.pub"
if join_box join >"$TMP/join-first.out" 2>&1; then pass "child join authenticates Codex"; else fail "child join authenticates Codex"; fi
expect "join trusts the creating host's SSH key" '^ssh-ed25519 AAAAFIXTUREKEY controller$' "$TMP/join/home/.ssh/authorized_keys"
if [ "$(stat -c '%a' "$TMP/join/home/.ssh/authorized_keys")" = 600 ]; then pass "authorized_keys stays private"; else fail "authorized_keys stays private"; fi
seed_join
printf 'ssh-ed25519 AAAAFIXTUREKEY controller\n' >"$TMP/join/home/.devbox-new/controller.pub"
join_box join >"$TMP/join-key-again.out" 2>&1 || fail "second join with the same key succeeds"
if [ "$(grep -c AAAAFIXTUREKEY "$TMP/join/home/.ssh/authorized_keys")" = 1 ]; then pass "a repeated join does not duplicate the key"; else fail "a repeated join does not duplicate the key"; fi
if python3 - "$TMP/join/home/.t3/userdata/settings.json" <<'PY'
import json, sys
settings = json.load(open(sys.argv[1]))
assert settings["fixture"] == "preserved"
assert settings["linkedEnvironmentsEnabled"] is True
PY
then pass "child enables peer links before T3 starts and preserves settings"; else fail "child enables peer links before T3 starts and preserves settings"; fi
if python3 - "$JOIN_SYSTEM_LOG" "$TMP/join/home" <<'PY'
import pathlib, sys
lines = pathlib.Path(sys.argv[1]).read_text().splitlines()
home = sys.argv[2]
remove_cache = lines.index(f"rm -rf {home}/.local/state/devbox/ssh-host-keys")
remove_keys = next(i for i, line in enumerate(lines) if line.startswith("rm -f /etc/ssh/ssh_host_"))
generate = lines.index("ssh-keygen -A")
restart = lines.index("systemctl restart ssh")
persist = lines.index("systemctl restart devbox-boot.service")
enroll = next(i for i, line in enumerate(lines) if line.startswith("tailscale up "))
assert remove_cache < remove_keys < generate < restart < persist < enroll
assert pathlib.Path(home, ".local/state/devbox/ssh-host-keys/ssh_host_ed25519_key").read_text() == "new child identity\n"
PY
then pass "join replaces inherited identity before restarting SSH and persisting keys"; else fail "join replaces inherited identity before restarting SSH and persisting keys"; fi
if HOME="$TMP/join/home" bash -c '. "$HOME/.bashrc"; test "$CLAUDE_CODE_OAUTH_TOKEN" = sk-ant-oat-fixture'; then
  pass "interactive shell hook loads the Claude subscription"
else fail "interactive shell hook loads the Claude subscription"; fi
expect "Codex subscription status is checked" '^codex: login status$' "$JOIN_AUTH_LOG"
expect_not "agent key is absent from setup output" 'sk-fixture-agent-key' "$TMP/join-first.out"
expect_not "agent key is absent from command arguments" 'sk-fixture-agent-key' "$JOIN_AUTH_LOG"
if [ "$(stat -c '%a' "$TMP/join/home/.codex")" = 700 ] && [ "$(stat -c '%a' "$TMP/join/home/.codex/auth.json")" = 600 ]; then
  pass "Codex auth directory and file are private"
else fail "Codex auth directory and file are private"; fi
seed_join
: >"$JOIN_AUTH_LOG"
: >"$JOIN_SYSTEM_LOG"
join_box join >"$TMP/join-again.out" 2>&1 || fail "repeat join succeeds"
expect_not "repeat join preserves existing Codex auth" 'login --with-api-key\|^op:' "$JOIN_AUTH_LOG"
expect_not "repeat join preserves SSH identity for resume" 'ssh-keygen\|rm -rf.*ssh-host-keys' "$JOIN_SYSTEM_LOG"
rm "$TMP/join/home/.codex/auth.json"
seed_join
rm "$TMP/join/home/.devbox-new/codex-auth.json"
if join_box join >"$TMP/join-failed.out" 2>&1; then fail "missing agent credential blocks join"; else pass "missing agent credential blocks join"; fi
expect "failed key resolution has actionable error" 'Codex needs a ChatGPT subscription login' "$TMP/join-failed.out"
for secret in op.env gh-token ts-authkey codex-auth.json claude-token; do
  if [ ! -e "$TMP/join/home/.devbox-new/$secret" ]; then pass "failed join removes $secret"; else fail "failed join removes $secret"; fi
done
expect_not "failed key resolution prints no agent key" 'sk-fixture-agent-key' "$TMP/join-failed.out"
printf 'fixture-auth\n' >"$TMP/join/home/.codex/auth.json"
join_box scrub >"$TMP/join-scrub.out" 2>&1 || fail "scrub completes"
if [ ! -e "$TMP/join/home/.codex/auth.json" ]; then pass "scrub removes Codex auth before snapshot"; else fail "scrub removes Codex auth before snapshot"; fi
if [ ! -e "$TMP/join/home/.local/state/devbox/ssh-host-keys" ] && [ ! -e "$TMP/join/home/.config/devbox/ssh-identity-ready" ]; then
  pass "scrub removes persistent host keys and join marker"
else fail "scrub removes persistent host keys and join marker"; fi
seed_join
: >"$JOIN_SYSTEM_LOG"
if FAIL_HOST_KEYS=1 join_box join >"$TMP/join-hostkey-failed.out" 2>&1; then fail "host-key generation failure blocks join"; else pass "host-key generation failure blocks join"; fi
expect_not "failed host-key generation does not persist inherited keys" 'restart devbox-boot.service' "$JOIN_SYSTEM_LOG"
if [ ! -e "$TMP/join/home/.config/devbox/ssh-identity-ready" ]; then pass "failed host-key generation does not mark identity ready"; else fail "failed host-key generation does not mark identity ready"; fi
seed_join
cat >"$TMP/join/bin/tailscale" <<'EOF'
#!/bin/sh
[ "$1" = status ] && echo '{"Self":{"DNSName":"devbox-3-1.ratfish-drum.ts.net."}}'
exit 0
EOF
if join_box join >"$TMP/join-name-taken.out" 2>&1; then fail "a taken tailnet name blocks join"; else pass "a taken tailnet name blocks join"; fi
expect "a taken tailnet name says what to remove" "joined the tailnet as devbox-3-1.ratfish-drum.ts.net, not devbox-3.ratfish-drum.ts.net" "$TMP/join-name-taken.out"

echo
echo "vpn"
# Fake Tailscale API, ssh and tailscale CLI over the pool fakes. The API
# records each call. china-vpn joins the tailnet once boat has created it,
# advertising the exit routes, not yet approved.
mkdir -p "$TMP/vpn/bin"
export VPN_LOG="$TMP/vpn/calls.log"
cat >"$TMP/vpn/bin/curl" <<'EOF'
#!/usr/bin/env bash
config=$(cat)
url="${@: -1}"
method=GET
for ((i=1; i<=$#; i++)); do [ "${!i}" = --request ] && { j=$((i+1)); method=${!j}; }; done
body=$(printf '%s\n' "$config" | sed -n 's/^data-binary = //p')
printf '%s %s %s\n' "$method" "${url#https://api.tailscale.com/api/v2/}" "$body" >>"$VPN_LOG"
cv=''
if grep -q -- '--no-update new ' "$BOAT_LOG" || [ "${FAKE_TS_HAS_NODE:-0}" = 1 ]; then cv='{"id":"d-cv","name":"china-vpn.ratfish-drum.ts.net","keyExpiryDisabled":false},'; fi
case "$method $url" in
  "GET "*devices*)
    printf '{"devices":[%s{"id":"d-box","name":"devbox.ratfish-drum.ts.net","keyExpiryDisabled":false},{"id":"d-mac","name":"cecilias-macbook-neo.ratfish-drum.ts.net","keyExpiryDisabled":false,"expires":"2027-05-09T13:07:51Z"},{"id":"d-phone","name":"iphone171.ratfish-drum.ts.net","keyExpiryDisabled":true},{"id":"d-scr","name":"scratch.ratfish-drum.ts.net","keyExpiryDisabled":true},{"id":"d-box1","name":"devbox-1.ratfish-drum.ts.net","keyExpiryDisabled":false}]}\n200' "$cv" ;;
  "GET "*/routes)
    if grep -q '^POST device/.*/routes' "$VPN_LOG"; then printf '{"advertisedRoutes":["0.0.0.0/0","::/0"],"enabledRoutes":["10.1.0.0/24","0.0.0.0/0","::/0"]}\n200'
    else printf '{"advertisedRoutes":["0.0.0.0/0","::/0"],"enabledRoutes":["10.1.0.0/24"]}\n200'; fi ;;
  "POST "*) printf '{}\n200' ;;
  *) printf '{}\n404' ;;
esac
EOF
cat >"$TMP/vpn/bin/ssh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${VPN_LOG}.ssh"
[ -t 0 ] || cat >>"${VPN_LOG}.stdin"
[ "${FAKE_VPN_SSH_FAIL:-0}" = 0 ] || case "$*" in *setup.sh*) exit 1 ;; esac
echo 'advertised: ["0.0.0.0/0","::/0"]'
EOF
chmod +x "$TMP/vpn/bin/"*
vpn() { # vpn <out> <args...>
  local out="$1"
  shift
  : >"$VPN_LOG"; : >"${VPN_LOG}.ssh"; : >"${VPN_LOG}.stdin"; : >"$BOAT_LOG"; rm -f "${BOAT_LOG}.setup"
  HOME="$TMP/pool/home" PATH="$TMP/vpn/bin:$TMP/pool/bin:$PATH" DEVBOX_CONFIG=/nonexistent DEVBOX_POLL_SCALE=0 \
    DEVBOX_OP_TOKEN_FILE="$TMP/pool/home/.config/devbox/op.env" "$REPO/bin/devbox" vpn "$@" >"$out" 2>&1 || echo "exit $?" >>"$out"
}
vpn "$TMP/vpn-setup.out" setup
expect "vpn setup creates a missing china-vpn: small, no auto-stop, no account secrets" '^--json --no-update new --no-env --type small --no-auto-stop --name china-vpn ' "$BOAT_LOG"
expect "the new box gets the devbox tailnet join key" '\.devbox-vpn/ts-authkey=' "$BOAT_LOG"
expect_not "the new box is not made from the dev snapshot" '\-\-from' "$BOAT_LOG"
expect "the appliance setup persists IP forwarding" 'sysctl.d/99-tailscale-exit-node.conf' "${BOAT_LOG}.setup"
expect "the appliance setup advertises the exit node" 'advertise-exit-node' "${BOAT_LOG}.setup"
expect "the appliance setup joins under the box's own name" 'hostname="\$name"' "${BOAT_LOG}.setup"
expect_not "the appliance gets no idle timer" 'devbox idle' "${BOAT_LOG}.setup"
expect "vpn setup approves china-vpn's exit routes keeping existing ones" 'POST device/d-cv/routes .*10.1.0.0/24.*0.0.0.0/0.*::/0' "$VPN_LOG"
expect "vpn setup turns off key expiry on china-vpn" 'POST device/d-cv/key .*keyExpiryDisabled.*true' "$VPN_LOG"
expect "vpn setup turns off key expiry on the Mac" 'POST device/d-mac/key' "$VPN_LOG"
expect_not "vpn setup skips devices whose expiry is already off" 'POST device/d-phone/key' "$VPN_LOG"
expect_not "vpn setup never touches the original devbox" 'd-box/\|d-box1' "$VPN_LOG"
expect_not "vpn setup never SSHes to the original devbox" 'devbox.ratfish-drum.ts.net' "${VPN_LOG}.ssh"
expect_not "vpn setup boat calls never stop or delete" '^\(stop\|delete\) ' "$BOAT_LOG"
expect "vpn setup reports the Boat lifetime" 'china-vpn lifetime: .*no Boat TTL or auto-stop' "$TMP/vpn-setup.out"
expect_not "vpn setup succeeds" '^exit ' "$TMP/vpn-setup.out"
FAKE_TS_HAS_NODE=1 vpn "$TMP/vpn-taken.out" setup
expect "a stale tailnet china-vpn blocks creation" 'Tailscale still owns china-vpn' "$TMP/vpn-taken.out"
expect_not "a stale tailnet name creates nothing" 'no-update new ' "$BOAT_LOG"
vpn "$TMP/vpn-node.out" setup --node scratch
expect_not "an existing box is not created again" 'no-update new ' "$BOAT_LOG"
expect "an existing box is repaired over SSH" 'user@scratch.ratfish-drum.ts.net bash -c ' "${VPN_LOG}.ssh"
expect "the repair guards by tailnet name" 'scratch.ratfish-drum.ts.net\.' "${VPN_LOG}.ssh"
expect "the repair sends the same setup script" 'advertise-exit-node' "${VPN_LOG}.stdin"
expect "vpn setup --node approves that box's routes" 'POST device/d-scr/routes' "$VPN_LOG"
expect_not "vpn setup --node does not extend a box without a lifetime" 'extend ' "$BOAT_LOG"
FAKE_INFO='{"sandbox":{"state":"idle","type":"small","ttlSeconds":7200}}' vpn "$TMP/vpn-ttl.out" setup --node scratch
expect "a box with a Boat lifetime gets auto-stop turned off" '^--json --no-update extend bx_other0000 --no-auto-stop$' "$BOAT_LOG"
FAKE_VPN_SSH_FAIL=1 vpn "$TMP/vpn-setup-down.out" setup --node scratch
expect "a failed box step fails setup" 'box step on scratch failed' "$TMP/vpn-setup-down.out"
expect "a failed box step still gets key expiry off" 'POST device/d-mac/key' "$VPN_LOG"
DEVBOX_VPN_NODE=scratch vpn "$TMP/vpn-env.out" setup
expect "DEVBOX_VPN_NODE picks the box" 'POST device/d-scr/routes' "$VPN_LOG"
vpn "$TMP/vpn-devbox.out" setup --node devbox
expect "vpn refuses the original devbox" "'devbox' is reserved" "$TMP/vpn-devbox.out"
expect_not "refusing devbox touches nothing" '.' "$BOAT_LOG"
vpn "$TMP/vpn-badnode.out" setup --node 'x;rm'
expect "vpn refuses a malformed node" "not a box name" "$TMP/vpn-badnode.out"
vpn "$TMP/vpn-bad.out" frobnicate
expect "vpn rejects an unknown subcommand" 'unknown vpn command' "$TMP/vpn-bad.out"
# The appliance holds no work: done deletes it without SSH checks or handoff.
jq '.sandboxes += [{"id":"bx_cvpn0000","name":"china-vpn","state":"idle","type":"small"}]' "$TMP/pool/list.json" >"$TMP/pool/list-vpn.json"
BOAT_LIST="$TMP/pool/list-vpn.json" pool "$TMP/done-vpn.out" done china-vpn --yes
expect "done deletes the exit-node box" '^delete bx_cvpn0000 --yes$' "$BOAT_LOG"
expect_not "done skips the git handoff and T3 check on the exit-node box" 'handoff\|check-active' "$SSH_LOG"
expect "done says the exit node goes away" 'VPN exit node: no work to hand off' "$TMP/done-vpn.out"
BOAT_LIST="$TMP/pool/list-vpn.json" pool "$TMP/resume-vpn.out" resume china-vpn
expect "resume points the exit-node box at vpn setup" 'run devbox vpn setup' "$TMP/resume-vpn.out"
expect_not "resume leaves the exit-node box to vpn setup" '^resume ' "$BOAT_LOG"
pool "$TMP/stop-devbox-still.out" stop devbox
expect "other commands still refuse the original VM" "'devbox' is the original VM" "$TMP/stop-devbox-still.out"

echo
python3 "$REPO/tests/prime.py" || FAILED=1
if [ "$FAILED" -eq 0 ]; then echo "all checks passed"; else
  echo "some checks failed"
  exit 1
fi
