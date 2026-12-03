#!/usr/bin/env bash
# check-single-home.sh — successor ledger rows vs SUNSET copies, and no second
# copy of the decision-binding rules. Temp fixtures only.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/check-single-home.sh"
PLAN=01M8N6G38TY925JJQHW14JSVAD

mkrepo() {
  local r="$TEST_TMP/$1"
  mkdir -p "$r/hooks" "$r/scripts"
  printf '%s' "$r"
}

tsv_row() { # line item status
  printf '%s\t%s\tT\tD\t%s\tB\tE\n' "$1" "$2" "$3"
}

run_check() {
  OUT="$("$SCRIPT" "$@" 2>"$TEST_TMP/err")"
  RC=$?
}

# --- not replaced + copy present → pass
R="$(mkrepo open-copy)"
printf '// SUNSET: P1 temporary\n' > "$R/hooks/copy.js"
printf '# SUNSET: P2 temporary\n' > "$R/scripts/copy.sh"
{
  tsv_row 1 "$PLAN:P1" open
  tsv_row 2 "work $PLAN:P2 extra" open
} > "$R/s.tsv"
printf 'echo decision_gate.py\n' > "$R/ledger.sh"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R" --plan "$PLAN"
assert_eq "$RC" 0 "open rows with sunset copies pass"
assert_eq "$OUT" "" "open rows with copies print nothing"

# --- replaced + copy present → STALE_COPY
{
  tsv_row 1 "$PLAN:P1" "done:01ARZ3NDEKTSV4RRFFQ69G5FAV"
  tsv_row 2 "$PLAN:P2" "done:abc12345"
} > "$R/s.tsv"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 1 "replaced rows with copies fail"
assert_contains "$OUT" "STALE_COPY P1 $R/hooks/copy.js:1" "names the P1 copy"
assert_contains "$OUT" "STALE_COPY P2 $R/scripts/copy.sh:1" "names the P2 copy"

# --- replaced + copy removed → pass
rm -f "$R/hooks/copy.js" "$R/scripts/copy.sh"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 0 "replaced rows with copies removed pass"
assert_eq "$OUT" "" "removed copies print nothing"

# --- missing row
printf '' > "$R/s.tsv"
echo "# comment only" >> "$R/s.tsv"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 1 "missing rows fail"
assert_contains "$OUT" "MISSING_ROW P1" "missing P1"
assert_contains "$OUT" "MISSING_ROW P2" "missing P2"

# --- duplicate row
{
  tsv_row 1 "$PLAN:P1" open
  tsv_row 2 "$PLAN:P1" "done:abc12345"
  tsv_row 3 "$PLAN:P2" open
} > "$R/s.tsv"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 1 "duplicate P1 fails"
assert_contains "$OUT" "DUP_ROW P1" "names DUP_ROW"
assert_not_contains "$OUT" "DUP_ROW P2" "single P2 is not a duplicate"
assert_not_contains "$OUT" "STALE_COPY" "a duplicate row is not treated as replaced"

# --- bad evidence
{
  tsv_row 1 "$PLAN:P1" done
  tsv_row 2 "$PLAN:P2" "done:"
} > "$R/s.tsv"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 1 "bare done and empty done: fail"
assert_contains "$OUT" "BAD_EVIDENCE P1" "bare done is bad evidence"
assert_contains "$OUT" "BAD_EVIDENCE P2" "empty done: is bad evidence"
{
  tsv_row 1 "$PLAN:P1" "done:deadbeef"
  tsv_row 2 "$PLAN:P2" "done:not-a-ref"
} > "$R/s.tsv"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 1 "hex without a digit and prose fail"
assert_contains "$OUT" "BAD_EVIDENCE P1" "hex run with no digit is bad evidence"
assert_contains "$OUT" "BAD_EVIDENCE P2" "prose evidence is bad"
# a bad row is not replaced, so a copy does not become STALE_COPY
printf '// SUNSET: P1\n' > "$R/hooks/copy.js"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_not_contains "$OUT" "STALE_COPY" "bad evidence does not count as replaced"

# --- COPY_GONE: open row, no copy. P10 must not satisfy P1.
rm -f "$R/hooks/copy.js"
printf '// SUNSET: P10 still lives\n' > "$R/hooks/later.js"
mkdir -p "$R/hooks/tests"
printf '// SUNSET: P1\n' > "$R/hooks/tests/hidden.test.js"
printf '# SUNSET: P2\n' > "$R/scripts/note.md"
{
  tsv_row 1 "$PLAN:P1" open
  tsv_row 2 "$PLAN:P2" "open:waiting"
} > "$R/s.tsv"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 1 "open rows with no real copy fail"
assert_contains "$OUT" "COPY_GONE P1" "P10, tests and md do not count as a P1 copy"
assert_contains "$OUT" "COPY_GONE P2" "markdown is not a P2 copy"

# --- RULE_COPY in a fixture ledger and a fixture hook
{
  tsv_row 1 "$PLAN:P1" open
  tsv_row 2 "$PLAN:P2" open
} > "$R/s.tsv"
printf '// SUNSET: P1\n' > "$R/hooks/copy.js"
printf '# SUNSET: P2\n' > "$R/scripts/copy.sh"
cat > "$R/ledger.sh" <<'EOF'
#!/bin/bash
# info|ack|history is a comment and must not count
kinds='info', 'ack'
echo no-task:done
EOF
printf 'const src = "card|msg|ledger";\n' > "$R/hooks/bind.js"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 1 "rule copies fail"
assert_contains "$OUT" "RULE_COPY $R/ledger.sh:3" "ledger quotes adjacent kinds"
assert_contains "$OUT" "RULE_COPY $R/ledger.sh:4" "ledger no-task:done"
assert_contains "$OUT" "RULE_COPY $R/hooks/bind.js:1" "hook copies card|msg|ledger"
assert_not_contains "$OUT" "RULE_COPY $R/ledger.sh:2" "a comment pipe-list is skipped"

# error-code copy
printf 'if [ "$c" = NT_CARD_EXEC ]; then exit 1; fi\n' > "$R/hooks/bind.js"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_contains "$OUT" "RULE_COPY $R/hooks/bind.js:1" "NT_CARD_EXEC is a rule copy"

# --- a ledger that only calls decision_gate.py passes
cat > "$R/ledger.sh" <<'EOF'
#!/bin/bash
# [no-task: info] lives in a comment
python3 decision_gate.py send --meta "$1"
echo "marker [no-task present"
EOF
rm -f "$R/hooks/bind.js"
run_check --s-lines "$R/s.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 0 "calling decision_gate.py and seeing [no-task is not a copy"
assert_eq "$OUT" "" "clean ledger prints nothing"

# --- exit 2 on missing input
run_check --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 2 "missing --s-lines is a usage error"
run_check --s-lines "$R/s.tsv" --repo "$R"
assert_eq "$RC" 2 "missing --ledger is a usage error"
run_check --s-lines "$R/missing.tsv" --ledger "$R/ledger.sh" --repo "$R"
assert_eq "$RC" 2 "unreadable s-lines is an input error"
run_check --help >/dev/null
assert_eq "$RC" 0 "--help exits 0"

# --- real repo hooks, open rows, clean fixture ledger
{
  tsv_row 1 "$PLAN:P1" open
  tsv_row 2 "$PLAN:P2" open
} > "$TEST_TMP/real.tsv"
cat > "$TEST_TMP/clean-ledger.sh" <<'EOF'
#!/bin/bash
python3 decision_gate.py send --meta "$1"
printf '%s\n' "body has [no-task somewhere"
EOF
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/clean-ledger.sh" --repo "$REPO_ROOT" --plan "$PLAN"
assert_eq "$RC" 0 "real hooks with open rows and a clean ledger pass"
assert_eq "$OUT" "" "real hooks produce no findings"

# --- empty columns keep their position; one row naming both phases counts for both
printf '1\t%s\t\t\topen\n2\t%s\t\t\topen\n' "$PLAN:P1" "$PLAN:P2" > "$TEST_TMP/empty.tsv"
run_check --s-lines "$TEST_TMP/empty.tsv" --ledger "$TEST_TMP/clean-ledger.sh" --repo "$REPO_ROOT"
assert_eq "$RC" 0 "empty task and due columns do not shift status"
{
  tsv_row 1 "$PLAN:P1" open
  tsv_row 2 "$PLAN:P1 $PLAN:P2" open
} > "$TEST_TMP/both.tsv"
run_check --s-lines "$TEST_TMP/both.tsv" --ledger "$TEST_TMP/clean-ledger.sh" --repo "$REPO_ROOT"
assert_contains "$OUT" "DUP_ROW P1" "a row naming both phases still counts for P1"

# source alternatives in any order are still a copy
printf 'case "$s" in card|ledger|msg) : ;; esac\n' > "$TEST_TMP/order-ledger.sh"
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/order-ledger.sh" --repo "$REPO_ROOT"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/order-ledger.sh:1" "reordered source grammar is a copy"

# spaces around the pipe separator are the same copy (shell case patterns)
cat > "$TEST_TMP/spaced-ledger.sh" <<'EOF2'
case "${meta#no-task:}" in info | ack | history | withdrawn | reminder) exit 0;; esac
case "$source" in card | msg | ledger) :;; esac
case "$source" in ledger	|card|  msg) :;; esac
true || ack
EOF2
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/spaced-ledger.sh" --repo "$REPO_ROOT"
assert_eq "$RC" 1 "spaced alternatives fail"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/spaced-ledger.sh:1" "spaced kind list is a copy"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/spaced-ledger.sh:2" "spaced source grammar is a copy"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/spaced-ledger.sh:3" "uneven spacing and tabs are a copy"
assert_not_contains "$OUT" "RULE_COPY $TEST_TMP/spaced-ledger.sh:4" "a shell || is not a list"

# a leading * is a case pattern in shell, and a block-comment line only in C-like files
cat > "$TEST_TMP/star-ledger.sh" <<'EOF3'
case "$x" in
  *no-task:done*) exit 1 ;;
esac
EOF3
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/star-ledger.sh" --repo "$REPO_ROOT"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/star-ledger.sh:2" "a shell case pattern starting with * is scanned"
printf '/*\n * no-task:done is described here\n */\n' > "$TEST_TMP/block-ledger.js"
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/block-ledger.js" --repo "$REPO_ROOT"
assert_not_contains "$OUT" "RULE_COPY $TEST_TMP/block-ledger.js" "a JS block-comment line is still a comment"

# quoted comma-separated source alternatives are a copy too
printf "const sources = ['card', 'msg', 'ledger'];\nS = (\"ledger\",\"card\",\"msg\")\n" > "$TEST_TMP/quoted-ledger.sh"
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/quoted-ledger.sh" --repo "$REPO_ROOT"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/quoted-ledger.sh:1" "quoted source list is a copy"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/quoted-ledger.sh:2" "double-quoted reordered list is a copy"

# quoted single-line case alternatives (pipes, not commas) are a copy
Q="$(mkrepo qcase)"
cat > "$TEST_TMP/qcase-ledger.sh" <<'EOF4'
case "$k" in 'info'|'ack'|'history'|'withdrawn'|'reminder') exit 0;; esac
case "$s" in 'card'|'msg'|'ledger') :;; esac
case "$k" in "info" | "ack" | "history" | "withdrawn" | "reminder") exit 0;; esac
case "$s" in "card" | "msg" | "ledger") :;; esac
EOF4
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/qcase-ledger.sh" --repo "$Q"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/qcase-ledger.sh:1" "quoted kind alternatives are a copy"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/qcase-ledger.sh:2" "quoted source alternatives are a copy"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/qcase-ledger.sh:3" "double-quoted kinds with spaces around the bar are a copy"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/qcase-ledger.sh:4" "double-quoted sources with spaces around the bar are a copy"

# a plain decision_gate.py command is a delegate, not a second copy of the rule
D="$(mkrepo delegate)"
printf "%s\n" "python3 decision_gate.py send --meta 'no-task:ack'" > "$TEST_TMP/delegate-ledger.sh"
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/delegate-ledger.sh" --repo "$D"
assert_not_contains "$OUT" "RULE_COPY $TEST_TMP/delegate-ledger.sh" "a plain decision_gate.py call is not a copy"

# the same call still counts when the line also carries the rule itself
cat > "$TEST_TMP/delegate-mix.sh" <<'EOF5'
case "$m" in no-task:ack) python3 decision_gate.py send;; esac
python3 decision_gate.py send || echo no-task:ack
EOF5
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/delegate-mix.sh" --repo "$D"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/delegate-mix.sh:1" "a case arm that calls decision_gate.py is still a copy"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/delegate-mix.sh:2" "a chained command that echoes the rule is still a copy"

# a ULID starts with 0-7 and stands alone
{
  tsv_row 1 "$PLAN:P1" "done:ZZZZZZZZZZZZZZZZZZZZZZZZZZ"
  tsv_row 2 "$PLAN:P2" "done:8ZZZZZZZZZZZZZZZZZZZZZZZZZ"
} > "$TEST_TMP/overflow.tsv"
run_check --s-lines "$TEST_TMP/overflow.tsv" --ledger "$TEST_TMP/clean-ledger.sh" --repo "$REPO_ROOT"
assert_contains "$OUT" "BAD_EVIDENCE P1" "overflow ULID is bad evidence"
assert_contains "$OUT" "BAD_EVIDENCE P2" "ULID cannot start with 8"

finalize_test
