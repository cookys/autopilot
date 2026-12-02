#!/usr/bin/env bash
# close --dispatched reads `fleet task show` and refuses unknown, cancelled, mismatched, or unreadable ids; --dispatched-msg does not.
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
unset AUTOPILOT_ROOT_RUN_ID AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID AUTOPILOT_PARENT_SESSION_ID
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/modes"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_RUNS_WATCH_AUTOSTART=0
STUBLOG="$TEST_TMP/fleet.log"; : > "$STUBLOG"
cat > "$TEST_TMP/fleet" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$STUBLOG"
if [ "$1" != task ] || [ "$2" != show ] || [ "$4" != --json ]; then
  echo "stub: unexpected $*" >&2
  exit 1
fi
id="$3"
case "$id" in
  task-running-0000000000001)
    printf '%s\n' "{\"task_id\":\"$id\",\"state\":\"running\"}"
    exit 0
    ;;
  task-cancelled-000000000001)
    printf '%s\n' "{\"task_id\":\"$id\",\"state\":\"cancelled\"}"
    exit 0
    ;;
  task-mismatch-000000000000)
    printf '%s\n' "{\"task_id\":\"other-id-not-the-same\",\"state\":\"running\"}"
    exit 0
    ;;
  *)
    echo "stub: no such task" >&2
    exit 1
    ;;
esac
STUB
chmod +x "$TEST_TMP/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet" STUBLOG
OD="$REPO_ROOT/scripts/open-decision.js"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
R="$TEST_TMP/repo"; mkdir -p "$R"; $GIT -C "$R" init -q; $GIT -C "$R" commit -q --allow-empty -m base
D="$R/.git/autopilot/decisions"
EXEC="ns/cc/exec--claude"; ASK="ns/cc/asker--claude"
od() { OUT="$(node "$OD" "$@" --cwd "$R" --root-run-id rt 2>"$TEST_TMP/err")"; RC=$?; ERR="$(cat "$TEST_TMP/err")"; }
libcard() { OUT="$(node -e 'const r=require(process.argv[1]).openDecision({cwd:process.argv[2],root:"rt",session:null,question:process.argv[3],options:null,not_authorized:"irreversible"});process.stdout.write(r.id)' "$OD" "$R" "$1" 2>"$TEST_TMP/err")"; RC=$?; ERR="$(cat "$TEST_TMP/err")"; }
opencard() { OUT="$(node "$OD" open --category goal --executor "$EXEC" --cwd "$R" --root-run-id rt --title '要改嗎' --question "$1" --free-text --not-authorized irreversible "${@:2}" 2>"$TEST_TMP/err")"; RC=$?; ERR="$(cat "$TEST_TMP/err")"; }
field() { node -e 'const fs=require("fs"),p=require("path");const e=fs.readdirSync(process.argv[1]).filter(n=>n.endsWith(".json")).flatMap(n=>{try{return JSON.parse(fs.readFileSync(p.join(process.argv[1],n),"utf8")).decisions||[]}catch{return []}}).find(d=>d.id===process.argv[2]);const x=e?e[process.argv[3]]:undefined;process.stdout.write(x===undefined?"<undef>":String(x))' "$D" "$1" "$2"; }
pend() {
  opencard "$1"; assert_eq "$RC" 0 "open for $1: exit 0"; PEND_ID="$OUT"
  od close --id "$PEND_ID" --answer "go"
  assert_eq "$(field "$PEND_ID" status)" "pending_dispatch" "parked $1"
}
RUN_ID=task-running-0000000000001
CAN_ID=task-cancelled-000000000001
UNK_ID=task-unknown-0000000000001
MIS_ID=task-mismatch-000000000000

# unknown id: refuse, card stays pending_dispatch
pend "unknown?"
: > "$STUBLOG"
od close --id "$PEND_ID" --dispatched "$UNK_ID"
assert_eq "$RC" 2 "unknown task: exit 2"
assert_contains "$ERR" "no such task" "unknown task: names the reason"
assert_contains "$ERR" "26-char" "unknown task: asks for the full id"
assert_contains "$ERR" "pending_dispatch" "unknown task: says the card stays pending_dispatch"
assert_eq "$(field "$PEND_ID" status)" "pending_dispatch" "unknown task: card still pending_dispatch"
assert_eq "$(field "$PEND_ID" dispatched_task_id)" "<undef>" "unknown task: no dispatched_task_id"

# cancelled: refuse, card untouched
pend "cancelled?"
od close --id "$PEND_ID" --dispatched "$CAN_ID"
assert_eq "$RC" 2 "cancelled task: exit 2"
assert_contains "$ERR" "cancelled" "cancelled task: names the reason"
assert_contains "$ERR" "26-char" "cancelled task: asks for the full id"
assert_contains "$ERR" "pending_dispatch" "cancelled task: says the card stays pending_dispatch"
assert_eq "$(field "$PEND_ID" status)" "pending_dispatch" "cancelled task: card still pending_dispatch"

# task_id mismatch: refuse
pend "mismatch?"
od close --id "$PEND_ID" --dispatched "$MIS_ID"
assert_eq "$RC" 2 "mismatch: exit 2"
assert_contains "$ERR" "task_id mismatch" "mismatch: names the reason"
assert_contains "$ERR" "26-char" "mismatch: asks for the full id"
assert_contains "$ERR" "pending_dispatch" "mismatch: says the card stays pending_dispatch"
assert_eq "$(field "$PEND_ID" status)" "pending_dispatch" "mismatch: card still pending_dispatch"

# missing fleet binary: refuse
pend "nofleet?"
SAVED_BIN="$AUTOPILOT_FLEET_BIN"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet"
od close --id "$PEND_ID" --dispatched "$RUN_ID"
assert_eq "$RC" 2 "missing fleet: exit 2"
assert_contains "$ERR" "26-char" "missing fleet: asks for the full id"
assert_contains "$ERR" "pending_dispatch" "missing fleet: says the card stays pending_dispatch"
assert_eq "$(field "$PEND_ID" status)" "pending_dispatch" "missing fleet: card still pending_dispatch"
export AUTOPILOT_FLEET_BIN="$SAVED_BIN"

# running task: closes
pend "running?"
od close --id "$PEND_ID" --dispatched "$RUN_ID"
assert_eq "$RC" 0 "running task: exit 0"
assert_eq "$(field "$PEND_ID" status)" "closed" "running task: card closed"
assert_eq "$(field "$PEND_ID" dispatched_task_id)" "$RUN_ID" "running task: stores the task id"
assert_contains "$OUT" "closed $PEND_ID (dispatched $RUN_ID)" "running task: stdout"

# --dispatched-msg does not consult task show
pend "msg?"
: > "$STUBLOG"
od close --id "$PEND_ID" --dispatched-msg "msg.ok.1"
assert_eq "$RC" 0 "dispatched-msg: exit 0"
assert_eq "$(field "$PEND_ID" status)" "closed" "dispatched-msg: card closed"
assert_eq "$(field "$PEND_ID" dispatched_msg_id)" "msg.ok.1" "dispatched-msg: stores the message id"
assert_eq "$(grep -c 'task show' "$STUBLOG" || true)" "0" "dispatched-msg: fleet task show not called"

finalize_test
