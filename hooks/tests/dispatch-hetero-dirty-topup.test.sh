#!/usr/bin/env bash
# dispatch-hetero closeout: a worker that committed once and then left TRACKED edits
# (unstaged, or staged-only) must have them topped up into a WIP commit on the branch head;
# status stays clean and the outcome is not `dirty` (fleet 01MA6R0SP4). Untracked residue is not swept in.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
# Isolate the per-ticket lock: a live outer dispatch holds the real /tmp lock for the real ticket.
unset AUTOPILOT_FLEET_TASK AUTOPILOT_TICKET_LOCK_PATH AUTOPILOT_ALLOW_PARALLEL 2>/dev/null || true
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -m 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export AUTOPILOT_GROK_EFFORT_PROBE=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/sm"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
echo v0 > "$SBX/tracked.txt"
git -C "$SBX" add tracked.txt
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m base
PROMPT="$TEST_TMP/prompt.txt"; echo "edit things" > "$PROMPT"

json_get() {
  echo "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const o=JSON.parse(d);console.log(o[process.argv[1]]===undefined?'':String(o[process.argv[1]]))}catch(e){console.log('')}})" "$2"
}

run_mode() { # mode
  local mode="$1" stub="$TEST_TMP/stub-$1" runs="$TEST_TMP/runs-$1"
  mkdir -p "$runs"
  {
    echo '#!/usr/bin/env bash'
    sed -n '/^if \[ "\${1:-}" = "--list-models" \]/,/^esac$/p' hooks/tests/dispatch-hetero-wall-timeout.test.sh
    printf 'MODE=%q\n' "$mode"
    cat <<'BODY'
G='git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t'
echo first > first.txt; git add first.txt; $G commit -q -m first
echo v1 > tracked.txt
[ "$MODE" = staged ] && git add tracked.txt
exit 0
BODY
  } > "$stub"; chmod +x "$stub"
  BR="feat/topup-$mode-$RANDOM"
  OUT="$(cd "$SBX" && timeout 90 env AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch "$BR" --prompt-file "$PROMPT" --timeout 60s --fleet-task 01TESTDRTYTPXP0000000000AB 2>&1)" || true
  J="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
}

for mode in unstaged staged; do
  run_mode "$mode"
  st="$(json_get "$J" status)"
  [ "$st" != dirty ] || fail "$mode: status dirty ($J)"
  assert_eq "$st" committed "$mode status"
  assert_eq "$(git -C "$SBX" show "$BR:tracked.txt")" v1 "$mode: tracked edit on branch head"
  subj="$(git -C "$SBX" log -1 --format=%s "$BR")"
  case "$subj" in WIP*) ;; *) fail "$mode: head subject not WIP: $subj";; esac
  git -C "$SBX" log -1 --format=%B "$BR" | grep -q 'Fleet-Task: 01TESTDRTYTPXP0000000000AB' || fail "$mode: trailer missing"
  wt="$(json_get "$J" worktree)"
  if [ -n "$wt" ] && [ -d "$wt" ]; then
    assert_eq "$(git -C "$wt" status --porcelain)" "" "$mode: status clean"
  fi
done
finalize_test
