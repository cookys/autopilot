#!/usr/bin/env bash
# refill-sweep-start.test.sh — a non-dry-run round of scripts/refill-sweep.sh STARTS its capped
# candidates (Fleet-Task 01MA0FT00ECE8GA9NH296BQEPT: the 2026-12-17 handoff-only round left
# every seat's queue untouched, so seats with startable tickets never got in-flight work).
#   round 1: four startable tickets in the queue, cap 2 -> exactly the first two (P1, P1) start
#            as detached `dispatch-refill --task <id> --foreground` runs; the other two wait;
#            one jsonl row per start; a per-task log exists; the stderr line names the task.
#   round 2: the started tickets' digest claims are in `lock list` -> skipped, never restarted;
#            the two waiting tickets start; each ticket has been dispatched exactly once.
#   round 3: all four claims held -> nothing starts; the row reports running 4, started 0.
#   round 4 (per-ticket, 機制 5): one ticket parks as a typed wait (waiting_on non-empty) and one
#            leaves the open state — NEITHER suppresses the seat's other startable tickets: the
#            two plain open tickets still start, the waiting row is reported as reason
#            waiting_on and the non-open row simply never enters the candidates.
#   negative control: a mutant that restores the retired early-exit shape (the start gate
#            never collects) starts NOTHING in a fresh round — the started count, the dispatch
#            calls and the jsonl rows all go RED. Shown red before green.
# 流水線執行負對照。
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/refill-sweep.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/refill-sweep.sh does not exist" >&2
  exit 1
fi

# ---- isolation: sandboxed HOME/state/TMPDIR, empty manifest dirs, fake fleet -------------------------------
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR"
assert_eq "${AUTOPILOT_STATE_DIR:-$AUTOPILOT_HOME/state}" "$TEST_TMP/home/state" 'state directory is isolated from the caller'
# Isolation: the sweep must never read the host's real dispatch manifests or fast-disk runs dir.
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/dispatch-calls"
mkdir -p "$FAKE_DIR"
: > "$FAKE_CALLS"

# count_lines <file> — non-empty line count, 0 when the file does not exist yet.
count_lines() { local n; n="$(grep -c . "$1" 2>/dev/null)"; printf '%s' "${n:-0}"; }

# ---- fake fleet -------------------------------------------------------------------------------------------
# Only the calls the sweep makes. `lock list` cats the claim file the fake dispatch-refill
# writes, so a started ticket is invisible to the next round exactly like a real digest claim.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') cat "$FAKE_DIR/locked" 2>/dev/null || true ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"

# ---- fake dispatch-refill --------------------------------------------------------------------------------
# The REFILL_SWEEP_REFILL_SH seam: records every start and writes the digest claim the real
# dispatch-refill holds until its run ends.
cat > "$FAKE_DIR/dispatch-refill.sh" <<'REFILL'
#!/usr/bin/env bash
# Record the FULL call line BEFORE parsing: $* after the shift loop below is empty, and an empty
# line is invisible both to count_lines (grep -c .) and to the --task assertions.
args_all="$*"
task=""
while [ $# -gt 0 ]; do
  case "$1" in
    --task) task="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\n' "$args_all" >> "$FAKE_CALLS"
if [ -n "$task" ]; then
  printf '{"name":"digest:%s","state":"ACTIVE","holder":"refill-sweep-start-test"}\n' "$task" >> "$FAKE_DIR/locked"
fi
echo "refill: started $task"
REFILL
chmod +x "$FAKE_DIR/dispatch-refill.sh"
export REFILL_SWEEP_REFILL_SH="$FAKE_DIR/dispatch-refill.sh"

cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
export REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js"
printf '%s\n' '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}' > "$FAKE_DIR/board"
cat > "$FAKE_DIR/check.js" <<'CHECK'
process.exit(0);
CHECK
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js"

cat > "$FAKE_DIR/queue" <<'QUEUE'
[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","title":"first"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P1","title":"second"},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P2","title":"third"},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","priority":"P2","title":"fourth"}]
QUEUE

# The seat map names this repo for alpha; the merged check is the fake above (exit 0 = clear).
printf "alpha\t%s\n" "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
: > "$FAKE_DIR/locked"

# ---- round 1: cap 2 of 4 startable; the first two (P1, P1) start, the rest wait --------------------------------
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json 2>"$TEST_TMP/stderr-r1")"
rc=$?
assert_eq "$rc" '0' 'round1: sweep exits 0'
assert_contains "$out" '"started":2' 'round1: exactly the capped two starts'
assert_contains "$out" '"max_start_per_round":2' 'round1: the row reports the cap'
# The spawns are detached: poll (bounded, ~5 s cap) until both the calls AND the digest claims
# are on disk — the claims are what round 2 must see, so waiting for calls alone is a race.
i=0
while [ "$i" -lt 100 ] && { [ "$(count_lines "$FAKE_CALLS")" -lt 2 ] || [ "$(count_lines "$FAKE_DIR/locked")" -lt 2 ]; }; do
  i=$((i + 1)); sleep 0.05
done
assert_eq "$(count_lines "$FAKE_CALLS")" '2' 'round1: no more than max_start_per_round dispatches'
assert_contains "$(cat "$FAKE_CALLS")" '--task 01AAAAAAAAAAAAAAAAAAAAAAAA --foreground' 'round1: first ticket started pinned and foreground'
assert_contains "$(cat "$FAKE_CALLS")" '--task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground' 'round1: second ticket started pinned and foreground'
assert_not_contains "$(cat "$FAKE_CALLS")" '01CCCCCCCCCCCCCCCCCCCCCCCC' 'round1: the third startable waits for the next round'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" '2' 'round1: one jsonl row per start'
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-sweep/refill-01AAAAAAAAAAAAAAAAAAAAAAAA.log" 'round1: the per-task log exists'
assert_contains "$(cat "$TEST_TMP/stderr-r1" 2>/dev/null)" 'started task=01AAAAAAAAAAAAAAAAAAAAAAAA' 'round1: the stderr line names the task'

# ---- round 2: started tickets are claimed -> skipped; the two waiting ones start --------------------------------
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json 2>>"$TEST_TMP/stderr-r2")"
rc=$?
assert_eq "$rc" '0' 'round2: sweep exits 0'
assert_contains "$out" '"running":2' 'round2: the two started tickets count as running (their digest claims)'
assert_contains "$out" '"started":2' 'round2: the two waiting tickets start'
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt 4 ]; do i=$((i + 1)); sleep 0.05; done
assert_eq "$(count_lines "$FAKE_CALLS")" '4' 'round2: total dispatches is four'
assert_eq "$(grep -c -- '--task 01AAAAAAAAAAAAAAAAAAAAAAAA' "$FAKE_CALLS" || true)" '1' 'round2: first ticket dispatched exactly once (never restarted)'
assert_eq "$(grep -c -- '--task 01BBBBBBBBBBBBBBBBBBBBBBBB' "$FAKE_CALLS" || true)" '1' 'round2: second ticket dispatched exactly once (never restarted)'
assert_contains "$(cat "$FAKE_CALLS")" '--task 01CCCCCCCCCCCCCCCCCCCCCCCC' 'round2: third ticket started'
assert_contains "$(cat "$FAKE_CALLS")" '--task 01DDDDDDDDDDDDDDDDDDDDDDDD' 'round2: fourth ticket started'

# ---- round 3: all four claims held -> nothing starts ---------------------------------------------------------------
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_DIR/locked")" -lt 4 ]; do i=$((i + 1)); sleep 0.05; done
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json 2>>"$TEST_TMP/stderr-r3")"
rc=$?
assert_eq "$rc" '0' 'round3: sweep exits 0'
assert_contains "$out" '"running":4' 'round3: all four tickets count as running'
assert_contains "$out" '"started":0' 'round3: nothing restarts'
assert_eq "$(count_lines "$FAKE_CALLS")" '4' 'round3: total dispatches still four'

# ---- round 4 (per-ticket, 機制 5): one waiting ticket never suppresses the seat's other work ---------
# The queue now carries five rows: the two still-startable plain open tickets (E, F), one ticket
# parked on a TYPED wait (G, waiting_on non-empty — v4 備註: open 篩，排除帶 typed 等待的單) and one
# that left the open state (H, task_accepted). Per-ticket judgment: G is reported as reason
# waiting_on and H never enters the candidates, but E and F still start this round — a single
# waiting ticket must not idle the whole seat.
cat > "$FAKE_DIR/queue" <<'QUEUE4'
[{"task_id":"01EEEEEEEEEEEEEEEEEEEEEEEE","state":"open","priority":"P1","title":"fifth"},{"task_id":"01FFFFFFFFFFFFFFFFFFFFFFFF","state":"open","priority":"P1","title":"sixth"},{"task_id":"01GGGGGGGGGGGGGGGGGGGGGGGG","state":"open","priority":"P0","waiting_on":"release:hub@abc1234","title":"waiting typed"},{"task_id":"01HHHHHHHHHHHHHHHHHHHHHHHH","state":"task_accepted","priority":"P0","title":"accepted not open"}]
QUEUE4
: > "$FAKE_CALLS"
: > "$FAKE_DIR/locked"
jsonl_before_r4="$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json 2>/dev/null)"
rc=$?
assert_eq "$rc" '0' 'round4: sweep exits 0'
assert_contains "$out" '"reason":"waiting_on"' 'round4: the typed-wait ticket is reported waiting_on (excluded, per ticket)'
# The row reports the waiting ticket BY ID — reasons are {id, reason} pairs (the documented
# stream-2 shape) — so a whole-row not-contains would false-positive on that pair. The id must
# be absent from the CANDIDATES array instead: the same parsed-membership pattern the sweep
# test's case8/12/13 use.
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01GGGGGGGGGGGGGGGGGGGGGGGG'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'round4: the waiting ticket leaves the candidates'
fi
assert_not_contains "$out" '01HHHHHHHHHHHHHHHHHHHHHHHH' 'round4: the non-open ticket never enters the candidates'
assert_contains "$out" '"startable":2' 'round4: the two plain open tickets stay startable despite the waiting one'
assert_contains "$out" '"max_start_per_round":2' 'round4: the round cap is unchanged by the waiting ticket'
assert_contains "$out" '"started":2' 'round4: one waiting ticket does not idle the seat — both start'
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt 2 ]; do i=$((i + 1)); sleep 0.05; done
assert_contains "$(cat "$FAKE_CALLS")" '--task 01EEEEEEEEEEEEEEEEEEEEEEEE --foreground' 'round4: the first plain open ticket starts'
assert_contains "$(cat "$FAKE_CALLS")" '--task 01FFFFFFFFFFFFFFFFFFFFFFFF --foreground' 'round4: the second plain open ticket starts'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" "$((jsonl_before_r4 + 2))" 'round4: one jsonl row per start'

# ---- negative control: the retired early-exit shape goes RED ------------------------------------------------------
# The mutant makes the start gate never collect — the 2026-12-17 handoff-only behavior (a
# non-dry-run round starts nothing). Against a fresh queue the mutant starts nothing: the
# started count stays 0, no dispatch call happens, no new jsonl row is appended. RED before GREEN.
MUT_DIR="$TEST_TMP/mutant-scripts"; mkdir -p "$MUT_DIR"
sed_mutant "$SCRIPT" "$MUT_DIR/refill-sweep.sh" 's/\[ -n "\$start_ids" \]/[ -n "" ]/' \
  || fail 'negative control: mutation anchor missed'
# The sweep resolves its claim helper relative to ITS OWN directory (SELF_DIR/refill-claim.sh,
# D2 seam REFILL_SWEEP_CLAIM_SH); a mutant copied elsewhere would fail closed ("claim store
# unreadable", exit 4) before the start gate ever runs, and the RED below would prove nothing
# about the mutation. Point the seam at the real helper instead.
export REFILL_SWEEP_CLAIM_SH="$REPO_ROOT/scripts/refill-claim.sh"
# Fresh queue state: the real script on this state starts two (round 1 proved it), so a RED
# below is attributable to the mutant, not to leftover claims from rounds 1-2.
: > "$FAKE_CALLS"
: > "$FAKE_DIR/locked"
jsonl_before="$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")"
out_m="$(bash "$MUT_DIR/refill-sweep.sh" --repo-root "$REPO_ROOT" --json 2>/dev/null)"
rc_m=$?
assert_eq "$rc_m" '0' 'mutant: exits 0 (the old early-exit shape)'
assert_contains "$out_m" '"started":0' 'mutant: RED — nothing starts when the gate never collects'
assert_eq "$(count_lines "$FAKE_CALLS")" '0' 'mutant: RED — no dispatch call happens'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" "$jsonl_before" 'mutant: RED — no new jsonl row is appended'

finalize_test