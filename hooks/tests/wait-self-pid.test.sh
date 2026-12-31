#!/usr/bin/env bash
# wait-self-pid.test.sh — Fleet-Task 01MB0GY8K4QC48P3VSV4PCFFAG
#
# 現象：背景 bash 的子行程是 `tail --pid=<那個 bash 自己的 pid> -f /dev/null`。
# bash 等 tail 結束、tail 等 bash 死掉，兩邊互等，永遠不結束。審查工作留下的
# 背景行程就是這樣卡住的（結果早就寫進檔案了，行程卻收不掉）。
#
# 這支測試钉住契約的兩半：
#   1. 舊寫法（tail --pid=<自己的 pid>）會卡住 —— 以逾時判定卡住，不靠運氣；
#   2. 等別的行程要用正確的 pid，目標結束後自己結束；repo 教的那段等待
#      （references/foreman-wait-in-turn.md）在 PID 等於自己時直接交回上層，
#      絕不等到自己。
#
# 不為此新增守門（任務規則 4）：這只是一支測試，沒有 hook、沒有 deny 規則。
set -uo pipefail
. "$(dirname "$0")/lib.sh"

TEST_NAME="wait-self-pid"
SEG_DOC="$REPO_ROOT/references/foreman-wait-in-turn.md"

# The one runnable wait segment the repo hands a seat. The doc holds exactly one
# bash block; extracting it keeps this test pinned to what a seat actually runs
# instead of to a copy of it.
SEG="$TEST_TMP/segment.sh"
awk '/^```bash$/{f=1;next} /^```$/{f=0} f' "$SEG_DOC" > "$SEG"
if [ ! -s "$SEG" ]; then
  fail "could not extract the wait segment from $SEG_DOC"
  finalize_test "$TEST_NAME"
fi

# ── 1. Red: the old form hangs. Judged by timeout, exactly as the task asks. ──
# `$$` inside `bash -c` is that shell's own pid, so tail waits for a process that
# is waiting for tail. Nothing ends it but the timeout.
T0=$(date +%s)
timeout 3 bash -c 'tail --pid=$$ -f /dev/null' >/dev/null 2>&1
RC=$?
assert_eq "$RC" "124" "red: tail --pid=<own pid> must hang and be killed by timeout (124), not exit by itself"
# When timeout kills the shell, tail sees its target pid gone and leaves on its
# own — assert no orphan survived, so a red run does not leak a stuck process.
sleep 1
if ps -eo args 2>/dev/null | grep -qE 'tail --pid=[0-9]+ -f /dev/null'; then
  fail "red: an orphan tail --pid survived the timeout kill"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# ── 2. Green: the correct pid. Same command, a pid that is NOT the waiter. ──
sleep 1 &
TPID=$!
T0=$(date +%s)
timeout 8 bash -c "tail --pid=$TPID -f /dev/null" >/dev/null 2>&1
RC=$?
EL=$(( $(date +%s) - T0 ))
assert_eq "$RC" "0" "green: waiting on the correct pid exits by itself (rc 0), not killed by timeout"
if [ "$EL" -ge 5 ]; then
  fail "green: correct-pid wait should finish right after the target dies, took ${EL}s of an 8s timeout"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
wait "$TPID" 2>/dev/null

# ── 3. Green: the repo's taught segment refuses to wait on itself. ──
# `PID=$$` is prepended so the segment's own shell is the target: the only way the
# segment can ever be asked to wait on itself. It must hand back 20 at once
# instead of sitting in the sleep loop until DEADLINE.
SELF="$TEST_TMP/segment-selfpid.sh"
{ echo 'PID=$$'; cat "$SEG"; } > "$SELF"
T0=$(date +%s)
DEADLINE=$(( $(date +%s) + 60 )) SEG=2 bash "$SELF" >/dev/null 2>&1
RC=$?
EL=$(( $(date +%s) - T0 ))
assert_eq "$RC" "20" "green: segment asked to wait on its own pid must exit 20 (hand back), not hang"
if [ "$EL" -gt 1 ]; then
  fail "green: the self-pid guard must fire before the segment starts sleeping, took ${EL}s"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# ── 4. Negative control: the guard is what produces that 20. ──
# Drop the self-pid line and the same input waits out its segment and returns 10.
# Without this the 20 above could be coming from the deadline arithmetic instead.
NOGUARD="$TEST_TMP/segment-noguard.sh"
{ echo 'PID=$$'; grep -v 'BASHPID' "$SEG"; } > "$NOGUARD"
if grep -q 'BASHPID' "$NOGUARD"; then
  fail "negative control: the self-pid guard line was not removed"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
T0=$(date +%s)
DEADLINE=$(( $(date +%s) + 60 )) SEG=2 bash "$NOGUARD" >/dev/null 2>&1
RC=$?
assert_eq "$RC" "10" "negative control: without the self-pid guard the segment waits out SEG and exits 10"

# ── 5. Green: the taught segment ends on its own once the target ends. ──
sleep 1 &
TPID=$!
T0=$(date +%s)
PID=$TPID DEADLINE=$(( $(date +%s) + 60 )) SEG=5 bash "$SEG" >/dev/null 2>&1
RC=$?
EL=$(( $(date +%s) - T0 ))
assert_eq "$RC" "0" "green: segment exits 0 when the target process ends mid-segment"
if [ "$EL" -ge 4 ]; then
  fail "green: segment should return as soon as the target dies, took ${EL}s of a 5s segment"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
wait "$TPID" 2>/dev/null

# ── 6. The doc that teaches a wait must teach the rule, not just ship the code. ──
assert_eq "$(grep -c '不等自己' "$SEG_DOC")" "1" "doc states the wait must never target itself"
if grep -q 'tail' "$SEG_DOC"; then
  fail "the wait form this doc teaches must not be a tail"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

finalize_test "$TEST_NAME"