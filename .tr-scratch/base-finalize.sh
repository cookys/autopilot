#!/usr/bin/env bash
# Gate: a hooks/tests/*.test.sh that sources lib.sh MUST end with finalize_test. Without it
# fail() only appends to an array, the suite exits 0 and prints no PASS/FAIL summary, so it is
# green by construction (campaign-resume-reviewing-phase.test.sh shipped that way).
#
# The allowlist below is the set of pre-existing violators at the time this gate landed. They
# are listed, not fixed, here (each needs its own review that its assertions can go red); the
# list may only shrink. A new suite must not be added to it.
# RED at fdf52225 (negatives ownmid/stubexit, old recognizer):
#   FAIL recognizer rejects the ownmid look-alike: expected '0', got '1'
#   FAIL recognizer rejects the stubexit look-alike: expected '0', got '1'
# RED at 4c3b7a71: with the old 18-entry allowlist (session-mode, calendar-teeth-negative restored)
#   FAIL allowlist holds no suite that now finalizes (shrink the list): expected 'calendar-teeth-negative.test.sh session-mode.test.sh', got ''
#   FAIL [test-suite-finalize-gate] 9 passed, 1 failed
# RED at 8a338ccb (new fixtures against the old recognizer):
#   FAIL recognizer accepts the trapbare shape: expected '1', got '0'
#   FAIL recognizer accepts the trapsq shape / trapdq shape (same)
#   FAIL recognizer rejects the ownxheredoc look-alike: expected '0', got '1'
#   FAIL recognizer rejects the ownxfunc look-alike / ownxecho look-alike (same)
#   FAIL [test-suite-finalize-gate] 14 passed, 6 failed
# RED at 1a19afd3 (ownexit0 fixture vs the exit-0-stripping recognizer):
#   FAIL recognizer rejects the ownexit0 look-alike: expected '0', got '1'
TEST_NAME="test-suite-finalize-gate"
. "$(dirname "$0")/lib.sh"

# Measured 2026-10-03 at 4c3b7a71 (every suite run, tails read). The 10 suites that finalize
# through their own harness (a last-command `[ "$FAIL" -eq 0 ]`, `... || exit 1`, or an exiting
# fail()) left this list: `finalizes()` below recognizes those shapes.
ALLOWLIST="
codex-postcompact-production-live-driver.test.sh
orchestration-eval.test.sh
probe-mutation.test.sh
"
# (autopilot-engine-boundary-resume used to be listed here as ALWAYS-GREEN; it now ends in
# finalize_test and is not on the allowlist.)
# own harness, exits nonzero at its last line (a node driver whose catch sets process.exitCode = 1,
# the suite's final command) — the gate does not try to prove that shape:
#   codex-postcompact-production-live-driver
# mission-terminal-rollover finalizes, but exits 0 early (vacuous) when there is no Mission
# registry; it now prints `SKIP [mission-terminal-rollover] VACUOUS RUN` instead of a green summary.
# own harness, set -e + explicit `exit 1` on each check, no summary line the gate can match:
#   orchestration-eval (exit 1 at its check sites, e.g. lines 627-734)   probe-mutation (exit 1 at 129-202)

# A suite finalizes if it calls finalize_test, or ends in its own nonzero-on-failure path.
# Comment lines never count.
finalizes() {
  local code="$TEST_TMP/finalizes.code"
  grep -avE '^[[:space:]]*#' "$1" > "$code"
  grep -aqE '^[[:space:]]*finalize_test([[:space:]]|$)' "$code" && return 0
  # `trap finalize_test EXIT` (quoted or not) finalizes whenever the suite exits
  grep -aqE "^[[:space:]]*trap[[:space:]]+(finalize_test|'finalize_test'|\"finalize_test\")[[:space:]]+EXIT([[:space:]]|\$)" "$code" && return 0
  # own summary as the LAST command (only then does its status propagate): the bare
  # `[ "$FAIL" -eq 0 ]` or `[ "$FAIL" -eq 0 ] || exit 1`. The same text inside a heredoc stub
  # or an uncalled function is not at the end of the suite, so it never counts.
  # L = last command, P = the one before it. L may be the bare or `|| exit 1` form; a trailing
  # `exit 0` is accepted only after the `|| exit 1` form (strike-writer-wiring) — after the bare
  # form it would mask the failure.
  local L P
  L="$(grep -avE '^[[:space:]]*$' "$code" | tail -n 1)"
  P="$(grep -avE '^[[:space:]]*$' "$code" | tail -n 2 | head -n 1)"
  local bare='^[[:space:]]*\[ "\$\{?FAIL\}?" -eq 0 \][[:space:]]*$'
  local orx='^[[:space:]]*\[ "\$\{?FAIL\}?" -eq 0 \][[:space:]]*\|\|[[:space:]]*exit 1[[:space:]]*$'
  grep -qE "$bare|$orx" <<<"$L" && return 0
  if grep -qE '^[[:space:]]*exit 0[[:space:]]*$' <<<"$L"; then
    grep -qE "$orx" <<<"$P" && return 0
  fi
  # a fail() that itself exits nonzero
  grep -aqE '^fail\(\)[[:space:]]*\{.*exit 1' "$code" && return 0
  return 1
}

violators=""
stale=""
# Fast path (one grep each over all suites instead of ~6 forks per suite): files whose
# non-comment lines call finalize_test / trap it on EXIT finalize by the same two regexes that
# finalizes() tries first (both anchor at line start, so comment lines cannot match). Only the
# rest go through the per-file recognizer. Portable ERE only (no grep -P); lists are NUL-delimited
# so a checkout path with a space stays one element; grep status 2 (scan error) fails the gate
# instead of reading as "no suite found".
# A shard counts when it sources lib.sh directly or through a shared lib/*-prelude.sh.
SRC_PAT='(\.|source)[[:space:]]+.*(lib|lib/[a-z-]+-prelude)\.sh'
scan_suites() { # <dir>: sets violators / stale for the *.test.sh under <dir>; returns 2 on a scan error
  local dir="$1" fin_file src_file rc f name
  violators=""; stale=""
  fin_file="$TEST_TMP/scan-fin.lst"; src_file="$TEST_TMP/scan-src.lst"
  grep -alZE "^[[:space:]]*finalize_test([[:space:]]|\$)|^[[:space:]]*trap[[:space:]]+(finalize_test|'finalize_test'|\"finalize_test\")[[:space:]]+EXIT([[:space:]]|\$)" "$dir"/*.test.sh > "$fin_file"; rc=$?
  [ "$rc" -le 1 ] || return 2
  grep -alZE "^[[:space:]]*$SRC_PAT|^[[:space:]]*[^#[:space:]].*[;&[:space:]]$SRC_PAT" "$dir"/*.test.sh > "$src_file"; rc=$?
  [ "$rc" -le 1 ] || return 2
  local FIN_NL ALLOW_NL
  FIN_NL=$'\n'"$(tr '\0' '\n' < "$fin_file")"$'\n'; ALLOW_NL=$'\n'"${ALLOWLIST#$'\n'}"
  while IFS= read -r -d '' f; do
    name="${f##*/}"
    [ "$name" = "test-suite-finalize-gate.test.sh" ] && continue
    if [[ "$FIN_NL" == *$'\n'"$f"$'\n'* ]] || finalizes "$f"; then
      [[ "$ALLOW_NL" == *$'\n'"$name"$'\n'* ]] && stale="$stale $name"
      continue
    fi
    [[ "$ALLOW_NL" == *$'\n'"$name"$'\n'* ]] || violators="$violators $name"
  done < "$src_file"
}
scan_suites "$REPO_ROOT/hooks/tests"; assert_eq "0" "$?" "suite scan completes without a grep error"

assert_eq "" "${violators# }" "every lib.sh suite calls finalize_test (or is on the frozen allowlist)"
assert_eq "" "${stale# }" "allowlist holds no suite that now finalizes (shrink the list)"

# --- the recognizer itself: shapes that finalize, and look-alikes that do not -------------
mk() { printf '%s\n' "$2" > "$TEST_TMP/$1.sh"; }
mk fin 'finalize_test'
mk own '[ "$FAIL" -eq 0 ]'
mk ownx '[ "$FAIL" -eq 0 ] || exit 1'
mk failexit 'fail() { echo "FAIL: $*" >&2; exit 1; }'
mk ownmid '[ "$FAIL" -eq 0 ]
echo done'
mk stubexit 'cat > stub.js <<EOF
process.exitCode = 1;
EOF
assert_eq 1 1 "accumulates"'
mk bare 'assert_eq 1 1 "only accumulates"
echo "all assertions passed"'
mk commented '# finalize_test
#   [ "$FAIL" -eq 0 ]'
mk printonly 'printf "%d passed, %d failed\n" "$PASS" "$FAIL"'
mk trapbare 'trap finalize_test EXIT
assert_eq 1 1 "accumulates"'
mk trapsq "trap 'finalize_test' EXIT
assert_eq 1 1 \"accumulates\""
mk trapdq 'trap "finalize_test" EXIT
assert_eq 1 1 "accumulates"'
mk traponother 'trap cleanup EXIT
assert_eq 1 1 "accumulates"'
mk trapcomment '# trap finalize_test EXIT
assert_eq 1 1 "accumulates"'
mk ownxexit0 '[ "$FAIL" -eq 0 ] || exit 1
exit 0'
mk ownxecho '[ "$FAIL" -eq 0 ] || exit 1
echo done
exit 0'
mk ownexit0 '[ "$FAIL" -eq 0 ]
exit 0'
mk ownxheredoc 'cat > stub.sh <<EOF
[ "$FAIL" -eq 0 ] || exit 1
EOF
assert_eq 1 1 "accumulates"'
mk ownxfunc 'never_called() {
  [ "$FAIL" -eq 0 ] || exit 1
}
assert_eq 1 1 "accumulates"'
for n in fin own ownx ownxexit0 failexit trapbare trapsq trapdq; do
  finalizes "$TEST_TMP/$n.sh"; assert_eq "0" "$?" "recognizer accepts the $n shape"
done
for n in bare commented printonly ownmid stubexit traponother trapcomment ownexit0 ownxecho ownxheredoc ownxfunc; do
  finalizes "$TEST_TMP/$n.sh"; assert_eq "1" "$?" "recognizer rejects the $n look-alike"
done
# NC (split shards): a shard that sources a prelude but dropped its finalize_test is reported; one
# that finalizes is not; a checkout path containing a space stays one element; a scan error is not "clean".
SPLIT_FX="$TEST_TMP/split fx dir"
mkdir -p "$SPLIT_FX"
printf '%s\n' '. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"' 'assert_eq 1 1 "x"' > "$SPLIT_FX/nofin-part2.test.sh"
printf '%s\n' '. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"' 'assert_eq 1 1 "x"' 'finalize_test' > "$SPLIT_FX/fin-part3.test.sh"
printf '%s\n' '# . "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"' 'assert_eq 1 1 "x"' > "$SPLIT_FX/comment-part4.test.sh"
scan_suites "$SPLIT_FX"; assert_eq "0" "$?" "split-shard fixture scan completes"
assert_eq "nofin-part2.test.sh" "${violators# }" "a prelude-sourcing shard without finalize_test is a violator (finalizer kept, comment ignored, spaced path intact)"
scan_suites "$TEST_TMP/no-such-dir" 2>/dev/null; assert_eq "2" "$?" "a scan error is reported, not read as an empty result"
finalize_test
