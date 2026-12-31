#!/usr/bin/env bash
# scripts/tests/ticket-run-test-gate.test.sh — TICKET_RUN_TEST_GATE_CMD
# (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2): a fleet or hangar target repo gates
# the ticket-run tests step with its own command (e.g. `bash
# deploy/gate-select.sh`) instead of the autopilot affected-suites selection.
#
# Acceptance (negative control each):
#   (a) a custom gate that exits 0 passes the run even when the autopilot
#       default would select 0 suites ("empty suites is not a pass"), and the
#       default gate never runs; the custom gate sees GATE_WORKTREE, GATE_BASE
#       and the worktree path as $1
#   (b) a custom gate that exits 3 ends the run red with rc=3 — the custom rc
#       is authoritative: the --known-red deduction never runs under it
#   (b2) a custom gate whose output matches the affected-suites red contract
#        and is listed in --known-red is NOT absorbed (deduction skipped)
#   (c) no gate configured + an empty-suites log: red (exit 1 unchanged) AND
#       the explicit "no test gate configured: set TICKET_RUN_TEST_GATE_CMD
#       ..." line on stderr and in the detail
#   (d) a configured gate whose first word does not resolve: red with the
#       test_gate_cmd_not_found reason, before any gate runs
#   (i) a custom gate outlasting the default tests limit (shrunk to 1s in a
#       copy of the script) passes under the gate's own default limit
#   (j) a custom gate outlasting TICKET_RUN_TEST_GATE_TIMEOUT is red rc=124,
#       set in env or in the lane-pipe seat config
#   (k) with no custom gate the tests limit is unchanged: the gate variable
#       does not widen it
#
# Fixture stubs fleet (prelude) and the suites gate; the custom gate is a local
# stub script. No real ticket, merge, engine, or fleet.
__HERE="$(cd "$(dirname "$0")/../.." && pwd)"
export TEST_NAME="ticket-run-test-gate"
SCRIPT="$__HERE/scripts/ticket-run.sh"
. "$__HERE/hooks/tests/lib.sh"
. "$__HERE/hooks/tests/lib/ticket-run-prelude.sh"

# ---- farm: SELF_DIR/ticket-run.sh is the copy under test; siblings stay real ----
FARM="$TEST_TMP/farm-scripts"
mkdir -p "$FARM"
cp "$__HERE/scripts/ticket-run.sh" "$FARM/ticket-run.sh"
chmod +x "$FARM/ticket-run.sh"
for _name in "$__HERE/scripts"/*; do
  _base="$(basename "$_name")"
  [ "$_base" = "ticket-run.sh" ] && continue
  ln -s "$_name" "$FARM/$_base"
done
unset _name _base
SCRIPT="$FARM/ticket-run.sh"

# The autopilot default gate on a repo whose diff selects zero suites: the
# affected-suites.js emptyFail contract line, exit 1 (every non-prose diff).
EMPTY_SUITES="$TEST_TMP/empty-suites.js"
cat > "$EMPTY_SUITES" <<'EMPTY'
process.stdout.write('empty suites is not a pass: not every changed file is documentation\n');
process.exit(1);
EMPTY

# The custom gate stub: records its contract env (GATE_WORKTREE / GATE_BASE)
# and its arguments, optionally cat's a planted output file, exits per GATE_STUB_RC.
GATE_STUB="$TEST_TMP/gate-stub.sh"
cat > "$GATE_STUB" <<'GATE'
#!/usr/bin/env bash
printf 'worktree=%s\nbase=%s\nargc=%s\nargs=%s\n' "${GATE_WORKTREE:-}" "${GATE_BASE:-}" "$#" "$*" >> "${GATE_CALLS:?}"
[[ -n ${GATE_OUT_FILE:-} ]] && cat "$GATE_OUT_FILE"
[[ -n ${GATE_SLEEP:-} ]] && sleep "$GATE_SLEEP"
exit "${GATE_STUB_RC:-0}"
GATE
chmod +x "$GATE_STUB"
GATE_CALLS="$TEST_TMP/gate-calls.log"
: > "$GATE_CALLS"
export GATE_CALLS

run_gate() { # <repo> <out> [extra ticket-run args...]
  # Contract env (TICKET_RUN_TEST_GATE_CMD, GATE_STUB_RC, GATE_OUT_FILE, ...)
  # is passed by the caller as VAR=val run_gate ... and reaches the subshell.
  local repo="$1" out="$2"; shift 2
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  : > "$TEST_TMP/resolve-calls.log"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log" "$TEST_TMP/resolve-review-count"
  (
    cd "$repo" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
      TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
      TICKET_RUN_HETERO="$FAKE_HETERO" \
      TICKET_RUN_REVIEW="$FAKE_REVIEW" \
      TICKET_RUN_SUITES="$EMPTY_SUITES" \
      TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
      TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
      TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
      TICKET_RUN_REPO="$repo" \
      TICKET_RUN_BRANCH="feat/ticket" \
      TICKET_RUN_FLEET="$FLEET_ID" \
      bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
        --repo-root "$repo" --out "$out" --no-push "$@"
  ) >"$TEST_TMP/gate.out" 2>"$TEST_TMP/gate.err"
  TICKET_RC=$?
  # Capture BEFORE any further command: $? must be read immediately.
  TICKET_ERR="$(cat "$TEST_TMP/gate.err")"
}

gate_env_line() { # <key> — last recorded value of <key> in $GATE_CALLS
  local line
  line="$(grep "^$1=" "$GATE_CALLS" 2>/dev/null | tail -1 || true)"
  printf '%s' "${line#*=}"
}

# ---- (a) custom gate exit 0 passes when the default gate would select 0 ----
make_repo gate_pass
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_A="$TEST_TMP/state-a.json"
TICKET_RUN_TEST_GATE_CMD="bash $GATE_STUB" GATE_STUB_RC=0 \
  run_gate "$WORK" "$STATE_A"
assert_eq "$TICKET_RC" "0" "custom gate exit 0: run exits 0"
assert_eq "$(jfield "$(cat "$STATE_A")" terminal)" "merged" "custom gate exit 0: terminal merged"
assert_neq "$(gate_env_line worktree)" "" "custom gate: GATE_WORKTREE was set"
assert_eq "$(gate_env_line argc)" "0" "custom gate: nothing is appended to the command"
assert_eq "$(gate_env_line base)" "origin/develop" "custom gate: GATE_BASE carries the run base"
if grep -q 'SHOW_CURRENT' "$TEST_TMP/fake-args.txt"; then
  fail "custom gate: the default suites gate still ran (args: $(tr '\n' ' ' < "$TEST_TMP/fake-args.txt"))"
fi

# ---- (b) custom gate exit 3 -> red rc=3 (custom rc authoritative) ----
make_repo gate_red3
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_B="$TEST_TMP/state-b.json"
TICKET_RUN_TEST_GATE_CMD="bash $GATE_STUB" GATE_STUB_RC=3 \
  run_gate "$WORK" "$STATE_B"
assert_eq "$TICKET_RC" "3" "custom gate exit 3: run exits 3 (custom rc authoritative)"
assert_eq "$(jfield "$(cat "$STATE_B")" terminal)" "red" "custom gate exit 3: terminal red"

# ---- (b1) a gate's rc=5 must not read as hot_path (callers defer on exit 5) ----
make_repo gate_red5
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_B5="$TEST_TMP/state-b5.json"
TICKET_RUN_TEST_GATE_CMD="bash $GATE_STUB" GATE_STUB_RC=5 \
  run_gate "$WORK" "$STATE_B5"
assert_eq "$TICKET_RC" "1" "custom gate exit 5: run exits 1, never the hot_path code"
assert_eq "$(jfield "$(cat "$STATE_B5")" terminal)" "red" "custom gate exit 5: terminal red"
assert_eq "$(detail_field "$(cat "$STATE_B5")" tests_rc)" "5" "custom gate exit 5: detail keeps the gate rc"

# ---- (b2) --known-red never deducts under a custom gate ----
make_repo gate_known
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
GATE_OUT="$TEST_TMP/gate-out.txt"
printf 'FAIL old problem\nrc=1 hooks/tests/base-red.test.sh\nsummary: 1 run, 1 failed\n' > "$GATE_OUT"
KNOWN_FILE="$TEST_TMP/known-red.txt"
printf 'hooks/tests/base-red.test.sh\n' > "$KNOWN_FILE"
STATE_K="$TEST_TMP/state-k.json"
TICKET_RUN_TEST_GATE_CMD="bash $GATE_STUB" GATE_STUB_RC=1 GATE_OUT_FILE="$GATE_OUT" \
  run_gate "$WORK" "$STATE_K" --known-red "$KNOWN_FILE"
assert_eq "$TICKET_RC" "1" "custom gate + listed red: run exits 1 (no deduction)"
assert_eq "$(jfield "$(cat "$STATE_K")" terminal)" "red" "custom gate + listed red: terminal red (deduction skipped)"

# ---- (c) no gate configured + empty-suites log: red, exit 1 unchanged, hint line ----
make_repo gate_nohint
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_C="$TEST_TMP/state-c.json"
run_gate "$WORK" "$STATE_C"
assert_eq "$TICKET_RC" "1" "no gate + empty suites: run exits 1 (unchanged)"
assert_eq "$(jfield "$(cat "$STATE_C")" terminal)" "red" "no gate + empty suites: terminal red"
assert_contains "$TICKET_ERR" \
  "no test gate configured: set TICKET_RUN_TEST_GATE_CMD (e.g. bash deploy/gate-select.sh) for this repo; empty selection is not a pass" \
  "no gate + empty suites: the explicit stderr hint line appears"
assert_eq "$(detail_field "$(cat "$STATE_C")" no_test_gate)" \
  "no test gate configured: set TICKET_RUN_TEST_GATE_CMD (e.g. bash deploy/gate-select.sh) for this repo; empty selection is not a pass" \
  "no gate + empty suites: the hint is recorded in the detail"

# ---- (d) configured gate whose first word does not resolve: red, preflight reason ----
make_repo gate_missing
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_D="$TEST_TMP/state-d.json"
TICKET_RUN_TEST_GATE_CMD="definitely-not-a-gate-cmd-x --flag" \
  run_gate "$WORK" "$STATE_D"
assert_eq "$TICKET_RC" "1" "unresolvable gate command: run exits 1"
assert_eq "$(jfield "$(cat "$STATE_D")" terminal)" "red" "unresolvable gate command: terminal red"
assert_eq "$(detail_field "$(cat "$STATE_D")" reason)" "test_gate_cmd_not_found" \
  "unresolvable gate command: detail reason test_gate_cmd_not_found"

# ---- (e) relative gate path resolves against the run worktree, not the caller cwd ----
# The gate lives only on feat/ticket; the caller checkout stays on develop
# (make_repo leaves it there), so ./deploy/gate-select.sh exists in the run
# worktree but not in the caller's cwd.
make_repo gate_relative
mkdir -p "$WORK/deploy"
cat > "$WORK/deploy/gate-select.sh" <<'RELGATE'
#!/usr/bin/env bash
printf 'worktree=%s\nbase=%s\narg1=%s\n' "${GATE_WORKTREE:-}" "${GATE_BASE:-}" "${1:-}" >> "${GATE_CALLS:?}"
exit 0
RELGATE
chmod +x "$WORK/deploy/gate-select.sh"
git -C "$WORK" checkout -q feat/ticket
git -C "$WORK" add deploy/gate-select.sh
git -C "$WORK" commit -qm "add relative gate"
git -C "$WORK" checkout -q develop
if [ -e "$WORK/deploy/gate-select.sh" ]; then
  fail "relative-gate fixture: gate leaked into the caller checkout on develop"
fi
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_E="$TEST_TMP/state-e.json"
TICKET_RUN_TEST_GATE_CMD="./deploy/gate-select.sh" \
  run_gate "$WORK" "$STATE_E"
assert_eq "$TICKET_RC" "0" "relative gate in run worktree: run exits 0"
assert_eq "$(jfield "$(cat "$STATE_E")" terminal)" "merged" "relative gate in run worktree: terminal merged"
assert_neq "$(gate_env_line worktree)" "" "relative gate in run worktree: gate ran (GATE_WORKTREE set)"

# ---- (f) lane-pipe config -> common.sh -> ticket-run -> gate, end to end ----
# The seat config single-quotes the template, so $GATE_BASE must survive the source
# and expand only once the run worktree exists.
make_repo gate_config
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
LP_CONFIG="$TEST_TMP/fake-lane-pipe.env"
{
  printf 'STATE=%s\n' "$TEST_TMP/lp-state"
  printf "TICKET_RUN_TEST_GATE_CMD='bash %s --base \"\$GATE_BASE\"'\n" "$GATE_STUB"
} > "$LP_CONFIG"
STATE_F="$TEST_TMP/state-f.json"
: > "$GATE_CALLS"
(
  unset TICKET_RUN_TEST_GATE_CMD GATE_BASE
  export LANE_PIPE_CONFIG="$LP_CONFIG"
  . "$__HERE/scripts/lane-pipe/common.sh"
  run_gate "$WORK" "$STATE_F"
  printf '%s' "$TICKET_RC" > "$TEST_TMP/rc-f"
)
assert_eq "$(cat "$TEST_TMP/rc-f")" "0" "config template: run exits 0"
assert_eq "$(jfield "$(cat "$STATE_F")" terminal)" "merged" "config template: terminal merged"
assert_eq "$(gate_env_line args)" "--base origin/develop" "config template: gate receives exactly --base <base>"

# ---- (g) a template that expands to nothing is red, never the default suites ----
make_repo gate_emptyexp
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_G="$TEST_TMP/state-g.json"
TICKET_RUN_TEST_GATE_CMD='$NO_SUCH_GATE_VAR' run_gate "$WORK" "$STATE_G"
assert_eq "$TICKET_RC" "1" "empty expansion: run exits 1"
assert_eq "$(detail_field "$(cat "$STATE_G")" reason)" "test_gate_cmd_not_found" \
  "empty expansion: detail reason test_gate_cmd_not_found"

# ---- (h) a configured EMPTY template is red too; only an unset one means "no gate" ----
make_repo gate_emptyset
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE_H="$TEST_TMP/state-h.json"
TICKET_RUN_TEST_GATE_CMD='' run_gate "$WORK" "$STATE_H"
assert_eq "$TICKET_RC" "1" "empty template: run exits 1"
assert_eq "$(detail_field "$(cat "$STATE_H")" reason)" "test_gate_cmd_not_found" \
  "empty template: detail reason test_gate_cmd_not_found"

# The time limits, simulated at small scale: a copy of the script whose
# default tests limit is 1s instead of 300s.
assert_contains "$(cat "$SCRIPT")" 'TICKET_RUN_TEST_GATE_TIMEOUT:-900}' \
  "custom gate default limit is above a 600s repo gate budget"
assert_contains "$(cat "$SCRIPT")" $'\nTIMEOUT_TESTS=300\n' "default tests limit stays 300s"
sed 's/^TIMEOUT_TESTS=300$/TIMEOUT_TESTS=1/' "$SCRIPT" > "$FARM/ticket-run-short.sh"
assert_contains "$(cat "$FARM/ticket-run-short.sh")" $'\nTIMEOUT_TESTS=1\n' "short-limit copy was built"
FULL_SCRIPT="$SCRIPT"
SCRIPT="$FARM/ticket-run-short.sh"

# ---- (i) a gate slower than the default tests limit passes under its own ----
make_repo gate_slow_ok
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_I="$TEST_TMP/state-i.json"
TICKET_RUN_TEST_GATE_CMD="bash $GATE_STUB" GATE_SLEEP=3 run_gate "$WORK" "$STATE_I"
assert_eq "$TICKET_RC" "0" "slow gate within its limit: run exits 0"
assert_eq "$(jfield "$(cat "$STATE_I")" terminal)" "merged" "slow gate within its limit: terminal merged"

# ---- (j) a gate that really overruns its limit is red ----
make_repo gate_overrun
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
STATE_J="$TEST_TMP/state-j.json"
TICKET_RUN_TEST_GATE_TIMEOUT=1 TICKET_RUN_TEST_GATE_CMD="bash $GATE_STUB" GATE_SLEEP=5 \
  run_gate "$WORK" "$STATE_J"
assert_eq "$TICKET_RC" "124" "overrunning gate: run exits 124"
assert_eq "$(jfield "$(cat "$STATE_J")" terminal)" "red" "overrunning gate: terminal red"

make_repo gate_overrun_config
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
{
  printf 'STATE=%s\n' "$TEST_TMP/lp-state"
  printf "TICKET_RUN_TEST_GATE_CMD='bash %s'\n" "$GATE_STUB"
  printf 'TICKET_RUN_TEST_GATE_TIMEOUT=1\n'
} > "$LP_CONFIG"
STATE_J2="$TEST_TMP/state-j2.json"
(
  unset TICKET_RUN_TEST_GATE_CMD TICKET_RUN_TEST_GATE_TIMEOUT
  export LANE_PIPE_CONFIG="$LP_CONFIG"
  . "$__HERE/scripts/lane-pipe/common.sh"
  GATE_SLEEP=5 run_gate "$WORK" "$STATE_J2"
  printf '%s' "$TICKET_RC" > "$TEST_TMP/rc-j2"
)
assert_eq "$(cat "$TEST_TMP/rc-j2")" "124" "seat-config limit reaches ticket-run"

# ---- (k) no custom gate: the tests limit is still the default one ----
make_repo gate_default_limit
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
SLOW_SUITES="$TEST_TMP/slow-suites.js"
printf 'setTimeout(() => process.exit(0), 3000);\n' > "$SLOW_SUITES"
FAST_SUITES="$EMPTY_SUITES"
EMPTY_SUITES="$SLOW_SUITES"
STATE_L="$TEST_TMP/state-l.json"
TICKET_RUN_TEST_GATE_TIMEOUT=60 run_gate "$WORK" "$STATE_L"
EMPTY_SUITES="$FAST_SUITES"
SCRIPT="$FULL_SCRIPT"
assert_eq "$TICKET_RC" "1" "no custom gate: red exits 1 (unchanged)"
assert_eq "$(detail_field "$(cat "$STATE_L")" tests_rc)" "124" "no custom gate: default limit still applies"
assert_eq "$(jfield "$(cat "$STATE_L")" terminal)" "red" "no custom gate: terminal red"

finalize_test
