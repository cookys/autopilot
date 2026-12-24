# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# hooks/tests/hetero-child-event.test.sh — scripts/lib/hetero-child-event.sh against a stub fleet.
# Never touches the real fleet: AUTOPILOT_FLEET_BIN points at a stub that appends its argv to a log.
# The stub enforces the LIVE courier contract, including the refusal of the retired `fleet event
# child` verb: a lib that regresses to that verb is counted by nothing, exactly as patrol sees it,
# and case 0 below goes red.
. "$(dirname "$0")/lib.sh"

unset AUTOPILOT_SESSION_ID AUTOPILOT_UPSTREAM_TASK_ID CLAUDE_CODE_SESSION_ID

LIB="$REPO_ROOT/scripts/lib/hetero-child-event.sh"
STUB="$TEST_TMP/stub-fleet"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
[ "${STUB_FLEET_SLEEP:-0}" -gt 0 ] && sleep "$STUB_FLEET_SLEEP"
# The courier's own verdict on the retired verb (fleet task 01M9QYP4YX1N9TV05QVC7MJ7E2). The refusal
# is logged to its own file: case 0 asserts that rejection happened, so the zero-events assertion
# cannot pass merely because the courier was never invoked.
if [ "${1:-}" = "event" ] && [ "${2:-}" = "child" ]; then
  printf '%s\n' "$*" >> "${STUB_REJECT_LOG:-/dev/null}"
  printf '{"error":"upgrade_required","detail":"fleet event child: retired"}\n' >&2
  exit 64
fi
if [ "${1:-}" = "whoami" ]; then
  # Seat-resolution cases drive whoami through STUB_WHOAMI_JSON. Empty means the courier
  # answered nothing, which is what case 6 already relies on.
  if [ -n "${STUB_WHOAMI_JSON:-}" ]; then
    printf '%s\n' "$STUB_WHOAMI_JSON"
  fi
  exit 0
fi
if [ "${1:-}" = "child" ] && { [ "${2:-}" = "start" ] || [ "${2:-}" = "end" ]; }; then
  verb="$2"
  # Shift only `child`, so the logged line keeps its `start`/`end` verb — the assertions below pin
  # `^start ` / `^end `, and dropping it made every case look like "no event" for the wrong reason.
  shift
  # The courier validates --engine against a closed enum; an off-enum runner name is rejected
  # here exactly as the live courier rejects it: exit 2, `enum out of range` on stderr, and
  # nothing logged — so an accepted event below is proven, never assumed.
  eng=""; prev=""
  for a in "$@"; do
    [ "$prev" = "--engine" ] && { eng="$a"; break; }
    prev="$a"
  done
  case "$eng" in
    claude|codex|grok|glm|kimi|agy|opencode|qwen|fleet) ;;
    *)
      printf '%s\n' "$*" >> "${STUB_ENGINE_REJECT_LOG:-/dev/null}"
      printf 'fleet child %s: --engine %s: enum out of range\n' "$verb" "$eng" >&2
      exit 2
      ;;
  esac
  # NOT ${STUB_FLEET_LOG:?}: a `:?` failure kills the stub before it can log, and the watcher runs
  # with stderr discarded, so the case would look like "no event" for the wrong reason.
  printf '%s\n' "$*" >> "${STUB_FLEET_LOG:-/dev/null}"
  if [ -n "${STUB_CHILD_STDERR:-}" ]; then   # case 16: a refusal the courier prints to stderr
    printf '%s\n' "$STUB_CHILD_STDERR" >&2
  fi
  [ "${STUB_EXIT:-0}" -gt 0 ] && exit "$STUB_EXIT"   # case 9: a courier that cannot be read
fi
exit 0
EOF
chmod +x "$STUB"

export AUTOPILOT_FLEET_BIN="$STUB"
export AUTOPILOT_FLEET_ADDRESS="test-ns/courier/seat-a"
export AUTOPILOT_FLEET_TASK="01M8YBCGKXCDNGZV5ZHHNPTC9E"
export HCE_POLL_S=0.1
export TMPDIR="$TEST_TMP"

wait_for() { # <file> <pattern> : up to ~10s
  local i
  for i in $(seq 1 100); do
    grep -q -- "$2" "$1" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}
# count prints 0 for an absent or empty log, so an assertion compares against a number, never ''.
count() { local n; n="$(grep -c -- "$2" "$1" 2>/dev/null || true)"; printf '%s' "${n:-0}"; }
id_of() { sed -n "${2}p" "$1" | sed -n 's/.*--child \([^ ]*\).*/\1/p'; }

# Case 0 (NEGATIVE CONTROL): the retired verb is refused, so a lib that still sends it is counted by
# nothing. This is the case that was green before the migration and is red after reverting it: it
# drives a deliberately-retired copy of the lib through the same enforcing stub and asserts the
# courier accepts zero events. If case 0 stops failing, the stub stopped enforcing and every case
# below is vacuous.
# The retired copy must live in a lib dir that also holds its sibling resolver: the watcher sources
# "$_HCE_LIB_DIR/agent-event-emit.sh" for seat resolution, and a lone TEST_TMP copy fails that step
# and exits before invoking the courier — the zero-events assertion then passes for the wrong
# reason (astra review, fleet task 01M9QYP4YX1N9TV05QVC7MJ7E2). sed_mutant refuses an anchor that
# drifted, so the mutation is proven against the real send line, not a comment.
RETIRED_DIR="$TEST_TMP/retired-lib"
mkdir -p "$RETIRED_DIR"
cp "$REPO_ROOT/scripts/lib/agent-event-emit.sh" "$RETIRED_DIR/"
sed_mutant "$LIB" "$RETIRED_DIR/hetero-child-event.sh" \
  's|timeout 5 "$fleet_bin" child "$@"|timeout 5 "$fleet_bin" event child "$@"|'
RETIRED_LIB="$RETIRED_DIR/hetero-child-event.sh"
# The mutation hit the executable send line, not a comment or a string elsewhere in the file.
assert_contains "$(grep 'timeout 5 "$fleet_bin"' "$RETIRED_LIB")" 'event child' \
  "negative control: the retired copy's send line really uses the retired verb"
export STUB_FLEET_LOG="$TEST_TMP/c0.log"
export STUB_REJECT_LOG="$TEST_TMP/c0-reject.log"
bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/x"; sleep 0.5; exit 0' _ "$RETIRED_LIB"
sleep 1
# The courier refused the retired verb: the rejection is logged separately, so the zero-events
# assertion below cannot pass just because the stub was never invoked.
assert_contains "$(<"$STUB_REJECT_LOG")" 'event child' \
  "negative control: the courier logged a retired-verb rejection"
assert_eq "0" "$(count "$STUB_FLEET_LOG" '^')" "negative control: retired verb reaches no event (patrol sees 0)"
unset STUB_REJECT_LOG


# Case 1: success (rc 0): start once, end once, same id, correct fields
export STUB_FLEET_LOG="$TEST_TMP/c1.log"
bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/x"; sleep 0.5; exit 0' _ "$LIB"
assert_eq "0" "$?" "success: runner exit code untouched"
wait_for "$STUB_FLEET_LOG" "^end " || fail "success: no end event"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "success: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "success: one end"
assert_eq "$(id_of "$STUB_FLEET_LOG" 1)" "$(id_of "$STUB_FLEET_LOG" 2)" "success: same id on start and end"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat seat-a" "start carries the member seat"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--engine grok" "start carries the engine"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--source external" "start is source external"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--task 01M8YBCGKXCDNGZV5ZHHNPTC9E" "start carries task"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--pid $(sed -n 's/.*--child \([0-9]*\)-.*/\1/p' <<<"$(sed -n 1p "$STUB_FLEET_LOG")")" "start carries the runner pid"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--desc feat/x; pid=" "start carries branch and pid"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--session grok:" "start session is runner:child-id"
assert_contains "$(sed -n 2p "$STUB_FLEET_LOG")" "--status ok" "end carries status ok"
assert_not_contains "$(sed -n 2p "$STUB_FLEET_LOG")" "--status killed" "end is not killed on a clean exit"

# Case 2: failure (rc 3)
export STUB_FLEET_LOG="$TEST_TMP/c2.log"
bash -c '. "$1"; hce_register_exit_trap; hce_start codex "feat/y"; sleep 0.5; exit 3' _ "$LIB"
assert_eq "3" "$?" "failure: runner exit code untouched"
wait_for "$STUB_FLEET_LOG" "^end " || fail "failure: no end event"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "failure: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "failure: one end"
assert_eq "$(id_of "$STUB_FLEET_LOG" 1)" "$(id_of "$STUB_FLEET_LOG" 2)" "failure: same id"
assert_contains "$(sed -n 2p "$STUB_FLEET_LOG")" "--status error" "end carries status error on a non-zero exit"
assert_contains "$(sed -n 2p "$STUB_FLEET_LOG")" "--engine codex" "end carries the engine"

# Case 3: SIGTERM with no trap in the runner: end still sent once, same id
export STUB_FLEET_LOG="$TEST_TMP/c3.log"
bash -c '. "$1"; hce_start agy "feat/z"; sleep 30' _ "$LIB" &
runner_pid=$!
wait_for "$STUB_FLEET_LOG" "^start " || fail "sigterm: no start event"
kill -TERM "$runner_pid"
wait "$runner_pid" 2>/dev/null
wait_for "$STUB_FLEET_LOG" "^end " || fail "sigterm: no end event"
sleep 0.5
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "sigterm: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "sigterm: one end"
assert_eq "$(id_of "$STUB_FLEET_LOG" 1)" "$(id_of "$STUB_FLEET_LOG" 2)" "sigterm: same id"
assert_contains "$(grep '^end ' "$STUB_FLEET_LOG")" "--status killed" "sigterm: end status killed"

# Case 4: a long run re-sends start with the same id, end still once
export STUB_FLEET_LOG="$TEST_TMP/c4.log"
HCE_RESEND_FIRST_S=1 HCE_RESEND_EVERY_S=1 bash -c '. "$1"; hce_register_exit_trap; hce_start opencode "feat/r"; sleep 3.5; exit 0' _ "$LIB"
wait_for "$STUB_FLEET_LOG" "^end " || fail "resend: no end event"
starts="$(count "$STUB_FLEET_LOG" '^start ')"
[ "$starts" -ge 3 ] || fail "resend: expected >=3 start lines, got $starts"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "resend: one end"
assert_eq "1" "$(grep -o -- '--child [^ ]*' "$STUB_FLEET_LOG" | sort -u | wc -l | tr -d ' ')" "resend: every line uses one child id"

# Case 5: a hung fleet never blocks the runner
export STUB_FLEET_LOG="$TEST_TMP/c5.log"
t0=$SECONDS
STUB_FLEET_SLEEP=30 bash -c '. "$1"; hce_register_exit_trap; hce_start kimi "feat/h"; exit 0' _ "$LIB"
assert_eq "0" "$?" "hung fleet: runner exit code untouched"
[ $((SECONDS - t0)) -le 3 ] || fail "hung fleet: runner was held for $((SECONDS - t0))s"

# Case 6: no resolvable seat sends nothing (a seat is never invented)
export STUB_FLEET_LOG="$TEST_TMP/c6.log"
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_ADDRESS
  export TMPDIR="$TEST_TMP/noseat"; mkdir -p "$TMPDIR"
  # whoami through the stub prints nothing, so no address resolves
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/n"; sleep 0.5; exit 0' _ "$LIB"
)
sleep 1.5
assert_file_absent "$STUB_FLEET_LOG" "no seat: no event sent"

# Case 8: two runs in one shell within one second get distinct ids; each end matches its own start
export STUB_FLEET_LOG="$TEST_TMP/c8.log"
bash -c '. "$1"; hce_start grok "a"; hce_end 1; . "$1"; hce_start codex "b"; hce_end 0; sleep 0.5' _ "$LIB"
wait_for "$STUB_FLEET_LOG" "^end .*--engine codex" || fail "two runs: no codex end"
sleep 0.5
assert_eq "2" "$(grep -o -- '--child [^ ]*' "$STUB_FLEET_LOG" | sort -u | wc -l | tr -d ' ')" "two runs: two distinct child ids"
g_id="$(grep '^start .*--engine grok' "$STUB_FLEET_LOG" | sed -n 's/.*--child \([^ ]*\).*/\1/p')"
assert_contains "$(grep '^end .*--engine grok' "$STUB_FLEET_LOG")" "--child $g_id" "two runs: grok end matches grok start"

# Case 9: a courier that cannot be read never blocks and never fails the runner.
# Unreachable socket (exit 3), a courier that refuses (exit 2), and a missing binary are all
# swallowed: the runner keeps its own exit code and is not held.
for why in unreachable refused missing_bin; do
  case "$why" in
    unreachable) STUB_EXIT=3 ;;
    refused)     STUB_EXIT=2 ;;
    missing_bin) AUTOPILOT_FLEET_BIN="$TEST_TMP/definitely-not-fleet" ;;
  esac
  STUB_FLEET_LOG="$TEST_TMP/c9-$why.log"
  t0=$SECONDS
  ( export STUB_EXIT; bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/u"; sleep 0.3; exit 7' _ "$LIB" )
  assert_eq "7" "$?" "$why: runner exit code untouched"
  [ $((SECONDS - t0)) -le 8 ] || fail "$why: runner was held for $((SECONDS - t0))s"
  unset STUB_EXIT
done
# Case 9's missing_bin iteration leaves AUTOPILOT_FLEET_BIN pointing at a non-existent path.
export AUTOPILOT_FLEET_BIN="$STUB"

# Case 10: the rc -> status enum the courier expects. 124 is what GNU `timeout` exits with, 128+n a
# signal death; both have their own status, so a timeout is never reported as a plain error. 128 and
# 255 are ordinary failures (astra review, fleet task 01M9QYP4YX1N9TV05QVC7MJ7E2): the 128+n shape
# starts at 129, so they are `error`, never `killed`.
for pair in "0:ok" "3:error" "7:error" "124:timeout" "128:error" "137:killed" "143:killed" "255:error"; do
  rc="${pair%%:*}"; want="${pair##*:}"
  got="$(bash -c '. "$1"; _hce_status_of "$2"' _ "$LIB" "$rc")"
  assert_eq "$want" "$got" "status enum: rc $rc maps to $want"
done
# A non-numeric rc is never sent as a malformed status.
assert_eq "error" "$(bash -c '. "$1"; _hce_status_of abc' _ "$LIB")" "status enum: a non-numeric rc is error"

# Case 11: whoami member fleet-cli is the CLI identity, not a seat. With no other source,
# do not register under fleet-cli, and print one NOTE. Negative control: a copy that still
# treats fleet-cli as a seat registers --seat fleet-cli, so the green assertions go red.
export STUB_FLEET_LOG="$TEST_TMP/c11.log"
export STUB_WHOAMI_JSON='{"address":"ns/cour/fleet-cli","member":"fleet-cli","namespace":"ns","courier":"cour"}'
C11_ERR="$TEST_TMP/c11.err"
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_ADDRESS FLEET_SEAT FLEET_MEMBER
  export TMPDIR="$TEST_TMP/c11-seat"; mkdir -p "$TMPDIR"
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/cli"; sleep 0.5; exit 0' _ "$LIB"
) 2>"$C11_ERR"
sleep 1.5
assert_eq "$(count "$STUB_FLEET_LOG" '^start ')" "0" "fleet-cli whoami: no event registered under fleet-cli"
assert_not_contains "$(cat "$STUB_FLEET_LOG" 2>/dev/null || true)" "--seat fleet-cli" "fleet-cli whoami: never --seat fleet-cli"
assert_contains "$(cat "$C11_ERR" 2>/dev/null || true)" "NOTE" "fleet-cli whoami: prints NOTE"
C11_MUT_DIR="$TEST_TMP/c11-mut"
mkdir -p "$C11_MUT_DIR"
cp "$REPO_ROOT/scripts/lib/agent-event-emit.sh" "$C11_MUT_DIR/"
sed_mutant "$LIB" "$C11_MUT_DIR/hetero-child-event.sh" \
  's/|fleet-cli|/|fleet-cli-never|/'
export STUB_FLEET_LOG="$TEST_TMP/c11-neg.log"
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_ADDRESS FLEET_SEAT FLEET_MEMBER
  export TMPDIR="$TEST_TMP/c11-neg-seat"; mkdir -p "$TMPDIR"
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/cli"; sleep 0.5; exit 0' _ "$C11_MUT_DIR/hetero-child-event.sh"
)
wait_for "$STUB_FLEET_LOG" "^start " || fail "fleet-cli negative control: mutant sent no start (mutation missed)"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat fleet-cli" \
  "negative control: without the fleet-cli skip, whoami registers --seat fleet-cli"
unset STUB_WHOAMI_JSON

# Case 12: a bare FLEET_SEAT name is composed with whoami namespace/courier and registered
# under that seat, even when whoami's own member is fleet-cli. Negative control: a copy that
# never reads FLEET_SEAT falls through to fleet-cli and registers nothing.
export STUB_FLEET_LOG="$TEST_TMP/c12.log"
export STUB_WHOAMI_JSON='{"address":"ns/cour/fleet-cli","member":"fleet-cli","namespace":"ns","courier":"cour"}'
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_ADDRESS FLEET_MEMBER
  export FLEET_SEAT="lane-seat"
  export TMPDIR="$TEST_TMP/c12-seat"; mkdir -p "$TMPDIR"
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/seat"; sleep 0.5; exit 0' _ "$LIB"
)
wait_for "$STUB_FLEET_LOG" "^start " || fail "FLEET_SEAT name: no start event"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat lane-seat" \
  "FLEET_SEAT name: registers the composed seat member"
assert_not_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat fleet-cli" \
  "FLEET_SEAT name: does not register fleet-cli"
C12_MUT_DIR="$TEST_TMP/c12-mut"
mkdir -p "$C12_MUT_DIR"
cp "$REPO_ROOT/scripts/lib/agent-event-emit.sh" "$C12_MUT_DIR/"
sed_mutant "$LIB" "$C12_MUT_DIR/hetero-child-event.sh" \
  's/seat="${FLEET_SEAT:-}"/seat=""/'
export STUB_FLEET_LOG="$TEST_TMP/c12-neg.log"
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_ADDRESS FLEET_MEMBER
  export FLEET_SEAT="lane-seat"
  export TMPDIR="$TEST_TMP/c12-neg-seat"; mkdir -p "$TMPDIR"
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/seat"; sleep 0.5; exit 0' _ "$C12_MUT_DIR/hetero-child-event.sh"
)
sleep 1.5
assert_eq "$(count "$STUB_FLEET_LOG" '^start ')" "0" \
  "negative control: ignoring FLEET_SEAT registers nothing when whoami is fleet-cli"
unset STUB_WHOAMI_JSON FLEET_SEAT

# Case 13: FLEET_ADDRESS still outranks FLEET_SEAT. Negative control: a copy that ignores the
# address env registers the FLEET_SEAT name instead.
export STUB_FLEET_LOG="$TEST_TMP/c13.log"
export STUB_WHOAMI_JSON='{"address":"ns/cour/fleet-cli","member":"fleet-cli","namespace":"ns","courier":"cour"}'
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER
  export FLEET_ADDRESS="prio-ns/prio-cour/addr-seat"
  export FLEET_SEAT="lane-seat"
  export TMPDIR="$TEST_TMP/c13-seat"; mkdir -p "$TMPDIR"
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/prio"; sleep 0.5; exit 0' _ "$LIB"
)
wait_for "$STUB_FLEET_LOG" "^start " || fail "FLEET_ADDRESS priority: no start event"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat addr-seat" \
  "FLEET_ADDRESS priority: registers the address member"
assert_not_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat lane-seat" \
  "FLEET_ADDRESS priority: does not use FLEET_SEAT when address is set"
C13_MUT_DIR="$TEST_TMP/c13-mut"
mkdir -p "$C13_MUT_DIR"
cp "$REPO_ROOT/scripts/lib/agent-event-emit.sh" "$C13_MUT_DIR/"
sed_mutant "$LIB" "$C13_MUT_DIR/hetero-child-event.sh" \
  's/addr="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}"/addr=""/'
export STUB_FLEET_LOG="$TEST_TMP/c13-neg.log"
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER
  export FLEET_ADDRESS="prio-ns/prio-cour/addr-seat"
  export FLEET_SEAT="lane-seat"
  export TMPDIR="$TEST_TMP/c13-neg-seat"; mkdir -p "$TMPDIR"
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/prio"; sleep 0.5; exit 0' _ "$C13_MUT_DIR/hetero-child-event.sh"
)
wait_for "$STUB_FLEET_LOG" "^start " || fail "FLEET_ADDRESS negative control: mutant sent no start"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat lane-seat" \
  "negative control: ignoring FLEET_ADDRESS falls through to FLEET_SEAT"
unset STUB_WHOAMI_JSON FLEET_SEAT FLEET_ADDRESS

# Case 14: a failed fleet child start prints NOTE and leaves the runner rc unchanged.
# Negative control: a copy that swallows the send failure prints no NOTE.
export STUB_FLEET_LOG="$TEST_TMP/c14.log"
C14_ERR="$TEST_TMP/c14.err"
STUB_EXIT=3 bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/fail"; sleep 0.4; exit 7' _ "$LIB" 2>"$C14_ERR"
assert_eq "$?" "7" "start failure: runner exit code untouched"
wait_for "$C14_ERR" "NOTE" || fail "start failure: no NOTE on stderr"
assert_contains "$(cat "$C14_ERR")" "NOTE" "start failure: prints NOTE"
C14_MUT_DIR="$TEST_TMP/c14-mut"
mkdir -p "$C14_MUT_DIR"
cp "$REPO_ROOT/scripts/lib/agent-event-emit.sh" "$C14_MUT_DIR/"
sed_mutant "$LIB" "$C14_MUT_DIR/hetero-child-event.sh" \
  's/_hce_note "fleet child ${1:-} failed.*/:/'
bash -n "$C14_MUT_DIR/hetero-child-event.sh" || fail "start failure negative control: mutant syntax invalid"
C14_NEG_ERR="$TEST_TMP/c14-neg.err"
STUB_EXIT=3 bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/fail"; sleep 0.4; exit 7' _ "$C14_MUT_DIR/hetero-child-event.sh" 2>"$C14_NEG_ERR"
assert_eq "$?" "7" "start failure negative control: runner exit code untouched"
sleep 0.5
assert_not_contains "$(cat "$C14_NEG_ERR" 2>/dev/null || true)" "NOTE" \
  "negative control: swallowing start failure prints no NOTE"
unset STUB_EXIT

# Case 15: an off-enum runner name (cursor, cc-shim, claude-native, local, ...) is mapped to the
# courier's --engine enum from the model family (_hce_engine_of); the raw runner name still rides
# in --desc. The stub REJECTS an off-enum --engine, so every event below is proven accepted, never
# assumed. Negative control: a copy with the mapping removed sends the raw runner name and the
# enum rejects it — this case is red without the mapping.
export STUB_FLEET_LOG="$TEST_TMP/c15.log"
export STUB_ENGINE_REJECT_LOG="$TEST_TMP/c15-reject.log"
for pair in "cursor:grok-4.7-low:grok" "cc-shim:MiniMax-M3:fleet" "claude-native:sonnet:claude" "local:qwen-local:qwen"; do
  c15_runner="${pair%%:*}"; c15_rest="${pair#*:}"; c15_model="${c15_rest%%:*}"; c15_want="${c15_rest##*:}"
  : > "$STUB_FLEET_LOG"; : > "$STUB_ENGINE_REJECT_LOG"
  bash -c '. "$1"; hce_register_exit_trap; hce_start "$2" "feat/eng" "$3"; sleep 0.5; exit 0' _ "$LIB" "$c15_runner" "$c15_model"
  assert_eq "0" "$?" "engine map: $c15_runner exit code untouched"
  wait_for "$STUB_FLEET_LOG" "^end " || fail "engine map: no accepted end event for $c15_runner"
  assert_contains "$(grep '^start ' "$STUB_FLEET_LOG")" "--engine $c15_want" \
    "engine map: $c15_runner+$c15_model -> $c15_want"
  assert_eq "0" "$(count "$STUB_ENGINE_REJECT_LOG" '^')" \
    "engine map: $c15_runner+$c15_model never rejected by the enum"
done
assert_contains "$(grep '^start ' "$STUB_FLEET_LOG")" "runner=local" \
  "engine map: the raw runner name is kept in --desc"
C15_MUT_DIR="$TEST_TMP/c15-mut"
mkdir -p "$C15_MUT_DIR"
cp "$REPO_ROOT/scripts/lib/agent-event-emit.sh" "$C15_MUT_DIR/"
sed_mutant "$LIB" "$C15_MUT_DIR/hetero-child-event.sh" \
  's|engine="$(_hce_engine_of "$runner" "$model")"|engine="$runner"|'
export STUB_FLEET_LOG="$TEST_TMP/c15-neg.log"
export STUB_ENGINE_REJECT_LOG="$TEST_TMP/c15-neg-reject.log"
bash -c '. "$1"; hce_register_exit_trap; hce_start cursor "feat/eng" "grok-4.7-low"; sleep 0.5; exit 0' _ "$C15_MUT_DIR/hetero-child-event.sh"
wait_for "$STUB_ENGINE_REJECT_LOG" "--engine cursor" \
  || fail "engine map negative control: mutant was not rejected (mutation missed the mapping)"
assert_contains "$(cat "$STUB_ENGINE_REJECT_LOG" 2>/dev/null || true)" "--engine cursor" \
  "negative control: without the mapping, the raw runner name is rejected by the enum"
unset STUB_ENGINE_REJECT_LOG

# Case 16: a courier refusal is diagnosable: the NOTE carries the rc and the first line of the
# courier's stderr, not just "failed".
export STUB_FLEET_LOG="$TEST_TMP/c16.log"
C16_ERR="$TEST_TMP/c16.err"
STUB_EXIT=2 STUB_CHILD_STDERR='fleet child start: --engine grok: enum out of range' \
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/note"; sleep 0.4; exit 0' _ "$LIB" 2>"$C16_ERR"
assert_eq "0" "$?" "note detail: runner exit code untouched"
wait_for "$C16_ERR" "enum out of range" || fail "note detail: NOTE lacks the courier's stderr"
assert_contains "$(cat "$C16_ERR")" "enum out of range" "note detail: NOTE carries the courier's stderr line"
assert_contains "$(cat "$C16_ERR")" "rc=2" "note detail: NOTE carries the rc"

# Watcher poll uses read -t and printf %(%s)T, so a numeric HCE_POLL_S forks neither sleep 1 nor date +%s.
HCE_BIN="$TEST_TMP/hce-bin"
mkdir -p "$HCE_BIN"
HCE_SLEEP_LOG="$TEST_TMP/hce-sleep.log"
HCE_DATE_LOG="$TEST_TMP/hce-date.log"
: > "$HCE_SLEEP_LOG"
: > "$HCE_DATE_LOG"
HCE_REAL_SLEEP="$(command -v sleep)"
HCE_REAL_DATE="$(command -v date)"
cat > "$HCE_BIN/sleep" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$HCE_SLEEP_LOG"
if [ "\${1:-}" = "abc" ]; then
  exec ${HCE_REAL_SLEEP@Q} 0.3
fi
exec ${HCE_REAL_SLEEP@Q} "\$@"
EOF
cat > "$HCE_BIN/date" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$HCE_DATE_LOG"
exec ${HCE_REAL_DATE@Q} "\$@"
EOF
chmod +x "$HCE_BIN/sleep" "$HCE_BIN/date"
export STUB_FLEET_LOG="$TEST_TMP/c-poll.log"
PATH="$HCE_BIN:$PATH" HCE_POLL_S=1 \
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/poll"; sleep 5.5; exit 0' _ "$LIB"
assert_eq "0" "$?" "poll: runner exit code untouched"
wait_for "$STUB_FLEET_LOG" "^end " || fail "poll: no end event"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "poll: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "poll: one end"
assert_eq "$(id_of "$STUB_FLEET_LOG" 1)" "$(id_of "$STUB_FLEET_LOG" 2)" "poll: same id on start and end"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat seat-a" "poll: start carries the member seat"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--engine grok" "poll: start carries the engine"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--source external" "poll: start is source external"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--task 01M8YBCGKXCDNGZV5ZHHNPTC9E" "poll: start carries task"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--desc feat/poll; pid=" "poll: start carries branch and pid"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--session grok:" "poll: start session is runner:child-id"
assert_contains "$(sed -n 2p "$STUB_FLEET_LOG")" "--status ok" "poll: end carries status ok"
HCE_SLEEP1="$(grep -c -x '1' "$HCE_SLEEP_LOG" || true)"
HCE_DATE_S="$(grep -c -x '+%s' "$HCE_DATE_LOG" || true)"
[ "$HCE_SLEEP1" -eq 0 ] || fail "poll: sleep 1 during the watcher was $HCE_SLEEP1, want 0"
# hce_start still mints the id with date +%s (that call is outside the loop). The loop adds none.
[ "$HCE_DATE_S" -eq 1 ] || fail "poll: date +%s was $HCE_DATE_S, want 1 (id mint only)"

# A non-numeric poll interval stays on sleep (read -t would return at once and spin).
: > "$HCE_SLEEP_LOG"
export STUB_FLEET_LOG="$TEST_TMP/c-poll-abc.log"
PATH="$HCE_BIN:$PATH" HCE_POLL_S=abc \
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/abc"; sleep 1.2; exit 0' _ "$LIB"
wait_for "$STUB_FLEET_LOG" "^end " || fail "poll abc: no end event"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "poll abc: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "poll abc: one end"
HCE_ABC="$(grep -c -x 'abc' "$HCE_SLEEP_LOG" || true)"
[ "$HCE_ABC" -ge 1 ] || fail "poll abc: sleep was not called (HCE_POLL_S fell through to a non-blocking wait)"
[ "$HCE_ABC" -lt 20 ] || fail "poll abc: sleep abc ran $HCE_ABC times (spin)"

finalize_test
