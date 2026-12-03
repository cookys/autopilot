#!/usr/bin/env bash
# pm-accept-drain.test.sh — scripts/pm-accept-drain.sh on fixture resume text (never the real fleet), with negative controls.
. "$(dirname "$0")/lib.sh"
S="$REPO_ROOT/scripts/pm-accept-drain.sh"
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

# usage errors (negative controls)
"$S" --bogus 1 >/dev/null 2>&1; assert_exit_code 2 $? "unknown option"
"$S" --input "$TEST_TMP/nope" >/dev/null 2>&1; assert_exit_code 2 $? "missing input file"

# the Stop gate wires the script in (source check) and the block reason carries the Agent calls (functional in pm-backlog-stop-gate.test.js)
assert_contains "$(cat "$REPO_ROOT/hooks/pm-backlog-stop-gate.js")" "pm-accept-drain.sh" "gate references the drain script"
finalize_test
