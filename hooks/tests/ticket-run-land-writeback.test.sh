#!/usr/bin/env bash
# Land-writeback for the direct merge path: ticket-run.sh's `git merge --no-ff`
# + push path must write exactly one [land] comment and one local record
# through scripts/lib/land-writeback.js, after a successful push. A mutant
# that drops the call must go RED on the same assertions.
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# Fake fleet answering `task show` with a done_when git readback, logging
# every call. run_ticket's default fake answers show without done_when_items,
# so the [land] kind would be ask; this case pins the readback shape end to
# end. The show answer is a `cmd git log -1 =~ feature` done_when.
LAND_FLEET="$TEST_TMP/land-fleet.sh"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'printf '"'"'%s\n'"'"' "$*" >> "$FAKE_FLEET_LOG"' \
  'if [ "$1 $2" = "task show" ]; then printf '"'"'%s\n'"'"' '"'"'{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-ticketrun","comments":[],"done_when_items":[{"text":"cmd git log -1 --format=%s =~ feature"}]}'"'"'; exit 0; fi' \
  'exit 0' > "$LAND_FLEET"
chmod +x "$LAND_FLEET"
export FAKE_FLEET_LOG="$TEST_TMP/fleet.log"

run_land_ticket() { # <repo> <out> [extra args...]
  local repo="$1" out="$2"; shift 2
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  : > "$TEST_TMP/resolve-calls.log"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log" "$TEST_TMP/resolve-review-count"
  (
    cd "${TICKET_RUN_CALLER_DIR:-$repo}" || exit 99
    FLEET_BIN="$LAND_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$repo" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$out" \
    AUTOPILOT_STATE_DIR="$TEST_TMP/land-state" \
    bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$repo" --out "$out" "$@"
  ) >"$TEST_TMP/ticket-run-land.out" 2>"$TEST_TMP/ticket-run-land.err"
  TICKET_RC=$?
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run-land.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run-land.err")"
  return "$TICKET_RC"
}

# ---- 26. direct merge + push writes exactly one [land] comment and one record ----
make_repo land_direct
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-land-direct.json"
run_land_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "land_direct: the run exits 0 after a pushed direct merge"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "land_direct: terminal merged"
MERGE_SHA_LAND="$(jfield "$TICKET_OUT" merge_sha)"
assert_neq "" "$MERGE_SHA_LAND" "land_direct: the run recorded a merge sha"
LAND_COUNT="$(grep -c 'task comment '"$FLEET_ID"' \[land\]' "$FAKE_FLEET_LOG" || true)"
assert_eq "1" "$LAND_COUNT" "land_direct: exactly one [land] comment on the task"
assert_contains "$(fleet_log)" "[land] merge=${MERGE_SHA_LAND:0:12} target=develop cleanup=ok train=none" "land_direct: the [land] line carries the pushed merge"
assert_contains "$(fleet_log)" "kind=readback next=git log -1 --format=%s => feature" "land_direct: the [land] line carries the done_when readback"
RECORD_COUNT="$(wc -l < "$TEST_TMP/land-state/land-records.jsonl" | tr -d ' ')"
assert_eq "1" "$RECORD_COUNT" "land_direct: exactly one local record"
assert_contains "$(cat "$TEST_TMP/land-state/land-records.jsonl")" "\"task\":\"$FLEET_ID\"" "land_direct: the record names the fleet task"
assert_contains "$(cat "$TEST_TMP/land-state/land-records.jsonl")" "\"kind\":\"readback\"" "land_direct: the record carries kind=readback"
assert_not_contains "$(fleet_log)" "task result" "land_direct: kind=readback never hands in"

# ---- 26b. negative control: dropping the writeback call goes RED ----
# Mutant: the push-success block no longer calls land-writeback. The merge
# still lands (exit 0, terminal merged), but the [land] comment and the
# record must both be absent — the same acceptance lines as case 26.
make_repo land_direct_mutant
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
MUT_L_DIR="$TEST_TMP/mutant-scripts-land"; mkdir -p "$MUT_L_DIR"
# Replace the writeback invocation line with a no-op. The anchor is the
# unique timeout line that calls the writeback script; the fallback echo
# stays, so the mutant proves the call itself is load-bearing.
sed 's|^      timeout "\$TIMEOUT_GIT" node "\$LAND_WRITEBACK_SCRIPT" .*|      : # MUTANT: land-writeback call removed|' "$SCRIPT" > "$MUT_L_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_L_DIR/ticket-run.sh"; then
  fail "land_direct-neg: mutant identical to the real script (writeback call anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_L_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_L_DIR/refill-claim.sh"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$LAND_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$TEST_TMP/state-land-mut.json" \
    AUTOPILOT_STATE_DIR="$TEST_TMP/land-state-mut" \
    bash "$MUT_L_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-land-mut.json"
  ) >"$TEST_TMP/ticket-run-land-mut.out" 2>"$TEST_TMP/ticket-run-land-mut.err"
  MUT_L_RC=$?
  MUT_L_OUT="$(cat "$TEST_TMP/ticket-run-land-mut.out" 2>/dev/null)"
  assert_eq "0" "$MUT_L_RC" "land_direct-neg: the mutant still merges (exit 0)"
  assert_eq "merged" "$(jfield "$MUT_L_OUT" terminal)" "land_direct-neg: the mutant terminal stays merged"
  MUT_L_COUNT="$(grep -c 'task comment '"$FLEET_ID"' \[land\]' "$FAKE_FLEET_LOG" || true)"
  assert_eq "0" "$MUT_L_COUNT" "land_direct-neg: RED (intended) — without the call there is no [land] comment"
  assert_file_absent "$TEST_TMP/land-state-mut/land-records.jsonl" "land_direct-neg: RED (intended) — without the call there is no local record"
fi
# ---- 26c. NO_COMMENT still writes the local record and skips the [land] comment ----
make_repo land_nocomment
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
: > "$TEST_TMP/fake-args.txt"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$LAND_FLEET" \
  AUTOPILOT_FLEET_BIN="$LAND_FLEET" \
  AUTOPILOT_TICKET_RUN_NO_COMMENT=1 \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  TICKET_RUN_OUT="$TEST_TMP/state-land-nocomment.json" \
  AUTOPILOT_STATE_DIR="$TEST_TMP/land-state-nocomment" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-land-nocomment.json"
) >"$TEST_TMP/ticket-run-land-nocomment.out" 2>"$TEST_TMP/ticket-run-land-nocomment.err"
NOCOMMENT_RC=$?
NOCOMMENT_OUT="$(cat "$TEST_TMP/ticket-run-land-nocomment.out")"
assert_eq "0" "$NOCOMMENT_RC" "land_nocomment: the run exits 0"
assert_eq "merged" "$(jfield "$NOCOMMENT_OUT" terminal)" "land_nocomment: terminal merged"
NOCOMMENT_LAND="$(grep -c 'task comment '"$FLEET_ID"' \[land\]' "$FAKE_FLEET_LOG" || true)"
assert_eq "0" "$NOCOMMENT_LAND" "land_nocomment: NO_COMMENT sends no [land] fleet comment"
NOCOMMENT_RECORDS="$(wc -l < "$TEST_TMP/land-state-nocomment/land-records.jsonl" | tr -d ' ')"
assert_eq "1" "$NOCOMMENT_RECORDS" "land_nocomment: the local record is still written"

rm -f "$TEST_TMP/fake-args.txt"
finalize_test
