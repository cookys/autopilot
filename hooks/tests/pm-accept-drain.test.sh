#!/usr/bin/env bash
# pm-accept-drain.test.sh — scripts/pm-accept-drain.sh on fixture resume text (never the real fleet), with negative controls.
. "$(dirname "$0")/lib.sh"
S="$REPO_ROOT/scripts/pm-accept-drain.sh"
# default fleet is a stub (every task result_reported): the test never reaches the real fleet
printf '%s\n' '#!/usr/bin/env bash' 'echo "{\"state\":\"result_reported\"}"' > "$TEST_TMP/fleet-stub"; chmod +x "$TEST_TMP/fleet-stub"; export FLEET_BIN="$TEST_TMP/fleet-stub"
mkid() { printf '01M8Z%021d' "$1" | tr 'IOLU' '1011'; }
mkres() { # $1 = number of awaiting rows
  { echo "IN_FLIGHT (2)"; echo "  $(mkid 900) 在途一"; echo "  $(mkid 901) 在途二"
    echo "AWAITING_MY_ACCEPT ($1)"; local i; for i in $(seq 1 "$1"); do echo "  $(mkid "$i") [result_reported] 交件 $i"; done
    echo "NEEDS_REPLY (1)"; echo "  $(mkid 950) 待回"; }
}
for n in 5 6 20; do mkres "$n" > "$TEST_TMP/r$n.txt"; done

# below / at threshold: silent, no briefs (negative control)
D5="$TEST_TMP/o5"; out=$("$S" --input "$TEST_TMP/r5.txt" --out-dir "$D5"); assert_eq "$out" "" "5 tasks (== threshold) prints nothing"
assert_file_absent "$D5/accept-queue-1.md" "no brief at threshold"

# 6 tasks -> 6 queues of 1; only AWAITING ids (not IN_FLIGHT/NEEDS_REPLY)
D6="$TEST_TMP/o6"; out=$("$S" --input "$TEST_TMP/r6.txt" --out-dir "$D6")
assert_contains "$out" "drain: 6 tasks -> 6 queues" "6 tasks drain"
assert_eq "$(printf '%s\n' "$out" | grep -c '^Agent(')" "6" "six Agent calls"
assert_not_contains "$(cat "$D6"/accept-queue-*.md)" "$(mkid 900)" "IN_FLIGHT ids excluded"
assert_not_contains "$(cat "$D6"/accept-queue-*.md)" "$(mkid 950)" "NEEDS_REPLY ids excluded"

# 20 tasks -> capped at 8 queues, sizes differ by <=1, every id exactly once
D20="$TEST_TMP/o20"; out=$("$S" --input "$TEST_TMP/r20.txt" --out-dir "$D20")
assert_contains "$out" "20 tasks -> 8 queues" "cap 8"
assert_file_absent "$D20/accept-queue-9.md" "no ninth queue"
sizes=$(for f in "$D20"/accept-queue-*.md; do grep -c '^- ' "$f"; done | sort -u | tr '\n' ' ')
assert_eq "$sizes" "2 3 " "balanced sizes"
assert_eq "$(cat "$D20"/accept-queue-*.md | grep '^- ' | sort -u | wc -l | tr -d ' ')" "20" "all 20 ids, none twice"

# brief header satisfies dispatch-model-guard / Fleet-Task: required lines + real 26-char id
h=$(head -7 "$D20/accept-queue-1.md")
for k in Engine Role Lane Size Used-by Stages; do assert_contains "$h" "$k:" "header has $k"; done
assert_eq "$(sed -n '1p' "$D20/accept-queue-1.md")" "Engine: sonnet" "Engine on line 1"
assert_eq "$(grep -E '^Fleet-Task: [0-9A-HJKMNP-TV-Z]{26}$' "$D20/accept-queue-1.md" | wc -l | tr -d ' ')" "1" "Fleet-Task 26 chars"

# --ids-stdin path
out=$(printf 'x %s y %s %s %s %s %s\n' "$(mkid 1)" "$(mkid 2)" "$(mkid 3)" "$(mkid 4)" "$(mkid 5)" "$(mkid 6)" | "$S" --ids-stdin --out-dir "$TEST_TMP/os")
assert_contains "$out" "6 tasks -> 6 queues" "ids-stdin"

# sync_drift pre-filter: stub show-cmd prints state per id from a file; unlisted ids = result_reported
cat > "$TEST_TMP/show.sh" <<'SH'
#!/usr/bin/env bash
st=$(grep "^$1 " "$STATES" | cut -d' ' -f2); [ -n "$st" ] || st=result_reported
[ "$st" = unreadable ] && exit 1
printf '{"task_id":"%s","state":"%s"}\n' "$1" "$st"
SH
chmod +x "$TEST_TMP/show.sh"; export STATES="$TEST_TMP/states"
# mixed: 20 tasks, ids 1..8 done -> 12 remain -> 8 queues of 1-2, drift 8, no done id in any brief
for i in $(seq 1 8); do echo "$(mkid $i) done"; done > "$STATES"
DM="$TEST_TMP/om"; out=$("$S" --input "$TEST_TMP/r20.txt" --out-dir "$DM" --show-cmd "$TEST_TMP/show.sh")
assert_contains "$out" "sync_drift: 8" "drift line"; assert_contains "$out" "12 tasks -> 8 queues" "filtered count drains"
assert_not_contains "$(cat "$DM"/accept-queue-*.md)" "$(mkid 3)" "done id not queued"
# all done: silent except sync_drift, no briefs
for i in $(seq 1 6); do echo "$(mkid $i) done"; done > "$STATES"
DA="$TEST_TMP/oa"; out=$("$S" --input "$TEST_TMP/r6.txt" --out-dir "$DA" --show-cmd "$TEST_TMP/show.sh")
assert_eq "$out" "sync_drift: 6" "all done: only sync_drift"; assert_file_absent "$DA/accept-queue-1.md" "no brief when all done"
# filtered to <=5: silent drain, drift still printed
echo "$(mkid 1) done" > "$STATES"
out=$("$S" --input "$TEST_TMP/r6.txt" --out-dir "$TEST_TMP/of" --show-cmd "$TEST_TMP/show.sh")
assert_eq "$out" "sync_drift: 1" "6 -> 5 after filter: silent drain"
# unreadable show keeps the task (no false drift)
echo "$(mkid 1) unreadable" > "$STATES"
out=$("$S" --input "$TEST_TMP/r6.txt" --out-dir "$TEST_TMP/ou" --show-cmd "$TEST_TMP/show.sh")
assert_contains "$out" "6 tasks -> 6 queues" "unreadable keeps task"; assert_not_contains "$out" "sync_drift" "no drift for unreadable"
# usage errors (negative controls)
"$S" --bogus 1 >/dev/null 2>&1; assert_exit_code 2 $? "unknown option"
"$S" --input "$TEST_TMP/nope" >/dev/null 2>&1; assert_exit_code 2 $? "missing input file"

# live resume is bounded: a sleeping fleet past AUTOPILOT_PM_RESUME_TIMEOUT_S is unknown, not a hang.
# Outer timeout is the red-case net: the old unbounded call would still be inside sleep when this fires.
printf '%s\n' '#!/bin/sh' 'sleep 30' > "$TEST_TMP/fleet-sleep"; chmod +x "$TEST_TMP/fleet-sleep"
set +e
tout=$(timeout 15 env FLEET_BIN="$TEST_TMP/fleet-sleep" AUTOPILOT_PM_RESUME_TIMEOUT_S=1 "$S" 2>"$TEST_TMP/resume-err")
trc=$?
set -e
assert_neq "$trc" "0" "sleeping resume is not success"
assert_neq "$trc" "124" "the script itself returns before the outer timeout"
assert_contains "$(cat "$TEST_TMP/resume-err")" "狀態未知" "timeout is the unknown-state die"
assert_eq "$tout" "" "no drain text on a failed resume"

# a fleet that ignores SIGTERM is still killed after the grace period (timeout --kill-after).
printf '%s\n' '#!/bin/sh' "trap '' TERM" 'sleep 30' > "$TEST_TMP/fleet-term"; chmod +x "$TEST_TMP/fleet-term"
set +e
tout=$(timeout 15 env FLEET_BIN="$TEST_TMP/fleet-term" AUTOPILOT_PM_RESUME_TIMEOUT_S=1 "$S" 2>"$TEST_TMP/resume-err2")
trc=$?
set -e
assert_neq "$trc" "124" "a TERM-ignoring resume is killed before the outer timeout"
assert_contains "$(cat "$TEST_TMP/resume-err2")" "狀態未知" "TERM-ignoring resume is the unknown-state die"

# the Stop gate wires the script in (source check) and the block reason carries the Agent calls (functional in pm-backlog-stop-gate.test.js)
assert_contains "$(cat "$REPO_ROOT/hooks/pm-backlog-stop-gate.js")" "pm-accept-drain.sh" "gate references the drain script"
finalize_test
