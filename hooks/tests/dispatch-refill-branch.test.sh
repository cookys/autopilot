#!/usr/bin/env bash
# Branch selection and candidate filters for scripts/dispatch-refill.sh.
#   1. a startable ticket exists → ticket-run called once with the right --fleet-task/--branch
#   1b. a re-dispatch whose feat/auto-<id8> branch already exists rotates to a free branch name
#   1m. negative control (state-filter): task_accepted / result_reported are never re-picked —
#      a mutant that re-admits them picks the oldest non-open ticket instead (shown red before green).
#   2. a ticket with waiting_on is not picked (the next one is)
#   5. negative control: with the waiting_on filter removed (mutant), case 2's ticket would be
#      picked first — the mutant run must differ from the real run (shown red before green).
#   6. negative control (merged-fallback): a claim failure must NOT walk past the merged check —
#      the merged ticket is never claimed, so the pick stays `refill: none` (red on the mutant).
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"

# ---- case 1: a startable ticket exists → dispatched once with the right flags --------------------------
setup_fleet
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case1: exit 0"
assert_contains "$out" "refill: dispatched" "case1: says dispatched"
# The child is detached: wait for its ticket-run call to land.
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
# ID_A is merged on origin/develop → skipped; ID_C has waiting_on → skipped; ID_B is picked.
n_calls="$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)"
assert_eq "$n_calls" "1" "case1: ticket-run called exactly once"
args="$(cat "$TICKET_RUN_ARGS_FILE")"
# Branch form per the contract: feat/auto-<last-8-of-id-lowercased> (hyphen, lowercase).
id_b8="$(printf '%s' "$ID_B" | tr 'A-Z' 'a-z' | tail -c 8)"
assert_contains "$args" "--fleet-task $ID_B" "case1: --fleet-task is the picked id"
assert_contains "$args" "--branch feat/auto-$id_b8" "case1: branch is feat/auto-<last8 lower>"
assert_contains "$args" "--out $AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.json" "case1: --out under the runs dir"
# The brief file carried the header line and the title/body from task show. Read the child's
# snapshot: the parent's cleanup trap deletes the real brief when the child exits.
settle '[ -s "$TICKET_RUN_BRIEF_SNAPSHOT" ]' || true
assert_eq "$(head -n 1 "$TICKET_RUN_BRIEF_SNAPSHOT" 2>/dev/null)" "Fleet-Task: $ID_B" "case1: brief header is the Fleet-Task trailer"
# The source ticket got one comment.
settle 'grep -q "task comment $ID_B" "$FLEET_ARGS_FILE"' || true
assert_contains "$(cat "$FLEET_ARGS_FILE")" "task comment $ID_B" "case1: commented on the source ticket"
# Both holds were taken.
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest-slot:1 --ttl 6000" "case1: took slot 1 with a ttl"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest:$ID_B --ttl 6000" "case1: claimed the ticket"
# Task (1): task_accepted (ID_F) and result_reported (ID_G) are both P0 and OLDEST — only `open`
# is pickable, so they must never be claimed.
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "digest:$ID_F" "case1: a task_accepted ticket is never claimed"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "digest:$ID_G" "case1: a result_reported ticket is never claimed"

# RED: a mutant that re-admits task_accepted/result_reported picks ID_F (P0 oldest) instead.
MUTANT_ST_DIR="$TEST_TMP/mutant-state-scripts"; mkdir -p "$MUTANT_ST_DIR"
sed 's|if (state !== "open") continue;|if (state !== "open" \&\& state !== "task_accepted" \&\& state !== "accepted" \&\& state !== "result_reported") continue;|' "$SCRIPT" > "$MUTANT_ST_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT_ST_DIR/dispatch-refill.sh"; then
  fail "case1m: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT_ST_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_ST_DIR/lib"
  setup_fleet
  out_stm="$(bash "$MUTANT_ST_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out_stm" "refill: dispatched" "case1m: mutant dispatched (proof the state filter decides the pick)"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  assert_contains "$(cat "$TICKET_RUN_ARGS_FILE")" "--fleet-task $ID_F" "case1m: RED — the mutant picked the task_accepted ticket (filter is load-bearing)"
  # GREEN again: the real script, same queue, never picks it.
  setup_fleet
  out_stg="$(run_refill)"; assert_eq "$?" "0" "case1m: real script exit 0"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  assert_contains "$(cat "$TICKET_RUN_ARGS_FILE")" "--fleet-task $ID_B" "case1m: GREEN — the real script picked ID_B, not the accepted ticket"
fi

# ---- case 1b: a re-dispatch whose feat/auto-<id8> branch already exists rotates the branch -------
# The rail refuses a pre-created branch (already-exists precondition, rc 3). A re-dispatch of the
# same ticket must therefore pick a FREE branch name instead of tripping the precondition.
setup_fleet
git -C "$WORK" branch "feat/auto-$id_b8" >/dev/null 2>&1 || true
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case1b: exit 0"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
args="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args" "--fleet-task $ID_B" "case1b: the same ticket is still picked"
assert_not_contains "$args" "--branch feat/auto-$id_b8 " "case1b: the existing branch name is NOT reused"
case "$args" in
  *"--branch feat/auto-$id_b8-r"*) : ;;
  *) fail "case1b: branch is not a rotated feat/auto-$id_b8-r… name: $args" ;;
esac
git -C "$WORK" branch "feat/auto-$id_b8-r1/topic" || fail "create descendant"
out="$(run_refill --dry-run)"
assert_contains "$out" "branch=feat/auto-$id_b8-r2 " "case1b: descendant blocks r1"
git -C "$WORK" branch -D "feat/auto-$id_b8-r1/topic" >/dev/null
git -C "$WORK" branch -D "feat/auto-$id_b8" >/dev/null 2>&1 || true
# Both probes must be bounded. Neither a timeout nor a Git error proves absence.
setup_fleet
mkdir -p "$TEST_TMP/probe"
export REAL_TIMEOUT="$(command -v timeout)"
cat > "$TEST_TMP/probe/timeout" <<'EOF'
#!/usr/bin/env bash
case "$1 $2 ${!#}" in
  "10 git refs/heads/feat/auto-"*-r1) exit 128 ;;
  "10 git refs/heads/feat/auto-"*-r*) exit 0 ;;
  "10 git refs/heads/feat/auto-"*) exit 124 ;;
esac
exec "$REAL_TIMEOUT" "$@"
EOF
chmod +x "$TEST_TMP/probe/timeout"
out="$(PATH="$TEST_TMP/probe:$PATH" run_refill --dry-run)"
assert_contains "$out" "branch=feat/auto-$id_b8-r2 " "case1c: skip timed-out and failed probes"


# ---- case 2: waiting_on ticket is not picked -----------------------------------------------------------
# (Same queue as case 1: ID_C is P0 and oldest, but waiting_on must exclude it; the pick is ID_B.)
setup_fleet
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case2: exit 0"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
args="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args" "--fleet-task $ID_B" "case2: waiting_on P0 ticket skipped, ID_B picked"
assert_not_contains "$args" "$ID_C" "case2: the waiting_on ticket never appears"

# ---- case 2b: an umbrella ticket (a child row names it as parent) is never picked -------------------------
# ID_D is P0 and OLDEST — without the umbrella filter it would sort first and be picked. The queue
# also carries ID_E, whose parent_task_id is ID_D, so ID_D is an umbrella: dispatch-hetero's
# pre-flight would refuse it (reason umbrella_task, rc 3) and the pick must skip it instead.
# The pick falls to ID_B (the next startable). Shown RED before GREEN with the mutant below.
setup_fleet
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case2b: exit 0"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
args="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args" "--fleet-task $ID_B" "case2b: the umbrella ID_D skipped, ID_B picked"
assert_not_contains "$args" "$ID_D" "case2b: the umbrella ticket never appears in the dispatch"
assert_not_contains "$args" "$ID_E" "case2b: the umbrella's child is not claimed as the parent"

# RED: a mutant with the umbrella exclusion removed picks ID_D (P0 oldest) — proof the filter is
# load-bearing. The mutant lives beside the checker it resolves, same as case 5.
MUTANT_UMB_DIR="$TEST_TMP/mutant-umb-scripts"; mkdir -p "$MUTANT_UMB_DIR"
sed 's|if (rows.some(c => c && typeof c === "object" && c !== r && String(c.parent_task_id ?? "") === id)) {|if (false) {|' "$SCRIPT" > "$MUTANT_UMB_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT_UMB_DIR/dispatch-refill.sh"; then
  fail "case2b: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT_UMB_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_UMB_DIR/lib"
  setup_fleet
  out_m="$(bash "$MUTANT_UMB_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out_m" "refill: dispatched" "case2b: mutant dispatched (proof the filter decides the pick)"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_m="$(cat "$TICKET_RUN_ARGS_FILE")"
  # RED: under the mutant the umbrella ID_D is picked — proof the filter decides the pick.
  assert_contains "$args_m" "--fleet-task $ID_D" "case2b: RED — the mutant picked the umbrella ticket (filter is load-bearing)"
  # GREEN again: the real script, same queue, never picks it.
  setup_fleet
  out_g="$(run_refill)"; assert_eq "$?" "0" "case2b: real script exit 0"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_g="$(cat "$TICKET_RUN_ARGS_FILE")"
  assert_contains "$args_g" "--fleet-task $ID_B" "case2b: GREEN — the real script picked ID_B"
  assert_not_contains "$args_g" "$ID_D" "case2b: GREEN — the real script never picks the umbrella ticket"
fi

# ---- case 5 (negative control): the waiting_on filter is load-bearing ------------------------------------
# Mutant: replace the waiting_on exclusion's test with `false` (sed on a copy). With the mutant, the
# P0 waiting_on ticket ID_C sorts first and gets picked — the pick must change. Shown RED before GREEN.
# The mutant must live beside the checker it resolves ($SELF_DIR/check-fleet-task-merged.js), so the
# copy goes in a directory whose symlinks point back at the real scripts tree.
MUTANT_DIR="$TEST_TMP/mutant-scripts"; mkdir -p "$MUTANT_DIR"
sed 's/String(waiting).trim() !== ""/false/' "$SCRIPT" > "$MUTANT_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT_DIR/dispatch-refill.sh"; then
  fail "case5: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_DIR/lib"
  setup_fleet
  out_m="$(bash "$MUTANT_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out_m" "refill: dispatched" "case5: mutant dispatched"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_m="$(cat "$TICKET_RUN_ARGS_FILE")"
  # RED: under the mutant the waiting_on ticket (ID_C) is picked — proof the filter decides the pick.
  assert_contains "$args_m" "--fleet-task $ID_C" "case5: mutant picked the waiting_on ticket (filter is load-bearing)"
  # GREEN: the real script (same queue) picks ID_B, never ID_C.
  setup_fleet
  out_g="$(run_refill)"; assert_eq "$?" "0" "case5: real script exit 0"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_g="$(cat "$TICKET_RUN_ARGS_FILE")"
  assert_contains "$args_g" "--fleet-task $ID_B" "case5: real script picked ID_B"
  assert_not_contains "$args_g" "$ID_C" "case5: real script never picks the waiting_on ticket"
fi

# ---- case 6 (negative control): the claim walk re-runs the merged check -------------------------------
# The pick (ID_B) is unavailable, so the walk considers the other candidates. ID_A is already
# merged on origin/develop and ID_C is P0-but-waiting. The walk must NOT claim ID_A: a mutant
# that drops the merged-check from the walk re-dispatches merged work. Shown RED before GREEN.
setup_fleet
printf '01P9YAFG76789ABCDEFGHJKMNP\n' > "$FLEET_MODE_DIR/claim_fail"   # the pick's hold is taken
out="$(run_refill_stdout)"; rc=$?
assert_eq "$rc" "0" "case6: exit 0"
# ID_C is excluded by waiting_on at the CANDIDATE stage, so nothing is startable but ID_B, whose
# hold failed → refill: none. The merged ID_A is never claimed.
assert_eq "$out" "refill: none" "case6: no other startable candidate, so none (the merged one is not claimed)"
args6="$(cat "$FLEET_ARGS_FILE")"
assert_not_contains "$args6" "lock acquire digest:$ID_A" "case6: the merged ticket is never claimed"

# RED: a mutant whose claim walk skips the merged-check claims the merged ID_A and dispatches it.
MUTANT6_DIR="$TEST_TMP/mutant6-scripts"; mkdir -p "$MUTANT6_DIR"
sed 's/^    candidate_is_startable "\$cid" || continue.*$/    :/' "$SCRIPT" > "$MUTANT6_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT6_DIR/dispatch-refill.sh"; then
  fail "case6: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT6_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT6_DIR/lib"
  setup_fleet
  printf '01P9YAFG76789ABCDEFGHJKMNP\n' > "$FLEET_MODE_DIR/claim_fail"
  out6m="$(bash "$MUTANT6_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out6m" "refill: dispatched" "case6: mutant dispatches (proof the check is load-bearing)"
  assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest:$ID_A" "case6: RED — the mutant claimed the MERGED ticket"
  # GREEN again: the real script, same fleet state, never claims it.
  setup_fleet
  printf '01P9YAFG76789ABCDEFGHJKMNP\n' > "$FLEET_MODE_DIR/claim_fail"
  out6g="$(run_refill)"; assert_eq "$?" "0" "case6: real script exit 0"
  assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest:$ID_A" "case6: GREEN — the real script never claims the merged ticket"
fi

# ---- case 13: --slots widens the cap, so a 3rd digest-slot can be taken ------------------------------------
# The cap used to be hard-coded at 2 (`digest-slot:1..2`), which is why a sweep filling every seat
# of a courier every 3 min kept hearing `slots full` while the seat's own queue still had work.
# With --slots 4 the walk reaches digest-slot:3; with the default 2 it does not. Both halves are
# asserted: the wider cap takes slot 3, the narrower one never even asks for it.
setup_fleet
out13="$(run_refill --slots 4)"; rc13=$?
assert_eq "$rc13" "0" "case13: --slots 4 exits 0"
assert_contains "$out13" "refill: dispatched" "case13: dispatched under the wider cap"
args13="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args13" "lock acquire digest-slot:1" "case13: slot 1 tried first"
assert_contains "$args13" "lock release digest-slot:1" "case13: the taken slot is released, not leaked"
# The walk stops at the first free slot, so slot 2 is NOT asked when slot 1 answers: that is the
# cap being a cap, not a bug. What --slots changes is how far the walk is ALLOWED to go.
assert_not_contains "$args13" "lock acquire digest-slot:2" "case13: the walk stops at the first free slot"

# Negative control: replace both slot-name lists below with '2'; these assertions must fail.
# So the 3rd slot is shown reachable by making the first two busy, which only a cap of 3+ walks past.
setup_fleet
printf 'digest-slot:1 digest-slot:2\n' > "$FLEET_MODE_DIR/slots_busy"     # slots 1 and 2 held, slot 3 free
out13n="$(run_refill --slots 4)"; rc13n=$?
rm -f "$FLEET_MODE_DIR/slots_busy"
assert_eq "$rc13n" "0" "case13: with slots 1-2 busy, --slots 4 still exits 0"
assert_contains "$out13n" "refill: dispatched" "case13: ...and dispatches, from the 3rd slot"
args13n="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args13n" "lock acquire digest-slot:3" "case13: the 3rd slot was reached"

# The negative half: same two busy slots, but the cap is 2 — the walk ends at `slots full` and
# never asks for a slot the cap does not include.
setup_fleet
printf 'digest-slot:1 digest-slot:2\n' > "$FLEET_MODE_DIR/slots_busy"
out13b="$(run_refill_stdout --slots 2)"; rc13b=$?
rm -f "$FLEET_MODE_DIR/slots_busy"
assert_eq "$rc13b" "0" "case13: a cap of 2 with both slots busy exits 0"
assert_eq "$out13b" "refill: slots full" "case13: ...and says slots full"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest-slot:3" "case13: a cap of 2 never asks for slot 3"

# And the env form of the same cap, since the sweep passes it through that way.
setup_fleet
out13c="$(AUTOPILOT_REFILL_SLOTS=4 bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc13c=$?
assert_eq "$rc13c" "0" "case13: AUTOPILOT_REFILL_SLOTS exits 0"
assert_contains "$out13c" "refill: dispatched" "case13: ...and dispatches like --slots"

# A cap that is not a positive integer fails closed rather than dispatching on a broken comparison.
setup_fleet
out13d="$(run_refill --slots 0 2>&1)"; rc13d=$?
assert_eq "$rc13d" "2" "case13: --slots 0 is a usage error"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case13: nothing dispatched on a bad cap"
out13e="$(run_refill --slots abc 2>&1)"; rc13e=$?
assert_eq "$rc13e" "2" "case13: --slots abc is a usage error"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case13: ...and dispatches nothing"

finalize_test
