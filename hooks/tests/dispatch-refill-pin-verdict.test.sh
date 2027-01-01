#!/usr/bin/env bash
# dispatch-refill-pin-verdict.test.sh — a pinned --task is judged by the SAME eligibility
# verdict as the queue pick (Fleet-Task 01MB4S1SCQBH3ESQ6JVSNDS98N, part A). All fixtures
# are fake; no real fleet.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"

export AUTOPILOT_REFILL_OK_FILE="$TEST_TMP/refill-ok.tsv"
rm -f "$AUTOPILOT_REFILL_OK_FILE"

pin_case() { # <title> <state> [queue-state]
  setup_fleet
  printf '[\n{"task_id":"%s","state":"%s","size":"S","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z","title":"%s"}\n]\n' "$ID_B" "${3:-$2}" "$1" > "$FLEET_MODE_DIR/queue"
  printf '{"title":"%s","body":"do the thing","state":"%s","waiting_on":null}\n' "$1" "$2" > "$FLEET_MODE_DIR/show_body"
  out="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc=$?
}
ran() { grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true; }

pin_case "刪分支 feat/x" open
assert_contains "$out" "human_only" "P1: a human-only ticket is refused on a pin"
assert_eq "$(ran)" "0" "P1: ticket-run not called"

pin_case "長期收件 不可派" open
assert_contains "$out" "not_dispatchable" "P2: the 不可派 marker refuses a pin"
assert_eq "$(ran)" "0" "P2: ticket-run not called"

pin_case "plain ticket" open
assert_eq "$rc" "0" "P3: an unmarked ticket without cmd done_when dispatches on a pin (default-on, same as scan)"
assert_contains "$out" "refill: foreground task=$ID_B" "P3: dispatched"

pin_case "own running ticket" running
assert_eq "$rc" "0" "P4: the seat's own running ticket can be pinned"
assert_contains "$out" "refill: foreground task=$ID_B" "P4: dispatched"

pin_case "Escalation: template" open
assert_contains "$out" "escalation_template" "P5: title classes apply to a pin"
assert_eq "$(ran)" "0" "P5: ticket-run not called"

# P6: dispatch-refill.sh judges nothing with refill-optin.js itself.
assert_eq "$(grep -cE 'isLiveService|defaultRefillEligible|isAutoOpenDenied|shownRefillOkDenied|refillMark|isRefillOptedIn|pinnedToOtherSeat|refillPickSkip' "$REPO_ROOT/scripts/dispatch-refill.sh" || true)" "0" "P6: no second judgment in dispatch-refill.sh"

finalize_test
