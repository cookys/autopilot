#!/usr/bin/env bash
# refill-sweep.test.sh — unit tests for scripts/refill-sweep.sh.
#
# Everything external is a fake: `fleet` (directory --local / whoami / tasks), the board
# (REFILL_SWEEP_BOARD_JS, a node stub because the sweep invokes it through node), and
# dispatch-refill.sh (REFILL_SWEEP_REFILL_SH). No real fleet, no real engine, no real ledger.
# AUTOPILOT_HOME points at the test sandbox so no state row or lock touches ~/.autopilot.
#
# Cases:
#   1. a seat with 0 running local lanes IS filled (the case the finished-row hook can never
#      reach): the sweep calls dispatch-refill for it until the seat reports `refill: none`.
#   2. a seat already at the cap (AUTOPILOT_REFILL_PER_SEAT) is NOT filled: zero calls.
#   3. every non-dispatchable ticket is listed with its own reason (waiting_on / merged), and
#      startable counts only what dispatch-refill's pick would take.
#   4. a seat whose queue cannot be read reports queue_unreadable, not a silently empty seat.
#   5. the seat address is namespace/courier/member, and an OFFLINE seat is never filled.
#   6. single instance: a held lock makes the second sweep print `already running` and exit 0.
#   7. negative control: a mutant that fills every seat regardless of the board's count would
#      dispatch for the FULL seat too — the real sweep must not (shown red before green).
. "$(dirname "$0")/../../hooks/tests/lib.sh"

SCRIPT="$REPO_ROOT/scripts/refill-sweep.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/refill-sweep.sh does not exist" >&2
  exit 1
fi

# The harness sandbox pins protocol.*=never via GIT_CONFIG_COUNT/GIT_CONFIG_KEY_* env; the
# merged-check fake below is a plain script, so drop that lockdown (as dispatch-refill.test.sh does).
unset GIT_ALLOW_PROTOCOL
for _i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_i}" "GIT_CONFIG_VALUE_${_i}"
done
unset _i
unset GIT_CONFIG_COUNT

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_HOME="$TEST_TMP/home"          # the state row and the lock land under the sandbox
export AUTOPILOT_REFILL_PER_SEAT=8

# Three valid ULIDs (26 chars, Crockford base32: 0-9 A-Z minus I, L, O, U).
ID_MERGED="01VMF69A86789ABCDEFGHJKMNP"          # a commit on origin/develop carries its trailer
ID_CLEAR="01P9YAFG76789ABCDEFGHJKMNP"           # startable
ID_WAITING="01HYCFNP66789ABCDEFGHJKMNP"         # waiting_on, so not startable

# ---- fake fleet ---------------------------------------------------------------------------------------------
# $FAKE_MODE_DIR/<name> selects behaviour per call:
#   directory   the `fleet directory --local` text listing (one line per seat)
#   queue       the JSON array `fleet tasks --assignee <seat> --json` prints
#   whoami      the `fleet whoami` answer (namespace + courier lines)
FAKE_MODE_DIR="$TEST_TMP/fleet-mode"; mkdir -p "$FAKE_MODE_DIR"
# The fake reads $FAKE_MODE_DIR from its own environment, so it has to be exported, not merely
# set in the test shell: the sweep runs the fake as a child process.
export FAKE_MODE_DIR
export FAKE_ARGS_FILE="$TEST_TMP/fleet-args.txt"
: > "$FAKE_ARGS_FILE"

cat > "$FAKE_MODE_DIR/fleet" <<'EOF'
#!/usr/bin/env bash
# Answers the three reads the sweep makes. `directory --local` is TEXT (the shipped CLI refuses
# --json on that subcommand), which is the shape the sweep parses.
# `$2` is read under the test's `set -u`, and `whoami` is called with ONE argument, so the argv
# join has to be tolerant of a missing $2 or the fake dies on the very call it must answer.
printf '%s\n' "$*" >> "$FAKE_ARGS_FILE"
mode() { cat "$FAKE_MODE_DIR/$1" 2>/dev/null; }
argv="${1:-}"
[ $# -ge 2 ] && argv="$argv $2"
case "$argv" in
  "directory --local") mode directory; exit 0 ;;
  "whoami"*)           mode whoami;    exit 0 ;;
esac
if [ "$1" = "tasks" ]; then mode queue; exit 0; fi
printf 'fleet — courier CLI\n\nUSAGE:\n' >&2
exit 1
EOF
chmod +x "$FAKE_MODE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_MODE_DIR/fleet"

# ---- fake board ------------------------------------------------------------------------------------------
# The sweep invokes the board through `node`, so the stub is a node script (a bash stub would be
# executed by node and fail). seats[] carries the running_local counts the sweep reads; the TOTAL
# row is present on purpose — reading it as a seat's own count is case 2's failure mode.
BOARD_JS="$TEST_TMP/fake-board.js"
cat > "$BOARD_JS" <<'EOF'
#!/usr/bin/env node
'use strict';
const fs = require('fs');
if (process.argv[2] !== '--json') { process.stderr.write('fake board: only --json\n'); process.exit(2); }
const seats = JSON.parse(fs.readFileSync(process.env.FAKE_BOARD_FILE, 'utf8'));
process.stdout.write(JSON.stringify({
  schema: 'local-dispatch-board/1', date: '2026-12-14', generated_at: '2026-12-14T00:00:00Z',
  now: 0, stale_mins: 30, refill_secs: 180, sources: 0,
  seats, total: { seat: 'TOTAL', running_local: 99 },
}) + '\n');
EOF
export FAKE_BOARD_FILE="$TEST_TMP/board-seats.json"
export REFILL_SWEEP_BOARD_JS="$BOARD_JS"

# ---- fake dispatch-refill ---------------------------------------------------------------------------------
# Records every call and answers per seat: "dispatched" until that SEAT has had $FAKE_REFILL_MAX
# calls, then "none" — the two answers that end the sweep's per-seat loop. The counter is keyed by
# --seat because one sweep walks every live seat: a single shared counter would let the first
# seat's dispatches exhaust the cap the second seat is supposed to be measured against, and case 1
# would then read 0 dispatches for a seat the board says has none.
REFILL_SH="$TEST_TMP/fake-refill.sh"
export FAKE_REFILL_FILE="$TEST_TMP/refill-n"
cat > "$REFILL_SH" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_REFILL_ARGS"
seat=""
while [ $# -gt 0 ]; do
  [ "$1" = "--seat" ] && { shift; seat="${1:-}"; }
  shift
done
counter="$FAKE_REFILL_FILE.${seat//[\/]/_}"
n=0
[ -f "$counter" ] && n="$(cat "$counter")"
n=$((n + 1))
printf '%s' "$n" > "$counter"
cap=2
[ -n "${FAKE_REFILL_MAX:-}" ] && cap="$FAKE_REFILL_MAX"
if [ "$n" -le "$cap" ]; then
  echo "refill: dispatched task=t branch=feat/auto-x slot=digest-slot:1 out=/dev/null"
else
  echo "refill: none"
fi
exit 0
EOF
chmod +x "$REFILL_SH"
export FAKE_REFILL_ARGS="$TEST_TMP/refill-args.txt"
export REFILL_SWEEP_REFILL_SH="$REFILL_SH"

# ---- fake merged checker ---------------------------------------------------------------------------------
# The sweep runs the checker through node with `<id> --repo-root ... --target ... --json`; the real
# checker exits 3 for merged. The stub answers on the exit code alone: ID_MERGED merged, rest clear.
CHECK_JS="$TEST_TMP/fake-check-merged.js"
cat > "$CHECK_JS" <<EOF
#!/usr/bin/env node
'use strict';
const id = process.argv[2];
process.exit(id === '$ID_MERGED' ? 3 : 0);
EOF
export REFILL_SWEEP_CHECK_MERGED_JS="$CHECK_JS"

# ---- fixtures --------------------------------------------------------------------------------------------
# Two LIVE seats and one OFFLINE one. The offline seat must never be filled.
write_directory() {
  cat > "$FAKE_MODE_DIR/directory" <<'EOF'
idle--claude               kind=Other generation=g1 message_kinds=["chat"] state=live project=autopilot harness=claude activity=idle
busy--claude               kind=Other generation=g2 message_kinds=["chat"] state=live project=autopilot harness=claude activity=busy
offline--claude            kind=Other generation=g3 message_kinds=["chat"] state=offline since 2026-12-13T16:00:02Z project=autopilot harness=claude
EOF
}
write_whoami() {
  # The shipped `fleet whoami` shape: its own identity's address, then the courier's members.
  # Only the listed members qualify into an ns/courier/member address; an unlisted one stays bare.
  cat > "$FAKE_MODE_DIR/whoami" <<'EOF'
address:   ns/box/fleet-cli   (this CLI's identity; replies land in `fleet inbox`)
namespace: ns
courier:   box
local members:
  ns/box/idle--claude  kinds=["chat", "dispatch"]
  ns/box/busy--claude  kinds=["chat", "dispatch"]
  ns/box/fleet-cli     kinds=["dispatch"]
EOF
}
# The queue fixture: one merged, one clear, one waiting_on.
write_queue() {
  cat > "$FAKE_MODE_DIR/queue" <<EOF
[
{"task_id":"$ID_MERGED","state":"task_accepted","waiting_on":null,"priority":"P1","created_at":"2026-12-12T00:00:00Z","title":"already merged"},
{"task_id":"$ID_CLEAR","state":"open","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z","title":"second priority"},
{"task_id":"$ID_WAITING","state":"open","waiting_on":"release:x","priority":"P0","created_at":"2026-12-11T00:00:00Z","title":"waiting ticket"}
]
EOF
}
write_seats() { printf '%s' "$1" > "$FAKE_BOARD_FILE"; }

setup() { # $1 = the board's seats[] JSON
  write_directory
  write_whoami
  write_queue
  write_seats "${1:-[]}"
  : > "$FAKE_ARGS_FILE"
  : > "$FAKE_REFILL_ARGS"
  rm -f "$FAKE_REFILL_FILE".*
  printf '0' > "$FAKE_REFILL_FILE"
  rm -rf "$AUTOPILOT_HOME/state"
}

run_sweep() { # extra args
  bash "$SCRIPT" --repo-root "$REPO_ROOT" "$@" 2>&1
}
# One sweep walks EVERY live seat, so a whole-file call count is not a per-seat assertion: it would
# still pass for the seat under test while the sweep dispatched eight times for its neighbour.
# These count the calls for ONE seat.
refill_calls() { grep -c . "$FAKE_REFILL_ARGS" 2>/dev/null || true; }
refill_calls_for() { # <seat> -> how many times dispatch-refill was called for that seat
  grep -c -- "--seat $1\b" "$FAKE_REFILL_ARGS" 2>/dev/null || true
}
seat_of() { printf '%s' "$1" | sed -n 's/.*"seat":"\([^"]*\)".*/\1/p'; }
started_of() { printf '%s' "$1" | sed -n 's/.*"started":\([0-9]*\).*/\1/p'; }
running_of_row() { printf '%s' "$1" | sed -n 's/.*"running":\([0-9]*\).*/\1/p'; }

# ---- case 1: a seat with 0 running lanes IS filled ----------------------------------------------------------
# The finished-row hook only fires when a lane ENDS, so a seat that never dispatched is invisible to
# it. This is the case the sweep exists for: the board says 0, the sweep dispatches until the seat
# says `refill: none`.
setup '[{"seat":"ns/box/idle--claude","running_local":0}]'
export FAKE_REFILL_MAX=3
out="$(run_sweep --json)"; rc=$?
assert_eq "$rc" "0" "case1: exit 0"
row_idle="$(printf '%s\n' "$out" | grep 'idle--claude')"
assert_eq "$(started_of "$row_idle")" "3" "case1: the 0-lane seat is dispatched until refill says none"
# 4 CALLS for 3 dispatches: the loop asks a 4th time, is told `refill: none`, and stops. Asserting
# the call count as if every call dispatched would pin the loop's off-by-one probe as a feature.
assert_eq "$(refill_calls_for ns/box/idle--claude)" "4" "case1: dispatch-refill called until it answered none (3 dispatched + the 4th that says none)"

# ---- case 2: a seat at the cap is NOT filled ----------------------------------------------------------------
# AUTOPILOT_REFILL_PER_SEAT is 8; the board says busy--claude is already at 8. Zero calls for it.
# The TOTAL row (running_local 99) sits in the fixture too: reading it as a seat's own count would
# leave this seat "full" for the wrong reason, so case 1's 0-lane seat is the counter-check.
setup '[{"seat":"ns/box/busy--claude","running_local":8}]'
export FAKE_REFILL_MAX=3
out="$(run_sweep --json)"; rc=$?
assert_eq "$rc" "0" "case2: exit 0"
row_busy="$(printf '%s\n' "$out" | grep 'busy--claude')"
assert_eq "$(started_of "$row_busy")" "0" "case2: a seat at the cap gets no dispatch"
assert_eq "$(refill_calls_for ns/box/busy--claude)" "0" "case2: dispatch-refill never called for the full seat"
assert_eq "$(running_of_row "$row_busy")" "8" "case2: the board's own count is what decided it"

# ---- case 3: every non-dispatchable ticket is listed with its reason ---------------------------------------
# ID_MERGED is merged on origin/develop, ID_WAITING carries waiting_on: both are reasons, and
# startable counts only ID_CLEAR.
setup '[{"seat":"ns/box/idle--claude","running_local":0}]'
export FAKE_REFILL_MAX=0                      # no dispatch: the reasons are the assertion
out="$(run_sweep --json)"
row="$(printf '%s\n' "$out" | grep 'idle--claude')"
assert_contains "$row" "\"reason\":\"waiting_on\"" "case3: the waiting_on ticket is listed"
assert_contains "$row" "$ID_WAITING" "case3: ...by id"
assert_contains "$row" "\"reason\":\"merged\"" "case3: the merged ticket is listed"
assert_contains "$row" "$ID_MERGED" "case3: ...by id"
assert_contains "$row" "\"startable\":1" "case3: only the clear ticket counts as startable"
assert_not_contains "$row" "$ID_CLEAR" "case3: the startable ticket is not listed as a reason"

# ---- case 4: a queue that cannot be read is reported, never silently empty ----------------------------------
setup '[{"seat":"ns/box/idle--claude","running_local":0}]'
printf 'not json\n' > "$FAKE_MODE_DIR/queue"
out="$(run_sweep --json)"
row="$(printf '%s\n' "$out" | grep 'idle--claude')"
assert_contains "$row" "\"reason\":\"queue_unreadable\"" "case4: an unreadable queue is a reason"
assert_contains "$row" "\"startable\":0" "case4: ...and not a startable count"

# ---- case 5: the address is namespace/courier/member; an offline seat is never filled ------------------------
setup '[{"seat":"ns/box/idle--claude","running_local":0},{"seat":"ns/box/busy--claude","running_local":0}]'
export FAKE_REFILL_MAX=0
out="$(run_sweep --json)"
assert_contains "$out" "ns/box/idle--claude" "case5: the seat address is the full address"
assert_not_contains "$out" "offline--claude" "case5: an offline seat is never filled"
# And the address the sweep handed dispatch-refill is the full one, not the bare member.
setup '[{"seat":"ns/box/idle--claude","running_local":0}]'
export FAKE_REFILL_MAX=1
run_sweep --json >/dev/null
assert_contains "$(cat "$FAKE_REFILL_ARGS")" "--seat ns/box/idle--claude" "case5: dispatch-refill gets the full address"

# ---- case 5b: a seat whose member whoami does not list stays BARE, and a bare-member board row counts ----
# Two failure modes the board-key rule exists for, both of which over-dispatch if read as 0:
#   (a) whoami lists only busy--claude, so idle--claude has no address to qualify into. Qualifying
#       it anyway would hand dispatch-refill an address for a seat nobody measured.
#   (b) the ledger wrote idle--claude's rows under its BARE member, not its address. A sweep that
#       matched only the full address reads that seat as 0 and dispatches over a full one.
cat > "$FAKE_MODE_DIR/whoami" <<'EOF'
address:   ns/box/fleet-cli   (this CLI's identity; replies land in `fleet inbox`)
namespace: ns
courier:   box
local members:
  ns/box/busy--claude  kinds=["chat", "dispatch"]
  ns/box/fleet-cli     kinds=["dispatch"]
EOF
printf '[{"seat":"idle--claude","running_local":8}]' > "$FAKE_BOARD_FILE"
export FAKE_REFILL_MAX=3
out5b="$(run_sweep --json)"
row5b="$(printf '%s\n' "$out5b" | grep '"seat":"idle--claude"')"
assert_eq "$(started_of "$row5b")" "0" "case5b: a seat whoami does not list stays bare AND its bare-member count stops the fill"
assert_eq "$(refill_calls_for idle--claude)" "0" "case5b: dispatch-refill not called for the seat already at 8"

# ---- case 6: single instance ------------------------------------------------------------------------------
# A second sweep while the first holds the lock prints `already running` and exits 0: a 3-minute
# timer whose sweep outran its interval is normal, and a non-zero every 3 minutes reads as a broken unit.
setup '[{"seat":"ns/box/idle--claude","running_local":0}]'
export FAKE_REFILL_MAX=0
mkdir -p "$AUTOPILOT_HOME/state"
exec 8>"$AUTOPILOT_HOME/state/refill-sweep.lock"
flock -n 8 || fail "case6: could not take the lock in the test"
out6="$(run_sweep --json)"; rc6=$?
exec 8>&-
assert_eq "$rc6" "0" "case6: an already-running sweep exits 0"
assert_contains "$out6" "already running" "case6: says why"
assert_eq "$(refill_calls)" "0" "case6: nothing dispatched while another sweep holds the lock"

# ---- case 7 (negative control): the board's count decides, it is not decorative ------------------------------
# A mutant that drops the fill-target comparison dispatches for the FULL seat as well: 8 calls it
# must not make. Shown RED before GREEN. The mutant lives beside the scripts tree so its relative
# requires resolve.
MUTANT_DIR="$TEST_TMP/mutant-scripts"; mkdir -p "$MUTANT_DIR"
# The mutation makes the fill-target guard ALWAYS pass, so a seat at the cap is filled too. The
# `cmp -s` below is the check that the mutation landed: a mutant built from a pattern that missed
# the anchor is identical to the real script and would report a passing control while proving
# nothing. `#` is the delimiter because the guard's text has no `#` but does have `|`.
sed 's#\[ "\$running" -lt "\$PER_SEAT" \] || break#[ 0 -lt 1 ] || break#' "$SCRIPT" > "$MUTANT_DIR/refill-sweep.sh"
if cmp -s "$SCRIPT" "$MUTANT_DIR/refill-sweep.sh"; then
  fail "case7: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_DIR/lib"
  setup '[{"seat":"ns/box/busy--claude","running_local":8}]'
  export FAKE_REFILL_MAX=3
  out7m="$(bash "$MUTANT_DIR/refill-sweep.sh" --repo-root "$REPO_ROOT" --json 2>&1)"; rc7m=$?
  row7m="$(printf '%s\n' "$out7m" | grep 'busy--claude')"
  # RED: the mutant fills the seat that was already at the cap.
  if [ "$(started_of "$row7m")" = "0" ]; then
    fail "case7: RED — the mutant did NOT fill the full seat, so the target check is not load-bearing"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  # GREEN: the real script, same board, dispatches nothing for that seat.
  setup '[{"seat":"ns/box/busy--claude","running_local":8}]'
  export FAKE_REFILL_MAX=3
  out7g="$(run_sweep --json)"
  row7g="$(printf '%s\n' "$out7g" | grep 'busy--claude')"
  assert_eq "$(started_of "$row7g")" "0" "case7: GREEN — the real script leaves the full seat alone"
fi

finalize_test