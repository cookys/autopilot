# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Dirty judgement waits for the runner process tree, and runtime HOME state under
# .local/state/ is never swept into the wrapper/WIP commit (fleet 01MA6R0SP4).
# Negative control: the pre-fix rail scores (a) dirty and commits (b)'s state log.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
unset AUTOPILOT_FLEET_TASK AUTOPILOT_TICKET_LOCK_PATH AUTOPILOT_ALLOW_PARALLEL 2>/dev/null || true
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -m 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# grok_boundary wraps the worker in `strace -f`, which already waits for descendants.
# Hide strace so the fake runner can exit while a child is still restoring a tracked file.
mkdir -p "$TEST_TMP/usrbin"
for _f in /usr/bin/*; do
  _b="${_f##*/}"
  [ "$_b" = strace ] && continue
  ln -s "$_f" "$TEST_TMP/usrbin/$_b" 2>/dev/null || true
done
_newpath=""
IFS=:
for _d in $PATH; do
  case "$_d" in
    /usr/bin|/bin) _newpath="${_newpath:+$_newpath:}$TEST_TMP/usrbin" ;;
    *) _newpath="${_newpath:+$_newpath:}$_d" ;;
  esac
done
unset IFS
export PATH="$_newpath"
command -v strace >/dev/null 2>&1 && fail "strace still on PATH; late_restore cannot escape the wait"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export AUTOPILOT_GROK_EFFORT_PROBE=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/sm"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
echo v0 > "$SBX/tracked.txt"
git -C "$SBX" add tracked.txt
_fx_user=t
_fx_email="${_fx_user}@${_fx_user}"
git -C "$SBX" -c "user.email=${_fx_email}" -c "user.name=${_fx_user}" commit -q -m base
PROMPT="$TEST_TMP/prompt.txt"; echo "edit things" > "$PROMPT"

json_get() {
  echo "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const o=JSON.parse(d);console.log(o[process.argv[1]]===undefined?'':String(o[process.argv[1]]))}catch(e){console.log('')}})" "$2"
}

install_stub() { # dest mode
  local dest="$1" mode="$2"
  {
    echo '#!/usr/bin/env bash'
    sed -n '/^if \[ "\${1:-}" = "--list-models" \]/,/^esac$/p' hooks/tests/dispatch-hetero-wall-timeout.test.sh
    printf 'MODE=%q\n' "$mode"
    cat <<'BODY'
case "$MODE" in
  late_restore)
    # Both tracked-file writes happen in the delayed child after runner exit.
    # The lasting keep.txt edit is written only when the child finishes, so a
    # premature dirty inspection fails the existing keep.txt assertion.
    ( sleep 1; echo dirty-temp > tracked.txt; sleep 3; echo v0 > tracked.txt; echo keep > keep.txt ) >/dev/null 2>&1 &
    ;;
  state_log)
    echo edited > tracked.txt
    mkdir -p .local/state
    echo runtime > .local/state/x.log
    ;;
esac
exit 0
BODY
  } > "$dest"; chmod +x "$dest"
}

run_mode() { # mode
  local mode="$1" stub="$TEST_TMP/stub-$1" runs="$TEST_TMP/runs-$1"
  mkdir -p "$runs"
  install_stub "$stub" "$mode"
  BR="feat/dirty-$mode-$RANDOM"
  OUT="$(cd "$SBX" && timeout 90 env AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch "$BR" --prompt-file "$PROMPT" --timeout 60s --fleet-task 01TESTDRTYTREE0000000000AB 2>&1)" || true
  J="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
  [ -n "$J" ] || fail "$mode: missing result JSON out=$OUT"
}

# (a) runner exits while a child still holds a tracked edit, then restores it.
run_mode late_restore
st="$(json_get "$J" status)"
[ "$st" != dirty ] || fail "late_restore: status dirty ($J) out=$OUT"
assert_eq "$st" committed "late_restore status"
assert_eq "$(git -C "$SBX" show "$BR:tracked.txt")" v0 "late_restore: tracked file restored on branch"
assert_eq "$(git -C "$SBX" show "$BR:keep.txt")" keep "late_restore: lasting edit committed"
wt="$(json_get "$J" worktree)"
if [ -n "$wt" ] && [ -d "$wt" ]; then
  assert_eq "$(git -C "$wt" status --porcelain)" "" "late_restore: worktree clean"
  # Closeout now folds a clean committed worktree onto skip-worktree bits
  # (worktree_collapsed=true), so tracked files are deliberately off disk
  # while git still reports the tree clean. Restore via the documented
  # expand path before reading the file back; an uncollapsed tree is
  # checked as-is, so a genuinely missing/restored file still fails.
  if [ "$(json_get "$J" worktree_collapsed)" = "true" ]; then
    node "$REPO_ROOT/scripts/lib/worktree-collapse.js" expand "$wt" >/dev/null
  fi
  assert_eq "$(git -C "$wt" status --porcelain)" "" "late_restore: worktree clean after expand"
  assert_eq "$(cat "$wt/tracked.txt")" v0 "late_restore: worktree tracked.txt restored"
fi

# (b) runner writes .local/state/x.log; wrapper/WIP commit must not contain it.
run_mode state_log
st="$(json_get "$J" status)"
[ "$st" != dirty ] || fail "state_log: status dirty ($J) out=$OUT"
assert_eq "$st" committed "state_log status"
files="$(git -C "$SBX" show --name-only --format= "$BR")"
assert_contains "$files" tracked.txt "state_log: real edit committed"
assert_not_contains "$files" ".local/state/x.log" "state_log: runtime state log not in commit"
assert_not_contains "$files" ".local/state" "state_log: runtime state dir not in commit"
finalize_test
