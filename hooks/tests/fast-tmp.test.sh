#!/usr/bin/env bash
# fast-tmp.test.sh — scripts/lib/fast-tmp.sh: the TMPDIR default and the /run/user relocation.
#
# The lib points an unset or plain-/tmp TMPDIR at the host fast data disk (fast-root/tmp).
# Gap 3 (amended on the ticket 2026-12-14, Fleet-Task 01M9TH43500T3NVNW7517GKB3V): the dispatch
# sandbox masks /run/user (bwrap --tmpfs), so a caller-placed TMPDIR under /run/user is invisible
# inside the sandbox — the lib REPLACES it with the fast-root alternate instead of handing the
# sandbox a path it cannot see. No usable fast root => keep the (masked) value but warn loudly on
# stderr: degrade, never block a dispatch.
#
# Hermetic by construction: AUTOPILOT_FAST_ROOT is pinned to a TEST_TMP fixture and HOME to a
# fresh fixture dir (the saved/restored env-pin pattern, as in dispatch-hetero-local-default.test
# .sh), so the host's real ~/.config/autopilot/fast-root is never read and no case depends on it.
# Every case runs the lib in a SUBSHELL: the export the lib performs dies with it, the suite's
# own TMPDIR (HOOK_TMPDIR) is never touched.
. "$(dirname "$0")/lib.sh"

FAST_TMP_LIB="$REPO_ROOT/scripts/lib/fast-tmp.sh"
assert_file_exists "$FAST_TMP_LIB" "the fast-tmp lib exists"

# ---- fixtures -------------------------------------------------------------------------------------
FAST_FIXTURES="$TEST_TMP/fast-tmp-fixtures"
mkdir -p "$FAST_FIXTURES/home"
_FAST_ROOT_PREV="${AUTOPILOT_FAST_ROOT-}"
_FAST_PIN="$TEST_TMP/fast-root-pin"
mkdir -p "$_FAST_PIN"; chmod 700 "$_FAST_PIN"
_HOME_PREV="${HOME-}"
export HOME="$FAST_FIXTURES/home"          # no ~/.config/autopilot/fast-root under the fixture

# The fake masked-style dir the relocation case models. Created INSIDE the fixture root (never
# touched by the lib itself) so the case needs no real /run/user permissions: the lib matches
# the /run/user PREFIX the sandbox masks.
FAKE_RUN_USER="/run/user/$(id -u)/scratch"

# run_fast_tmp <tmpdir-value> <pin|off> — source the lib and call the entrypoint in a subshell.
# The resulting TMPDIR lands in $TEST_TMP/fast-tmp.out (the function echoes it on stdout); the
# lib's stderr lands in $TEST_TMP/fast-tmp.err for the caller to read. Separate channels: the
# value and the warning must never be conflated by one capture.
run_fast_tmp() { # <tmpdir-value> <mode: pin|off>
  local tmpval="$1" mode="${2:-pin}"
  (
    export TMPDIR="$tmpval"
    if [ "$mode" = pin ]; then export AUTOPILOT_FAST_ROOT="$_FAST_PIN"
    else export AUTOPILOT_FAST_ROOT=off; fi
    # shellcheck disable=SC1090
    . "$FAST_TMP_LIB"
    autopilot_fast_tmp_default
    printf '%s' "${TMPDIR:-}"
  ) >"$TEST_TMP/fast-tmp.out" 2>"$TEST_TMP/fast-tmp.err"
  cat "$TEST_TMP/fast-tmp.out"
}

# ---- case 1: gap 3 — a TMPDIR under /run/user is relocated to the fast-root alternate ----------
out="$(run_fast_tmp "$FAKE_RUN_USER" pin)"
assert_eq "$out" "$_FAST_PIN/tmp" "gap3: a /run/user TMPDIR is replaced by <fast-root>/tmp"
assert_file_exists "$_FAST_PIN/tmp" "gap3: the fast-root alternate tmp/ is created"

# ---- case 2: negative control — fast root off: the masked value is KEPT, with a loud warning -----
# The lib must never block a dispatch: degradation keeps the caller's value and says so on
# stderr. RED pre-fix: HEAD's case statement had no /run/user branch at all, so this case kept
# the value SILENTLY — the warning assertions are the ones that fail on the mutant.
run_fast_tmp "$FAKE_RUN_USER" off >/dev/null
err="$(cat "$TEST_TMP/fast-tmp.err")"
assert_eq "$(cat "$TEST_TMP/fast-tmp.out")" "$FAKE_RUN_USER" \
  "gap3 negative control: fast root off keeps the masked value (degrade, never block)"
assert_contains "$err" "TMPDIR=$FAKE_RUN_USER" "gap3 negative control: the warning names the kept value"
assert_contains "$err" "/run/user" "gap3 negative control: the warning says why (the sandbox masks it)"

# ---- case 3: an explicit non-/tmp, non-/run/user TMPDIR is never touched -------------------------
out="$(run_fast_tmp "$TEST_TMP/explicit-scratch" pin)"
assert_eq "$out" "$TEST_TMP/explicit-scratch" "explicit TMPDIR outside /tmp and /run/user is untouched"

# ---- case 4: an unset / plain /tmp TMPDIR still lands on the fast-root alternate ----------------
out="$(run_fast_tmp "" pin)"
assert_eq "$out" "$_FAST_PIN/tmp" "unset TMPDIR still defaults to <fast-root>/tmp"
out="$(run_fast_tmp "/tmp" pin)"
assert_eq "$out" "$_FAST_PIN/tmp" "plain /tmp TMPDIR still defaults to <fast-root>/tmp"

# ---- case 5: a fast root that is not a directory degrades instead of failing ----------------------
# autopilot_fast_root requires a writable DIRECTORY: a regular file at the pin path fails the
# -d check, so the relocation warns and keeps the value. Root-safe (unlike a 0500 dir, which
# root can still write): the same degrade path as off, reached through a broken root.
_BROKEN_PIN="$TEST_TMP/fast-root-broken"
printf 'not a directory\n' > "$_BROKEN_PIN"
(
  export TMPDIR="$FAKE_RUN_USER" AUTOPILOT_FAST_ROOT="$_BROKEN_PIN"
  # shellcheck disable=SC1090
  . "$FAST_TMP_LIB"
  autopilot_fast_tmp_default
  printf '%s' "${TMPDIR:-}"
) >"$TEST_TMP/fast-tmp-broken.out" 2>"$TEST_TMP/fast-tmp-broken.err"
assert_eq "$(cat "$TEST_TMP/fast-tmp-broken.out")" "$FAKE_RUN_USER" \
  "non-directory fast root: the value is kept (degrade, never block)"
assert_contains "$(cat "$TEST_TMP/fast-tmp-broken.err")" "no fast-root alternate" \
  "non-directory fast root: the warning fires"

# ---- case 6: hooks/tests/run.sh adopts the fast-tmp default before its first mktemp ------
# Structural only: the umbrella runner's own scratch must land on the fast disk too, and
# an explicit TMPDIR must survive (the lib guarantees that; here we only pin the wiring
# order — source + call, both before the first mktemp in the file).
RUN_SH="$REPO_ROOT/hooks/tests/run.sh"
assert_file_exists "$RUN_SH" "hooks/tests/run.sh exists"
_src_line="$(grep -nE '^\[ -r .*\. .*fast-tmp\.sh' "$RUN_SH" | head -1 | cut -d: -f1)"
_call_line="$(grep -n 'autopilot_fast_tmp_default' "$RUN_SH" | head -1 | cut -d: -f1)"
_first_mktemp="$(grep -nE '\$\(mktemp|^[[:space:]]*mktemp ' "$RUN_SH" | head -1 | cut -d: -f1)"
[ -n "$_src_line" ] && [ -n "$_call_line" ] && [ -n "$_first_mktemp" ] \
  || fail "run.sh is missing the fast-tmp source/call or any mktemp (src=$_src_line call=$_call_line mktemp=$_first_mktemp)"
[ "$_src_line" -lt "$_first_mktemp" ] && [ "$_call_line" -lt "$_first_mktemp" ] \
  || fail "run.sh sources fast-tmp.sh and calls autopilot_fast_tmp_default only after its first mktemp (src=$_src_line call=$_call_line mktemp=$_first_mktemp)"
assert_contains "$(sed -n "${_src_line}p" "$RUN_SH")" 'fast-tmp.sh' "run.sh sources scripts/lib/fast-tmp.sh"

# ---- restore -------------------------------------------------------------------------------------
if [ -n "${_FAST_ROOT_PREV+set}" ]; then export AUTOPILOT_FAST_ROOT="$_FAST_ROOT_PREV"
else unset AUTOPILOT_FAST_ROOT; fi
if [ -n "${_HOME_PREV+set}" ]; then export HOME="$_HOME_PREV"
else unset HOME; fi

finalize_test