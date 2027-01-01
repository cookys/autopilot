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
#   round 5 (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA): one ticket in state=waiting, one 不可派
#            intake ticket (title tag, no implementation content) and one carrying an EMPTY wait
#            object — the first two are NAMED as skips (state_waiting / not_dispatchable) and
#            never start; the third STAYS STARTABLE (an emptied wait is not a wait: the retired
#            String() shape read String({}) as "[object Object]" and stranded requeued tickets).
#            The two plain tickets still start: one parked ticket never idles the seat. A QUEUED
#            ticket marked 不可派 also never starts: requeue clears the wait, not the marker.
#            The marker check therefore runs for open AND queued rows; only the wait class is
#            exempt for queued.
#   negative control: a mutant that restores the retired early-exit shape (the start gate
#            never collects) starts NOTHING in a fresh round — the started count, the dispatch
#            calls and the jsonl rows all go RED. Shown red before green.
#   negative control (round 5): a mutant that drops the 不可派 skip block from the shared
#            predicate's call site starts the intake ticket and reports no reason — RED.
#            The mutants below run as dot-files BESIDE the real script (scripts/.refill-sweep-
#            mutantN.$$.sh), never from a scratch copy: the sweep resolves its claim helper and
#            the shared predicate ($SELF_DIR/lib/dispatch-skip.js) relative to its own location,
#            so a TMP copy dies on the missing lib instead of isolating the marker class. Each
#            mutant run is asserted to have produced a row (exit 0 and nonempty output), so a
#            broken mutant can never masquerade as a green control.
#   round timing (Fleet-Task 01MB58K12S937TQMT7EEJVBPC7): the scan child prints exactly one
#            `refill-sweep: round done total=… lists=… stale_locks=… recovery=… seats=… other=…
#            started=…` line per round on stderr. A normal round carries all five segments and
#            they add up to total; --dry-run reports it too; a failed list read still reports it
#            and leaves the exit code alone; the process that only found the lock held runs no
#            scan and prints nothing.
# 流水線執行負對照。
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/refill-sweep.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/refill-sweep.sh does not exist" >&2
  exit 1
fi
# The mutants are dot-files beside the real script, removed on EXIT (cleanup_test_tmp goes first
# so the harness tmp cleanup is never skipped by the mutant removal).
SCRIPT_DIR="$(dirname "$SCRIPT")"
MUT5="$SCRIPT_DIR/.refill-sweep-mutant5.$$.sh"
MUTG="$SCRIPT_DIR/.refill-sweep-mutant.$$.sh"
trap 'rm -f "$MUT5" "$MUTG"; cleanup_test_tmp' EXIT

# ---- isolation: sandboxed HOME/state/TMPDIR, empty manifest dirs, fake fleet -------------------------------
export XDG_CONFIG_HOME="$TEST_TMP/home/.config"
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
  'directory --local') if [ "${TWO_SEATS:-0}" = 1 ]; then printf 'alpha state=live\nbeta state=live\n'; else printf 'alpha state=live\n'; fi ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n  ns/box/beta\n' ;;
  'lock list') cat "$FAKE_DIR/locked" 2>/dev/null || true ;;
  'child live') cat "$FAKE_DIR/child-live" 2>/dev/null || printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'tasks --assignee') if [ "${TWO_SEATS:-0}" = 1 ]; then case "$3" in */beta|beta) cat "$FAKE_DIR/queue-beta" ;; *) cat "$FAKE_DIR/queue-alpha" ;; esac; else cat "$FAKE_DIR/queue"; fi ;;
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
target=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target=1; shift 2 ;;
    --task) task="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$target" -eq 1 ]; then
  printf 'TARGET_ADMITTED=1\nTARGET_RESERVE_TOKEN=test-token\n'
  exit 0
fi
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
printf '%s\n' '{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0},{"seat":"ns/box/beta","gw_in_flight":0}]}' > "$FAKE_DIR/board"
cat > "$FAKE_DIR/check.js" <<'CHECK'
process.exit(0);
CHECK
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js"

cat > "$FAKE_DIR/queue" <<'QUEUE'
[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","refill_ok":true,"title":"first"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P1","refill_ok":true,"title":"second"},{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P2","refill_ok":true,"title":"third"},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","priority":"P2","refill_ok":true,"title":"fourth"}]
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
[{"task_id":"01EEEEEEEEEEEEEEEEEEEEEEEE","state":"open","priority":"P1","refill_ok":true,"title":"fifth"},{"task_id":"01FFFFFFFFFFFFFFFFFFFFFFFF","state":"open","priority":"P1","refill_ok":true,"title":"sixth"},{"task_id":"01GGGGGGGGGGGGGGGGGGGGGGGG","state":"open","priority":"P0","waiting_on":"release:hub@abc1234","refill_ok":true,"title":"waiting typed"},{"task_id":"01HHHHHHHHHHHHHHHHHHHHHHHH","state":"task_accepted","priority":"P0","refill_ok":true,"title":"accepted not open"}]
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

# ---- round 5 (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA): the 不可派 classes are NAMED, never started -------
# A ticket in state=waiting, a 不可派 intake ticket (title tag, no implementation content), one
# QUEUED ticket carrying the same 不可派 marker, and one carrying an EMPTY waiting_on object.
# The first three are reported as skips and never dispatched — requeue clears a WAIT, never the
# marker —; the fourth STAYS startable: an emptied wait is not a wait (the retired String() shape
# read String({}) as "[object Object]" and stranded every requeued ticket). The two plain tickets
# still start: one parked ticket must never idle the seat.
cat > "$FAKE_DIR/queue" <<'QUEUE5'
[{"task_id":"01JJJJJJJJJJJJJJJJJJJJJJJJ","state":"waiting","priority":"P0","refill_ok":true,"title":"parked ticket"},{"task_id":"01KKKKKKKKKKKKKKKKKKKKKKKK","state":"open","priority":"P0","refill_ok":true,"title":"長期用量收件 不可派"},{"task_id":"01ZZZZZZZZZZZZZZZZZZZZZZZZ","state":"queued","priority":"P0","refill_ok":true,"title":"長期用量收件 不可派"},{"task_id":"01YYYYYYYYYYYYYYYYYYYYYYYY","state":"open","priority":"P1","waiting_on":{},"refill_ok":true,"title":"requeued empty wait"},{"task_id":"01MMMMMMMMMMMMMMMMMMMMMMMM","state":"open","priority":"P1","refill_ok":true,"title":"plain seventh"},{"task_id":"01NNNNNNNNNNNNNNNNNNNNNNNN","state":"open","priority":"P2","refill_ok":true,"title":"plain eighth"}]
QUEUE5
: > "$FAKE_CALLS"
: > "$FAKE_DIR/locked"
jsonl_before_r5="$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json 2>/dev/null)"
rc=$?
assert_eq "$rc" '0' 'round5: sweep exits 0'
assert_contains "$out" '"reason":"state_waiting"' 'round5: the waiting ticket is NAMED state_waiting'
assert_contains "$out" '"reason":"not_dispatchable"' 'round5: the 不可派 intake ticket is NAMED not_dispatchable'
# Every parked ticket leaves the candidates BY ID: reasons are {id, reason} pairs, so a
# whole-row not-contains would false-positive on the pair itself.
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01JJJJJJJJJJJJJJJJJJJJJJJJ'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'round5: the waiting ticket leaves the candidates'
fi
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01KKKKKKKKKKKKKKKKKKKKKKKK'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'round5: the 不可派 intake ticket leaves the candidates'
fi
# The QUEUED ticket carrying the marker is refused too: it is otherwise pickable, so only the
# marker check keeps it out — requeue cleared no wait here, the marker alone decides.
if node -e 'const j=JSON.parse(process.argv[1]); const p=(j.reasons||[]).find(x=>x.id===process.argv[2]); process.exit(p && p.reason==="not_dispatchable" ? 0 : 1)' "$out" '01ZZZZZZZZZZZZZZZZZZZZZZZZ'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'round5: the queued 不可派 ticket is NAMED not_dispatchable'
fi
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?1:0)' "$out" '01ZZZZZZZZZZZZZZZZZZZZZZZZ'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'round5: the queued 不可派 ticket leaves the candidates'
fi
# The emptied wait is NOT a wait: this ticket must stay a candidate.
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id===process.argv[2])?0:1)' "$out" '01YYYYYYYYYYYYYYYYYYYYYYYY'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'round5: an EMPTIED wait is not a wait — the requeued ticket stays a candidate'
fi
assert_contains "$out" '"startable":3' 'round5: the requeued ticket and the two plain tickets are startable'
assert_contains "$out" '"started":2' 'round5: the cap still starts two despite the parked tickets'
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt 2 ]; do i=$((i + 1)); sleep 0.05; done
assert_not_contains "$(cat "$FAKE_CALLS")" '01JJJJJJJJJJJJJJJJJJJJJJJJ' 'round5: the waiting ticket is never dispatched'
assert_not_contains "$(cat "$FAKE_CALLS")" '01KKKKKKKKKKKKKKKKKKKKKKKK' 'round5: the 不可派 intake ticket is never dispatched'
assert_not_contains "$(cat "$FAKE_CALLS")" '01ZZZZZZZZZZZZZZZZZZZZZZZZ' 'round5: the queued 不可派 ticket is never dispatched'
assert_contains "$(cat "$FAKE_CALLS")" '--task 01YYYYYYYYYYYYYYYYYYYYYYYY --foreground' 'round5: the requeued ticket starts (emptied wait is not a wait)'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" "$((jsonl_before_r5 + 2))" 'round5: one jsonl row per start'

# ---- negative control (round 5): dropping the 不可派 marker class goes RED -------------------------------------
# The mutant keeps the wait class (state_waiting / waiting_on) and removes ONLY the marker check
# from the skip block. The intake ticket then reaches the candidates and no reason names it, so
# the marker assertions go RED while the wait assertions stay GREEN — the control isolates the
# marker class instead of collapsing all three. RED before GREEN. The replacement is EMPTY-safe:
# the marker check is a standalone `if (notDispatchable(r)) ...` line, so the mutation forces its
# condition to false and leaves the program syntactically whole.
MUT5="$SCRIPT_DIR/lib/.dispatch-eligibility-mutant5.$$.js"
sed_mutant "$REPO_ROOT/scripts/lib/dispatch-eligibility.js" "$MUT5" \
  's/if (notDispatchable(row)) return/if (false) return/' \
  || fail 'negative control (round 5): mutation anchor missed'
: > "$FAKE_CALLS"
: > "$FAKE_DIR/locked"
out_m5="$(REFILL_SWEEP_ELIGIBILITY_JS="$MUT5" bash "$SCRIPT" --repo-root "$REPO_ROOT" --json 2>/dev/null)"
rc_m5=$?
# The mutant must have PRODUCED a row: an empty output means the mutant itself broke (e.g. a
# scratch copy that cannot resolve $SELF_DIR/lib/dispatch-skip.js), not that the marker class
# flipped — that would make the RED assertions below pass for the wrong reason.
if [ -n "$out_m5" ] && node -e 'JSON.parse(process.argv[1])' "$out_m5"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'mutant5: output must be nonempty valid JSON (the mutant ran)'
fi
assert_eq "$rc_m5" '0' 'mutant5: exits 0 (the marker check removed)'
# The wait class is untouched by this mutant and must still be named.
assert_contains "$out_m5" '"reason":"state_waiting"' 'mutant5: the wait class survives the marker mutant'
# The marker class flips: no reason names the intake ticket, and it reaches the candidates.
assert_not_contains "$out_m5" '"reason":"not_dispatchable"' 'mutant5: RED — the intake ticket is no longer named'
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id==="01KKKKKKKKKKKKKKKKKKKKKKKK")?0:1)' "$out_m5"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'mutant5: RED — the intake ticket reaches the candidates once the marker check is gone'
fi
# The QUEUED marked row flips the same way: with the marker check gone it is pickable and the
# mutant starts it — proof the marker check (not the state guard) is what held it back.
if node -e 'const j=JSON.parse(process.argv[1]); process.exit(j.candidates.some(c=>c.id==="01ZZZZZZZZZZZZZZZZZZZZZZZZ")?0:1)' "$out_m5"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'mutant5: RED — the queued 不可派 ticket reaches the candidates once the marker check is gone'
fi

# ---- negative control: the retired early-exit shape goes RED ------------------------------------------------------
# The mutant makes the start gate never collect — the 2026-12-17 handoff-only behavior (a
# non-dry-run round starts nothing). Against a fresh queue the mutant starts nothing: the
# started count stays 0, no dispatch call happens, no new jsonl row is appended. RED before GREEN.
MUTG="$SCRIPT_DIR/.refill-sweep-mutant.$$.sh"
sed_mutant "$SCRIPT" "$MUTG" 's/\[ -n "\$start_ids" \]/[ -n "" ]/' \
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
out_m="$(bash "$MUTG" --repo-root "$REPO_ROOT" --json 2>/dev/null)"
rc_m=$?
# Same guard as mutant5: the mutant must have produced a row — a broken mutant (e.g. a scratch
# copy that cannot resolve $SELF_DIR/lib/dispatch-skip.js) would make '"started":0' and the
# zero-dispatch assertions pass without the gate mutation ever being exercised.
if [ -n "$out_m" ] && node -e 'JSON.parse(process.argv[1])' "$out_m"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'mutant: output must be nonempty valid JSON (the mutant ran)'
fi
assert_eq "$rc_m" '0' 'mutant: exits 0 (the old early-exit shape)'
assert_contains "$out_m" '"started":0' 'mutant: RED — nothing starts when the gate never collects'
assert_eq "$(count_lines "$FAKE_CALLS")" '0' 'mutant: RED — no dispatch call happens'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" "$jsonl_before" 'mutant: RED — no new jsonl row is appended'


# ---- gateway cap: an unset AUTOPILOT_REFILL_PER_SEAT resolves the seat's cap to the local
# gateway's FREE slots (01MATKAC9X5G9PBB9PMWDXQ44C removed the hardcoded PER_SEAT_DEFAULT=8) ----
# The file-wide isolation export above (AUTOPILOT_REFILL_PER_SEAT=8) is unset for this section:
# the seat's cap then comes from scripts/lib/local-impl-slot.js's AUTOPILOT_LOCAL_SLOTS_CMD seam,
# the same reader the dispatch-refill --target path uses. --max-per-seat lifts the per-ROUND
# clamp (MAX_PER_SEAT, 2) so the gateway answer — not the round clamp — bounds the starts.
#   gw-a: 20 free, 20 queued -> 20 start (beyond the retired default 8; RED on the base, where
#         the cap is 8 and only 8 of the 20 start).
#   gw-b: 0 free -> nothing starts; the row reports per_seat_cap 0.
#   gw-c: unreadable slot count -> the seat opens at its cap; the row flags the fallback and
#         stderr names slots_unreadable.
#   gw-d: env override — AUTOPILOT_REFILL_PER_SEAT=3 with 20 free -> exactly 3 start.
unset AUTOPILOT_REFILL_PER_SEAT
GW_TEST_JSON="$TEST_TMP/gw-test-slots.json"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$GW_TEST_JSON\""
queue_tickets() { # <count> <tag> — a queue of <count> startable tickets (26-char ids) per tag
  node -e 'const a=[]; const n=Number(process.argv[1]); const tag=process.argv[2]; for (let i=0;i<n;i++) a.push({task_id:"01"+tag+String(i).padStart(23,"0"), state:"open", priority:"P"+(i%5), refill_ok:true, title:"gw-"+tag+"-"+i}); process.stdout.write(JSON.stringify(a)+"\n");' "$1" "$2" > "$FAKE_DIR/queue"
}
queue_tickets 20 A
: > "$FAKE_CALLS"
: > "$FAKE_DIR/locked"
gw_jsonl_before="$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")"
# gw-a: the gateway's 20 free slots start all 20 queued tickets.
printf '%s\n' '{"free":20,"draining":false}' > "$GW_TEST_JSON"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json --max-per-seat 20 2>"$TEST_TMP/stderr-gwa")"; rc=$?
assert_eq "$rc" '0' 'gw-a: sweep exits 0'
assert_contains "$out" '"started":20' 'gw-a: 20 free slots start all 20 — beyond the retired default of 8'
assert_contains "$out" '"per_seat_cap":20' 'gw-a: the row reports the gateway-derived cap'
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt 20 ]; do i=$((i + 1)); sleep 0.05; done
assert_eq "$(count_lines "$FAKE_CALLS")" '20' 'gw-a: twenty dispatches (the cap is the gateway, not 8)'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" "$((gw_jsonl_before + 20))" 'gw-a: one jsonl row per start'
# gw-b: a full gateway (0 free) starts nothing; the row names per_seat_cap.
queue_tickets 3 B
: > "$FAKE_CALLS"
: > "$FAKE_DIR/locked"
printf '%s\n' '{"free":0,"draining":false}' > "$GW_TEST_JSON"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json --max-per-seat 20 2>"$TEST_TMP/stderr-gwb")"; rc=$?
assert_eq "$rc" '0' 'gw-b: sweep exits 0'
assert_contains "$out" '"started":0' 'gw-b: a full gateway starts nothing'
assert_contains "$out" '"startable":3' 'gw-b: the three tickets are startable — the gateway is what held them'
assert_contains "$out" '"per_seat_cap":0' 'gw-b: the row reports the gateway-derived cap 0'
assert_contains "$out" '"reason":"per_seat_cap"' 'gw-b: the row names per_seat_cap'
assert_eq "$(count_lines "$FAKE_CALLS")" '0' 'gw-b: no dispatch'
# gw-c: an unreadable slot count no longer starts nothing (c6dc6f99a8, PM ruling
# 01MB32HSAFDVT5KP5W6M9Y79KF (A)): the seat opens at its cap, the lease decides at dispatch
# time, and the row and stderr name the unreadable read.
: > "$FAKE_CALLS"
export AUTOPILOT_LOCAL_SLOTS_CMD="false"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json --max-per-seat 20 2>"$TEST_TMP/stderr-gwc")"; rc=$?
assert_eq "$rc" '0' 'gw-c: sweep exits 0 (an unreadable seat is a report, not a crash)'
assert_contains "$out" '"started":3' 'gw-c: unreadable slot count still starts the three queued tickets'
assert_contains "$out" '"per_seat_cap":20' 'gw-c: the cap is capacity_live + the per-round seat bound'
assert_contains "$out" '"slots_unreadable_fallback":true' 'gw-c: the row flags the fallback'
assert_not_contains "$out" '"reason":"slots_unreadable"' 'gw-c: the fallback is a diagnostic, never a start gate'
assert_contains "$(cat "$TEST_TMP/stderr-gwc" 2>/dev/null)" 'slots_unreadable' 'gw-c: stderr names the unreadable seat'
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt 3 ]; do i=$((i + 1)); sleep 0.05; done
assert_eq "$(count_lines "$FAKE_CALLS")" '3' 'gw-c: exactly three dispatches'
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$GW_TEST_JSON\""
# gw-d: an explicitly set AUTOPILOT_REFILL_PER_SEAT still wins over the gateway answer.
queue_tickets 3 D
: > "$FAKE_CALLS"
: > "$FAKE_DIR/locked"
gw_jsonl_before_d="$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")"
printf '%s\n' '{"free":20,"draining":false}' > "$GW_TEST_JSON"
out="$(AUTOPILOT_REFILL_PER_SEAT=3 bash "$SCRIPT" --repo-root "$REPO_ROOT" --json --max-per-seat 20 2>"$TEST_TMP/stderr-gwd")"; rc=$?
assert_eq "$rc" '0' 'gw-d: sweep exits 0'
assert_contains "$out" '"started":3' 'gw-d: the env cap (3) wins over the gateway (20 free)'
assert_contains "$out" '"per_seat_cap":3' 'gw-d: the row reports the env cap, not the gateway'
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt 3 ]; do i=$((i + 1)); sleep 0.05; done
assert_eq "$(count_lines "$FAKE_CALLS")" '3' 'gw-d: exactly three dispatches (the env cap, not 20)'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" "$((gw_jsonl_before_d + 3))" 'gw-d: one jsonl row per start'
# gw-e: 10 already running + 10 free -> cap is capacity_live + free (20), so the queued
# tickets start. On the double-deduction base the cap was just the 10 free slots and
# capacity_live (10) ate all of it: started 0. The 10 running are digest locks, not in the queue.
queue_tickets 3 E
: > "$FAKE_CALLS"
node -e 'for (let i=0;i<10;i++) console.log(JSON.stringify({name:"digest:01R"+String(i).padStart(23,"0"), state:"ACTIVE", holder:"refill-sweep-start-test"}));' > "$FAKE_DIR/locked"
gw_jsonl_before_e="$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")"
printf '%s\n' '{"free":10,"draining":false}' > "$GW_TEST_JSON"
out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json --max-per-seat 20 2>"$TEST_TMP/stderr-gwe")"; rc=$?
assert_eq "$rc" '0' 'gw-e: sweep exits 0'
assert_contains "$out" '"running":10' 'gw-e: the ten digest locks count as running'
assert_contains "$out" '"started":3' 'gw-e: 10 running + 10 free starts the three queued tickets (no double deduction)'
assert_contains "$out" '"per_seat_cap":20' 'gw-e: the row reports capacity_live + free as the cap'
i=0
while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt 3 ]; do i=$((i + 1)); sleep 0.05; done
assert_eq "$(count_lines "$FAKE_CALLS")" '3' 'gw-e: exactly three dispatches'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" "$((gw_jsonl_before_e + 3))" 'gw-e: one jsonl row per start'
# Restore the file-wide isolation env: the seat-floor rounds below run with the fixed cap 8
# (the gateway seam is gone for them), so the section's unsets must not leak past it.
unset AUTOPILOT_LOCAL_SLOTS_CMD
export AUTOPILOT_REFILL_PER_SEAT=8

# ---- seat-floor exclusion and controls: fresh state for each independent round ----
export TWO_SEATS=1
mkdir -p "$XDG_CONFIG_HOME/fleet"
printf '%s\n' '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","refill_ok":true,"title":"alpha task"}]' > "$FAKE_DIR/queue-alpha"
printf '%s\n' '[{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P1","refill_ok":true,"title":"beta task"}]' > "$FAKE_DIR/queue-beta"
run_floor_case() {
  local name="$1"; shift
  export AUTOPILOT_STATE_DIR="$TEST_TMP/floor-$name"
  mkdir -p "$AUTOPILOT_STATE_DIR"
  printf 'alpha\t%s\nbeta\t%s\n' "$REPO_ROOT" "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
  : > "$FAKE_DIR/locked"
  : > "$FAKE_CALLS"
  floor_out="$(bash "$SCRIPT" --repo-root "$REPO_ROOT" --json "$@" 2>"$TEST_TMP/floor-$name.stderr")"
  floor_rc=$?
  local i=0
  while [ "$i" -lt 100 ] && [ "$(count_lines "$FAKE_CALLS")" -lt "${floor_expected_calls:-0}" ]; do i=$((i + 1)); sleep 0.05; done
}
printf '[seats."beta"]\nenabled = false # disabled\n' > "$XDG_CONFIG_HOME/fleet/seat-floor.toml"
floor_expected_calls=1 run_floor_case excluded
assert_eq "$floor_rc" '0' 'excluded: exits 0'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" '1' 'excluded: only alpha starts'
assert_contains "$(cat "$FAKE_CALLS")" '--seat ns/box/alpha' 'excluded: alpha dispatched'
assert_not_contains "$(cat "$FAKE_CALLS")" '--seat ns/box/beta' 'excluded: beta never dispatched'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '1' 'excluded: exactly one census row'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"reason":"seat_excluded"' 'excluded: census reason'
assert_contains "$floor_out" '"seat":"ns/box/beta","started":0,"startable":0,"candidates":[],"reasons":[{"id":"-","reason":"seat_excluded"}]' 'excluded: JSON row'
printf '[seats.beta]\nenabled = true\n' > "$XDG_CONFIG_HOME/fleet/seat-floor.toml"
floor_expected_calls=2 run_floor_case enabled
assert_eq "$floor_rc" '0' 'enabled: exits 0'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" '2' 'enabled: both seats start'
rm "$XDG_CONFIG_HOME/fleet/seat-floor.toml"
floor_expected_calls=2 run_floor_case absent
assert_eq "$floor_rc" '0' 'absent: exits 0'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" '2' 'absent: both seats start'
printf '[seats.beta]\nenabled = false\n' > "$XDG_CONFIG_HOME/fleet/seat-floor.toml"
floor_expected_calls=0 run_floor_case dry --dry-run
assert_eq "$floor_rc" '0' 'dry: exits 0'
assert_contains "$floor_out" '"reason":"seat_excluded"' 'dry: exclusion is reported'
assert_eq "$(count_lines "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '0' 'dry: no census row written'

# ---- round timing (Fleet-Task 01MB58K12S937TQMT7EEJVBPC7) ------------------------------------------------------
# A round of this sweep runs ~3 minutes and the record said neither when it ended nor which part
# ate the time, so the scan child prints that itself — exactly one stderr line per round:
#   refill-sweep: round done total=<s> lists=<s> stale_locks=<s> recovery=<s> seats=<s> other=<s> started=<n>
# Four cases: a normal round (one line, all five segments, they add up to total), --dry-run (the
# line goes out there too), a list read that fails (the line still goes out and the exit code is
# unchanged), and the process that only found the lock held (it ran no scan, so it prints
# nothing). None of them depends on a ticket starting: the line is the round's own record.
# round_done_count <file> — how many round-done lines a stderr capture holds.
round_done_count() { local n; n="$(grep -c '^refill-sweep: round done ' "$1" 2>/dev/null)"; printf '%s' "${n:-0}"; }
# round_segment_math <line> — "<total in tenths> <segment sum in tenths> <segment count>".
# Tenths keep the comparison integer arithmetic instead of a float tolerance; `started=<n>`
# carries no decimal point, so the same shape check skips it and the count lands on five.
round_segment_math() {
  printf '%s\n' "$1" | awk '
    {
      total = -1; sum = 0; n = 0
      for (i = 1; i <= NF; i++) {
        p = index($i, "="); if (p == 0) continue
        k = substr($i, 1, p - 1); v = substr($i, p + 1)
        if (v !~ /^[0-9]+\.[0-9]$/) continue
        gsub(/\./, "", v); v = v + 0
        if (k == "total") { total = v; continue }
        sum += v; n++
      }
      printf "%d %d %d\n", total, sum, n
    }'
}
# The floor section above exports TWO_SEATS=1 and nothing unsets it; left on, the fake directory
# lists a second seat and the round writes one JSON row per seat. This section's seat map names
# alpha only, so the switch goes back off here and the round stays single-seat.
export TWO_SEATS=0
export AUTOPILOT_STATE_DIR="$TEST_TMP/timing"
mkdir -p "$AUTOPILOT_STATE_DIR"
printf "alpha\t%s\n" "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
: > "$FAKE_DIR/locked"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep.lock"

bash "$SCRIPT" --repo-root "$REPO_ROOT" --json > /dev/null 2>"$TEST_TMP/stderr-timing"
rc_t=$?
assert_eq "$rc_t" '0' 'timing: a normal round exits 0'
assert_eq "$(round_done_count "$TEST_TMP/stderr-timing")" '1' 'timing: exactly one round-done line'
line_t="$(grep -m1 '^refill-sweep: round done ' "$TEST_TMP/stderr-timing")"
read -r t_total t_sum t_n <<< "$(round_segment_math "$line_t")"
assert_eq "$t_n" '5' 'timing: the line carries all five segments'
# The task's tolerance is 0.2 s. The implementation keeps the remainder in tenths, so the
# difference is 0 here — asserted inside the tolerance, not at the implementation's precision.
t_diff=$(( t_total > t_sum ? t_total - t_sum : t_sum - t_total ))
if [ "$t_diff" -le 2 ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "timing: the five segments add up to total (off by ${t_diff} tenths): $line_t"
fi
if grep -qE 'started=[0-9]+$' <<<"$line_t"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "timing: the line ends with an integer started= count: $line_t"
fi

# --dry-run runs the same scan (it only skips the starts), so it reports the same line.
bash "$SCRIPT" --repo-root "$REPO_ROOT" --json --dry-run > /dev/null 2>"$TEST_TMP/stderr-timing-dry"
assert_eq "$(round_done_count "$TEST_TMP/stderr-timing-dry")" '1' 'timing-dry: a dry run reports one line too'

# A list read that fails: the round ends early on its own exit code and the line STILL goes out —
# the record must not go missing exactly when the round went wrong.
cat > "$FAKE_DIR/fleet-dirfail" <<'DIRFAIL'
#!/usr/bin/env bash
if [ "$1 $2" = "directory --local" ]; then echo "fake fleet: directory unreadable" >&2; exit 1; fi
exec "$FAKE_DIR/fleet" "$@"
DIRFAIL
chmod +x "$FAKE_DIR/fleet-dirfail"
AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet-dirfail" bash "$SCRIPT" --repo-root "$REPO_ROOT" --json > /dev/null 2>"$TEST_TMP/stderr-timing-fail"
rc_tf=$?
assert_eq "$rc_tf" '3' 'timing-fail: the exit code is unchanged by the timing line'
assert_eq "$(round_done_count "$TEST_TMP/stderr-timing-fail")" '1' 'timing-fail: the early exit still reports one line'

# The process that only found the lock held runs no scan, so it prints nothing: the line belongs
# to the round that ran, not to the request that was turned away. The lock is held by a separate
# process for the length of the run, and the turn-away is confirmed on stdout so a lock that was
# never taken cannot pass this case by accident.
rm -f "$TEST_TMP/lock-held"
( exec 9>"$AUTOPILOT_STATE_DIR/refill-sweep.lock"; flock 9; printf 'held\n' > "$TEST_TMP/lock-held"; sleep 4 ) &
timing_holder=$!
i=0
while [ "$i" -lt 60 ] && [ ! -f "$TEST_TMP/lock-held" ]; do i=$((i + 1)); sleep 0.05; done
bash "$SCRIPT" --repo-root "$REPO_ROOT" --json --dry-run > "$TEST_TMP/timing-lock.stdout" 2>"$TEST_TMP/stderr-timing-lock"
rc_tl=$?
wait "$timing_holder" 2>/dev/null || true
rm -f "$TEST_TMP/lock-held" "$AUTOPILOT_STATE_DIR/refill-sweep.lock"
assert_eq "$rc_tl" '0' 'timing-lock: the turned-away request exits 0'
assert_contains "$(cat "$TEST_TMP/timing-lock.stdout" 2>/dev/null)" 'already running' 'timing-lock: the lock really was held'
assert_eq "$(round_done_count "$TEST_TMP/stderr-timing-lock")" '0' 'timing-lock: the process that ran no scan prints nothing'

# Negative control: the clock is the only thing that makes the line appear, so a mutant that
# never arms it reports nothing and the `exactly one line` assertions above go RED — proof they
# read the script's own output rather than a fixture. Shown red before green. The mutant is also
# asserted to have really run a round, so a copy that dies early cannot masquerade as a red
# control; the failure message carries what the mutant actually emitted.
MUTT="$SCRIPT_DIR/.refill-sweep-mutant-timing.$$.sh"
sed_mutant "$SCRIPT" "$MUTT" 's/^SWEEP_T_ARMED=1$/SWEEP_T_ARMED=0/' \
  || fail 'negative control: timing mutation anchor missed'
bash "$MUTT" --repo-root "$REPO_ROOT" --json > "$TEST_TMP/timing-mut.stdout" 2>"$TEST_TMP/stderr-timing-mut"
rc_mt=$?
rm -f "$MUTT"
if [ "$rc_mt" -eq 0 ] && [ -s "$TEST_TMP/timing-mut.stdout" ] \
   && node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean); if(!l.length) process.exit(1); for (const x of l) JSON.parse(x);' "$TEST_TMP/timing-mut.stdout" 2>/dev/null; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "negative control: the mutant ran a round (rc=$rc_mt stdout='$(head -c 160 "$TEST_TMP/timing-mut.stdout" 2>/dev/null)' stderr='$(head -c 160 "$TEST_TMP/stderr-timing-mut" 2>/dev/null)')"
fi
assert_eq "$rc_mt" '0' 'negative control: the mutant still exits 0'
assert_eq "$(round_done_count "$TEST_TMP/stderr-timing-mut")" '0' 'negative control: RED — an unarmed clock reports no line at all'

finalize_test