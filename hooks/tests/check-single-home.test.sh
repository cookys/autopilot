# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# check-single-home.sh — successor ledger rows vs SUNSET copies, and no second
# copy of the decision-binding rules. Temp fixtures only.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/check-single-home.sh"
PLAN=01M8N6G38TY925JJQHW14JSVAD

mkrepo() {
  local r="$TEST_TMP/$1"
  mkdir -p "$r/hooks" "$r/scripts"
  printf "// clean guard\n" > "$r/hooks/decision-gate-guard.js"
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

# --- a ledger that only calls decision_gate.py passes
printf '// SUNSET: P1\n' > "$R/hooks/copy.js"
printf '# SUNSET: P2\n' > "$R/scripts/copy.sh"
cat > "$R/ledger.sh" <<'EOF'
#!/bin/bash
# [no-task: info] lives in a comment
python3 decision_gate.py send --meta "$1"
echo "marker [no-task present"
EOF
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
assert_contains "$OUT" "RULE_COPY $TEST_TMP/block-ledger.js:2" "a JS block-comment line is scanned (expected over-report)"

# --- exactly two files: the --ledger path and hooks/decision-gate-guard.js
TWO="$(mkrepo two-files)"
{
  tsv_row 1 "$PLAN:P1" open
  tsv_row 2 "$PLAN:P2" open
} > "$TWO/s.tsv"
printf '// SUNSET: P1\n' > "$TWO/hooks/copy.js"
printf '# SUNSET: P2\n' > "$TWO/scripts/copy.sh"
cat > "$TWO/ledger.sh" <<'EOF'
#!/bin/bash
# info|ack|history in a comment is scanned too (expected over-report)
echo no-task:done
EOF
printf 'const src = "card|msg|ledger";\n' > "$TWO/hooks/decision-gate-guard.js"
printf 'const src = "card|msg|ledger";\n' > "$TWO/hooks/other.js"
run_check --s-lines "$TWO/s.tsv" --ledger "$TWO/ledger.sh" --repo "$TWO"
assert_eq "$RC" 1 "a copy in the ledger or the guard fails"
assert_contains "$OUT" "RULE_COPY $TWO/ledger.sh:3" "ledger copy is RULE_COPY"
assert_contains "$OUT" "RULE_COPY $TWO/hooks/decision-gate-guard.js:1" "guard copy is RULE_COPY"
assert_not_contains "$OUT" "RULE_COPY $TWO/hooks/other.js" "another hook is not scanned"
assert_contains "$OUT" "RULE_COPY $TWO/ledger.sh:2" "a comment line is scanned (expected over-report)"

# a ULID starts with 0-7 and stands alone
{
  tsv_row 1 "$PLAN:P1" "done:ZZZZZZZZZZZZZZZZZZZZZZZZZZ"
  tsv_row 2 "$PLAN:P2" "done:8ZZZZZZZZZZZZZZZZZZZZZZZZZ"
} > "$TEST_TMP/overflow.tsv"
run_check --s-lines "$TEST_TMP/overflow.tsv" --ledger "$TEST_TMP/clean-ledger.sh" --repo "$REPO_ROOT"
assert_contains "$OUT" "BAD_EVIDENCE P1" "overflow ULID is bad evidence"
assert_contains "$OUT" "BAD_EVIDENCE P2" "ULID cannot start with 8"

# a JS line starting with # (private field) is code, not a comment
printf 'class A { }\n#x = "no-task:done";\n' > "$TEST_TMP/hash-ledger.js"
run_check --s-lines "$TEST_TMP/real.tsv" --ledger "$TEST_TMP/hash-ledger.js" --repo "$REPO_ROOT"
assert_contains "$OUT" "RULE_COPY $TEST_TMP/hash-ledger.js:2" "a JS line starting with # is scanned"

# an unreadable guard is exit 2, never a silent pass
UNR="$(mkrepo unreadable-guard)"
printf 'no-task:done\n' > "$UNR/hooks/decision-gate-guard.js"
chmod 000 "$UNR/hooks/decision-gate-guard.js"
{ tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$UNR/s.tsv"
printf 'echo ok\n' > "$UNR/ledger.sh"
if [ "$(id -u)" -ne 0 ]; then
  run_check --s-lines "$UNR/s.tsv" --ledger "$UNR/ledger.sh" --repo "$UNR"
  assert_eq "$RC" 2 "unreadable guard exits 2"
fi
chmod 644 "$UNR/hooks/decision-gate-guard.js"


# --- scan-input-fail-open: a missing guard is exit 2, never a silent pass
NOG="$(mkrepo missing-guard)"
rm -f "$NOG/hooks/decision-gate-guard.js"
{ tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$NOG/s.tsv"
printf 'echo ok\n' > "$NOG/ledger.sh"
printf '// SUNSET: P1 x\n# SUNSET: P2 x\n' > "$NOG/hooks/c.js"
run_check --s-lines "$NOG/s.tsv" --ledger "$NOG/ledger.sh" --repo "$NOG"
assert_eq "$RC" 2 "missing guard exits 2"
assert_contains "$(cat "$TEST_TMP/err")" "unreadable" "missing guard says unreadable"

# unreadable file or directory under hooks/ is exit 2
if [ "$(id -u)" -ne 0 ]; then
  UF="$(mkrepo unreadable-sunset)"
  { tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$UF/s.tsv"
  printf 'echo ok\n' > "$UF/ledger.sh"
  printf '// SUNSET: P1 x\n# SUNSET: P2 x\n' > "$UF/hooks/c.js"
  printf '// SUNSET: P1 x\n' > "$UF/hooks/locked.js"
  chmod 000 "$UF/hooks/locked.js"
  run_check --s-lines "$UF/s.tsv" --ledger "$UF/ledger.sh" --repo "$UF"
  assert_eq "$RC" 2 "unreadable hook file exits 2"
  chmod 644 "$UF/hooks/locked.js"
  mkdir "$UF/hooks/sub"; chmod 000 "$UF/hooks/sub"
  run_check --s-lines "$UF/s.tsv" --ledger "$UF/ledger.sh" --repo "$UF"
  assert_eq "$RC" 2 "unlistable directory exits 2"
  chmod 755 "$UF/hooks/sub"
fi

# --- comments are not parsed: the whole line is scanned; a rule key in a comment FAILS (intended over-report)
CM="$(mkrepo comments)"
{ tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$CM/s.tsv"
printf 'echo ok\n' > "$CM/ledger.sh"
printf '// SUNSET: P1 x\n# SUNSET: P2 x\n' > "$CM/hooks/c.js"
cat > "$CM/hooks/decision-gate-guard.js" <<'EOF'
/* open comment
 no-task:ack inside block, skipped
*/ const a = "no-task:done";
const b = 1; /* x */ const c = "KEY_MISSING";
*  no-task:info on a star-led line is code, not a comment
/* one */ /* two */ const d = "NT_NO_";
EOF
run_check --s-lines "$CM/s.tsv" --ledger "$CM/ledger.sh" --repo "$CM"
assert_eq "$RC" 1 "every line, comment or code, is scanned"
assert_contains "$OUT" "RULE_COPY $CM/hooks/decision-gate-guard.js:2" "text inside a block comment is scanned (expected over-report)"
assert_contains "$OUT" "RULE_COPY $CM/hooks/decision-gate-guard.js:3" "code after */ on the closing line is scanned"
assert_contains "$OUT" "RULE_COPY $CM/hooks/decision-gate-guard.js:4" "code after a leading /* x */ is scanned"
assert_contains "$OUT" "RULE_COPY $CM/hooks/decision-gate-guard.js:5" "a star-led line is not dropped"
assert_contains "$OUT" "RULE_COPY $CM/hooks/decision-gate-guard.js:6" "two block comments then code is scanned"

# a *.test.js fixture outside any tests directory is not a SUNSET copy
STJ="$(mkrepo test-js-outside)"
{ tsv_row 1 "$PLAN:P1" "done:abc12345"; tsv_row 2 "$PLAN:P2" "done:abc12345"; } > "$STJ/s.tsv"
printf 'echo ok\n' > "$STJ/ledger.sh"
printf '// SUNSET: P1 x\n' > "$STJ/hooks/foo.test.js"
printf '// SUNSET: P2 x\n' > "$STJ/scripts/bar.test.js"
run_check --s-lines "$STJ/s.tsv" --ledger "$STJ/ledger.sh" --repo "$STJ"
assert_eq "$RC" 0 "*.test.js outside tests/ is excluded from SUNSET copies"
assert_not_contains "$OUT" "STALE_COPY" "no stale copy from a test fixture"

# Reverse: check-single-home renices once and never overlaps finds.
# Dropping renice, or starting a second find before the first returns, fails these.
CAPBIN="$(mktemp -d)"
CAPLOG="$TEST_TMP/cap-log"
: > "$CAPLOG"
cat > "$CAPBIN/renice" <<'EOF'
#!/bin/sh
printf 'renice %s\n' "$*" >> "$CAPLOG"
exit 0
EOF
cat > "$CAPBIN/ionice" <<'EOF'
#!/bin/sh
printf 'ionice %s\n' "$*" >> "$CAPLOG"
exit 0
EOF
cat > "$CAPBIN/find" <<'EOF'
#!/bin/sh
dir="${CAP_FIND_DIR:?}"
exec 9>>"$dir/lock"
flock 9
cur=$(cat "$dir/cur" 2>/dev/null || echo 0)
cur=$((cur + 1))
echo "$cur" > "$dir/cur"
max=$(cat "$dir/max" 2>/dev/null || echo 0)
if [ "$cur" -gt "$max" ]; then echo "$cur" > "$dir/max"; fi
flock -u 9
sleep 0.2
/usr/bin/find "$@"
rc=$?
exec 9>>"$dir/lock"
flock 9
cur=$(cat "$dir/cur")
echo $((cur - 1)) > "$dir/cur"
flock -u 9
exit "$rc"
EOF
chmod 755 "$CAPBIN/renice" "$CAPBIN/ionice" "$CAPBIN/find"
CAPDIR="$TEST_TMP/find-cap"
mkdir -p "$CAPDIR"
echo 0 > "$CAPDIR/cur"
echo 0 > "$CAPDIR/max"
NR="$(mkrepo nice-scan)"
{ tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$NR/s.tsv"
printf 'echo ok\n' > "$NR/ledger.sh"
printf '// SUNSET: P1 x\n# SUNSET: P2 x\n' > "$NR/hooks/c.js"
PATH="$CAPBIN:$PATH" CAPLOG="$CAPLOG" CAP_FIND_DIR="$CAPDIR" \
  "$SCRIPT" --s-lines "$NR/s.tsv" --ledger "$NR/ledger.sh" --repo "$NR" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
RC=$?
OUT=$(cat "$TEST_TMP/out")
assert_eq "$RC" 0 "renice wrappers still pass an open scan"
assert_eq "$(grep -c '^renice ' "$CAPLOG")" 1 "renice runs once"
assert_contains "$(cat "$CAPLOG")" "renice -n 19 -p" "default nice is 19"
assert_contains "$(cat "$CAPLOG")" "ionice -c 3 -p" "ionice class 3 when ionice is on PATH"
assert_eq "$(cat "$CAPDIR/max")" 1 "finds do not overlap"
: > "$CAPLOG"
echo 0 > "$CAPDIR/cur"
echo 0 > "$CAPDIR/max"
PATH="$CAPBIN:$PATH" CAPLOG="$CAPLOG" CAP_FIND_DIR="$CAPDIR" AUTOPILOT_SINGLE_HOME_NICE=7 \
  "$SCRIPT" --s-lines "$NR/s.tsv" --ledger "$NR/ledger.sh" --repo "$NR" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
RC=$?
OUT=$(cat "$TEST_TMP/out")
assert_eq "$RC" 0 "nice override still passes"
assert_contains "$(cat "$CAPLOG")" "renice -n 7 -p" "AUTOPILOT_SINGLE_HOME_NICE overrides renice"
rm -rf "$CAPBIN"

# template literal spanning lines: a lone /* inside it cannot hide later rules
TL="$(mkrepo template)"
{ tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$TL/s.tsv"
printf 'echo ok\n' > "$TL/ledger.sh"
printf '// SUNSET: P1 x\n# SUNSET: P2 x\n' > "$TL/hooks/c.js"
cat > "$TL/hooks/decision-gate-guard.js" <<'EOF'
const t = `
/*
`;
const real = "no-task:done";
EOF
run_check --s-lines "$TL/s.tsv" --ledger "$TL/ledger.sh" --repo "$TL"
assert_eq "$RC" 1 "a /* inside a template literal does not hide later rules"
assert_contains "$OUT" "RULE_COPY $TL/hooks/decision-gate-guard.js:4" "rule after the template literal is caught"

# directories are not valid inputs
DI="$(mkrepo dir-inputs)"
{ tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$DI/s.tsv"
printf 'echo ok\n' > "$DI/ledger.sh"
mkdir "$DI/adir"
run_check --s-lines "$DI/adir" --ledger "$DI/ledger.sh" --repo "$DI"
assert_eq "$RC" 2 "directory as --s-lines exits 2"
run_check --s-lines "$DI/s.tsv" --ledger "$DI/adir" --repo "$DI"
assert_eq "$RC" 2 "directory as --ledger exits 2"
rm -f "$DI/hooks/decision-gate-guard.js"; mkdir "$DI/hooks/decision-gate-guard.js"
run_check --s-lines "$DI/s.tsv" --ledger "$DI/ledger.sh" --repo "$DI"
assert_eq "$RC" 2 "directory as guard exits 2"

# a rule key inside // and /* */ comments is a finding (intended over-report, never a miss)
CO="$(mkrepo comment-overreport)"
{ tsv_row 1 "$PLAN:P1" open; tsv_row 2 "$PLAN:P2" open; } > "$CO/s.tsv"
printf 'echo ok\n' > "$CO/ledger.sh"
printf '// SUNSET: P1 x\n# SUNSET: P2 x\n' > "$CO/hooks/c.js"
printf '// KEY_MISSING in a line comment\n/* NT_NO_ in a block comment */\n' > "$CO/hooks/decision-gate-guard.js"
run_check --s-lines "$CO/s.tsv" --ledger "$CO/ledger.sh" --repo "$CO"
assert_eq "$RC" 1 "rule keys inside comments FAIL (intended over-report)"
assert_contains "$OUT" "RULE_COPY $CO/hooks/decision-gate-guard.js:1" "line comment with a key is flagged"
assert_contains "$OUT" "RULE_COPY $CO/hooks/decision-gate-guard.js:2" "block comment with a key is flagged"

# a SUNSET copy reached only through a symlink is still a copy; a symlink loop is exit 2
SL="$(mkrepo symlink)"
{ tsv_row 1 "$PLAN:P1" "done:abc12345"; tsv_row 2 "$PLAN:P2" "done:abc12345"; } > "$SL/s.tsv"
printf 'echo ok\n' > "$SL/ledger.sh"
mkdir "$SL/elsewhere"
printf '// SUNSET: P1 x\n' > "$SL/elsewhere/real.js"
ln -s ../elsewhere/real.js "$SL/hooks/link.js"
run_check --s-lines "$SL/s.tsv" --ledger "$SL/ledger.sh" --repo "$SL"
assert_eq "$RC" 1 "a SUNSET copy behind a symlink fails"
assert_contains "$OUT" "STALE_COPY P1 $SL/hooks/link.js:1" "symlinked copy is reported"
rm -f "$SL/hooks/link.js"
ln -s . "$SL/scripts/loop"
run_check --s-lines "$SL/s.tsv" --ledger "$SL/ledger.sh" --repo "$SL"
assert_eq "$RC" 2 "a symlink loop exits 2"

finalize_test
