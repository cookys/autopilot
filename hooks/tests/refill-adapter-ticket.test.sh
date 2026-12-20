# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# refill-adapter-ticket.test.sh — the adapter's per-ticket repo resolution and its error/補位
# reporting (Fleet-Task 01MA0FT00ECE8GA9NH296BQEPT; plan v6 機制 5, v3 修訂 4/5, v4, v5).
# Two of the four criteria land here; the sweep-side pair (only-open + typed-wait exclusion, and
# one waiting ticket never idling the seat) is refill-sweep-start.test.sh round 4, and the
# dispatch-side pinned eligibility is dispatch-refill.test.sh case 13.
#   case 1 (criterion 1, the ticket's repo): the ticket's show row carries repo_root → the dispatch
#            receives THAT repo, never the adapter script's own checkout.
#     RED: a mutant that drops the task-show resolution (the pre-修訂-5 shape: the script's own
#          checkout last-resort wins) dispatches with the SCRIPT's repo — wrong-repo dispatch.
#   case 1b (criterion 1, refusal): no candidate verifies (the show repo is not a git checkout, no
#            seat map, no peers cwd, and the script's own dir is NOT a git checkout) → exit 6, one
#            jsonl repo_unresolved row, no child start, no child end, no dispatch — the refusal
#            happens BEFORE registration, so a re-send retries cleanly (補位).
#     RED: a mutant that drops the own-repo VERIFICATION guesses the script's dir anyway and
#          dispatches a non-repo.
#   case 2 (criterion 3, slots-full → error + release + 補位): the pinned dispatch refuses (rc 1,
#            "slots full") → child end --status error with a VERIFIED receipt (the fake fleet
#            answers 0, exactly one end call), .started is cleared (租約釋放) and a re-send of
#            the same lease dispatches again (補位 — never already_started for a run that never
#            completed).
#     RED: the old `*) end_status=failed` arm — `failed` is not even in the fleet enum
#          (ok|error|killed|timeout) — reports failed; keeping .started would swallow the re-send.
#   case 2b (criterion 3, 核對回執): a REFUSED child end (fleet rc 1) is RETRIED (two attempts) and
#            reported on stderr — the adapter never claims a release it did not verify, and still
#            frees the lease slot for 補位.
# 流水線執行負對照。
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/refill-adapter.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/refill-adapter.sh does not exist" >&2
  exit 1
fi

# ---- isolation: sandboxed HOME/state/TMPDIR, fake fleet, fake dispatch-refill --------------------------------
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR"
assert_eq "${AUTOPILOT_STATE_DIR:-$AUTOPILOT_HOME/state}" "$TEST_TMP/home/state" 'state directory is isolated from the caller'
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/fleet-calls" DISPATCH_CALLS="$TEST_TMP/dispatch-calls"
mkdir -p "$FAKE_DIR"
: > "$FAKE_CALLS" ; : > "$DISPATCH_CALLS"

# Fake fleet: records every call; `task show` prints $FAKE_DIR/show.json (each case writes the row
# its ticket carries); child start/end answer $FAKE_START_RC / $FAKE_END_RC so a case can inject a
# start failure or a REFUSED end. Placed through the documented seam only — no real courier.
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CALLS"
case "$1 $2" in
  'child start') exit "${FAKE_START_RC:-0}" ;;
  'child end')   exit "${FAKE_END_RC:-0}" ;;
  'task show')   cat "$FAKE_DIR/show.json" 2>/dev/null || printf '{"state":"open","revision":"rev-ticket1"}\n' ;;
  'peers --json') printf '[]\n' ;;
  *) exit 0 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"

# Fake engine resolver + dispatch stub: records argv, exits $FAKE_DISPATCH_RC (default 0).
cat > "$TEST_TMP/resolve" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"agy","model":"agy-1"}'
RESOLVE
chmod +x "$TEST_TMP/resolve"
export REFILL_ADAPTER_RESOLVE_DISPATCH="$TEST_TMP/resolve"
cat > "$TEST_TMP/dispatch" <<DISPATCH
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$DISPATCH_CALLS"
exit "\${FAKE_DISPATCH_RC:-0}"
DISPATCH
chmod +x "$TEST_TMP/dispatch"
export REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch"

# The slots-full refusal the real dispatch-refill prints in pinned mode when every digest-slot is
# held (rc 1, "slots full" on stderr) — the ticket was NEVER dispatched.
cat > "$TEST_TMP/dispatch-slots-full" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$DISPATCH_CALLS"
echo "dispatch-refill: slots full; cannot dispatch pinned task" >&2
exit 1
STUB
chmod +x "$TEST_TMP/dispatch-slots-full"

count_lines() { local n; n="$(grep -c . "$1" 2>/dev/null)"; printf '%s' "${n:-0}"; }
reset_case() { # fresh state for one case: calls, jsonl, lease locks
  : > "$FAKE_CALLS" ; : > "$DISPATCH_CALLS"
  rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
}

TASK="01MA0FT00ECE8GA9NH296BQEPT"
LEASE="lease-ticket1"
FUTURE=$(( $(date +%s%3N) + 3600000 ))

# ---- case 1 (criterion 1): the dispatch receives the TICKET's repo, not the script's own --------------
# The ticket's show row carries repo_root → a throwaway git checkout. The adapter script lives in
# $REPO_ROOT (also a git checkout); the recorded argv must carry the TICKET's repo and NOT the
# script's own — 修訂 5: the repo is verified per ticket, never assumed to be the script's.
TICKET_REPO="$TEST_TMP/ticket-repo"; mkdir -p "$TICKET_REPO"
git -C "$TICKET_REPO" init -q
printf '{"state":"open","repo_root":"%s","title":"the ticket","revision":"rev-ticket1"}\n' "$TICKET_REPO" > "$FAKE_DIR/show.json"
reset_case
out="$(bash "$SCRIPT" --task "$TASK" --lease "$LEASE" --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'case1: the ticket dispatches'
assert_contains "$(cat "$DISPATCH_CALLS")" "--repo-root $TICKET_REPO" 'case1: the dispatch carries the TICKET repo'
assert_not_contains "$(cat "$DISPATCH_CALLS")" "$REPO_ROOT" 'case1: the script own repo is never passed'
assert_contains "$(cat "$FAKE_CALLS")" "task show $TASK" 'case1: the ticket show was consulted per ticket'

# RED: the mutant drops the task-show resolution (empty key list) — the chain then ends at the
# script's OWN checkout. The mutant copy lives in its own git-initialized dir so that last resort
# succeeds with the WRONG repo (exactly the pre-修訂-5 behavior: always the script's own repo).
MUT1_HOME="$TEST_TMP/mutant1-home"; mkdir -p "$MUT1_HOME/scripts"
git -C "$MUT1_HOME" init -q
# The mutant copy resolves its claim helper relative to its own location; point it at the real one.
export REFILL_ADAPTER_CLAIM_SH="$REPO_ROOT/scripts/refill-claim.sh"
sed_mutant "$SCRIPT" "$MUT1_HOME/scripts/refill-adapter.sh" 's|for (const key of \["repo_root", "repo", "repo_path", "cwd"\]) {|for (const key of []) {|' \
  || fail 'case1: negative control: mutation anchor missed'
reset_case
out1m="$(bash "$MUT1_HOME/scripts/refill-adapter.sh" --task "$TASK" --lease lease-mut1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc1m=$?
assert_eq "$rc1m" '0' 'case1: RED — the mutant still dispatches'
assert_contains "$(cat "$DISPATCH_CALLS")" "--repo-root $MUT1_HOME" 'case1: RED — the mutant passes the SCRIPT own repo (a wrong-repo dispatch)'
assert_not_contains "$(cat "$DISPATCH_CALLS")" "--repo-root $TICKET_REPO" 'case1: RED — the ticket repo is gone'
# GREEN: the real script, same show row, carries the ticket repo.
reset_case
bash "$SCRIPT" --task "$TASK" --lease lease-green1 --expires-at "$FUTURE" --seat alpha >/dev/null 2>&1
assert_contains "$(cat "$DISPATCH_CALLS")" "--repo-root $TICKET_REPO" 'case1: GREEN — the real script carries the ticket repo'

# ---- case 1b (criterion 1, refusal): no candidate verifies → exit 6, nothing registered, 補位 free -------
# The adapter copy runs from a NON-git directory (its own last resort is not a checkout), the show
# row's repo_root is not a git checkout, there is no seat map and no peers cwd: every candidate
# fails verification → the lease is refused BEFORE any child is registered or marker written.
NONREPO="$TEST_TMP/nonrepo"; mkdir -p "$NONREPO/scripts"
cp "$SCRIPT" "$NONREPO/scripts/refill-adapter.sh"
printf '{"state":"open","repo_root":"/nonexistent-ticket-repo-xyz","title":"the ticket","revision":"rev-ticket1"}\n' > "$FAKE_DIR/show.json"
reset_case
out="$(bash "$NONREPO/scripts/refill-adapter.sh" --task "$TASK" --lease lease-refuse1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '6' 'case1b: an unresolvable repo refuses with exit 6'
assert_contains "$out" 'could not be resolved or verified' 'case1b: the refusal says why'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"repo_unresolved","rc":6' 'case1b: one jsonl repo_unresolved row'
assert_eq "$(grep -c 'child start' "$FAKE_CALLS" 2>/dev/null || true)" '0' 'case1b: no child is registered for a refused lease'
assert_eq "$(grep -c 'child end' "$FAKE_CALLS" 2>/dev/null || true)" '0' 'case1b: no child end either — nothing started, nothing to end'
assert_eq "$(count_lines "$DISPATCH_CALLS")" '0' 'case1b: nothing is dispatched'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-adapter/lease-refuse1.started" 'case1b: no .started marker exists for a refused lease'
# The re-send of the same refused lease retries (補位): it is refused again the same way, never
# swallowed by already_started.
out="$(bash "$NONREPO/scripts/refill-adapter.sh" --task "$TASK" --lease lease-refuse1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '6' 'case1b: the re-send of a refused lease is refused again (補位 stays free)'
assert_not_contains "$out" 'already_started' 'case1b: the re-send is never already_started'

# RED: the mutant drops the own-repo VERIFICATION — the guess (a non-repo) is dispatched instead of
# refused. Same non-git location, same unresolvable show row.
MUT1B_HOME="$TEST_TMP/nonrepo-mut"; mkdir -p "$MUT1B_HOME/scripts"
sed_mutant "$SCRIPT" "$MUT1B_HOME/scripts/refill-adapter.sh" 's|repo_is_git "$OWN_REPO" && ||' \
  || fail 'case1b: negative control: mutation anchor missed'
reset_case
out1bm="$(bash "$MUT1B_HOME/scripts/refill-adapter.sh" --task "$TASK" --lease lease-mut1b --expires-at "$FUTURE" --seat alpha 2>&1)"; rc1bm=$?
assert_eq "$rc1bm" '0' 'case1b: RED — the unverified mutant dispatches the guessed non-repo'
assert_contains "$(cat "$DISPATCH_CALLS")" "--repo-root $MUT1B_HOME" 'case1b: RED — the mutant passed the unverified guess'
# GREEN: the real script refuses the same inputs.
reset_case
bash "$NONREPO/scripts/refill-adapter.sh" --task "$TASK" --lease lease-green1b --expires-at "$FUTURE" --seat alpha >/dev/null 2>&1
rc_green1b=$?
assert_eq "$rc_green1b" '6' 'case1b: GREEN — the real script refuses (exit 6) on the same inputs'
assert_eq "$(count_lines "$DISPATCH_CALLS")" '0' 'case1b: GREEN — the real script dispatched nothing'

# ---- case 2 (criterion 3): slots-full → child end error (receipt verified) + 租約釋放 + 補位 ----------------
# The pinned dispatch refuses with the real script's slots-full shape (rc 1, stderr reason): the
# ticket was NEVER dispatched, so the end must report `error` (the fleet enum is ok|error|
# killed|timeout — never `failed`), the receipt must be verified (the fake fleet answers 0: exactly
# one end call), .started must be cleared (the lease slot is released) and a re-send of the SAME
# lease must dispatch again (補位) instead of reporting already_started.
printf '{"state":"open","revision":"rev-ticket1"}\n' > "$FAKE_DIR/show.json"
reset_case
out="$(REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch-slots-full" bash "$SCRIPT" --task "$TASK" --lease lease-slots1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '1' 'case2: the adapter exits with the slots-full refusal rc'
assert_contains "$out" 'slots full' 'case2: the dispatch refusal reason survives to the seat log'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" '--status error' 'case2: a slots-full refusal reports status error'
assert_eq "$(grep -c 'child end' "$FAKE_CALLS")" '1' 'case2: the receipt was verified on the first call (no retry when the fleet answers 0)'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-adapter/lease-slots1.started" 'case2: 租約釋放 — the .started marker is cleared for a dispatch that never completed'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"lease":"lease-slots1","step":"end","rc":1' 'case2: the end row carries the refusal rc'
# 補位: a re-send of the SAME lease retries (the marker is gone), it is not swallowed.
out="$(REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch-slots-full" bash "$SCRIPT" --task "$TASK" --lease lease-slots1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '1' 'case2: the re-send exits with the refusal rc again'
assert_not_contains "$out" 'already_started' 'case2: 補位 — the re-send is never already_started for a lease that never dispatched'
assert_eq "$(count_lines "$DISPATCH_CALLS")" '2' 'case2: 補位 — the re-send dispatches again (the lease slot was released)'
assert_eq "$(grep -c 'child start' "$FAKE_CALLS")" '2' 'case2: the re-send registers its child again'
assert_eq "$(grep -c -- '--status error' "$FAKE_CALLS")" '2' 'case2: both runs reported error'

# RED: the old `*) end_status=failed` arm — `failed` is outside the fleet enum, so the courier
# could not even record the end. The mutant runs with the explicit --repo-root override (its own
# location is not a git checkout, so the resolution fallback would refuse before the dispatch).
MUT2_HOME="$TEST_TMP/mutant2-scripts"; mkdir -p "$MUT2_HOME"
sed_mutant "$SCRIPT" "$MUT2_HOME/refill-adapter.sh" 's|end_status=error ;;|end_status=failed ;;|' \
  || fail 'case2: negative control: mutation anchor missed'
reset_case
out2m="$(REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch-slots-full" bash "$MUT2_HOME/refill-adapter.sh" --task "$TASK" --lease lease-mut2 --expires-at "$FUTURE" --seat alpha --repo-root "$TICKET_REPO" 2>&1)"; rc2m=$?
assert_eq "$rc2m" '1' 'case2: RED — the mutant also exits with the refusal rc'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" '--status failed' 'case2: RED — the mutant reports the illegal status failed'
assert_not_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" '--status error' 'case2: RED — the mutant never reports error'
# GREEN: the real script, same refusal and same override, reports error.
reset_case
out2g="$(REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch-slots-full" bash "$SCRIPT" --task "$TASK" --lease lease-green2 --expires-at "$FUTURE" --seat alpha --repo-root "$TICKET_REPO" 2>&1)"; rc2g=$?
assert_eq "$rc2g" '1' 'case2: GREEN — the real script exits with the refusal rc'
assert_contains "$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)" '--status error' 'case2: GREEN — the real script reports status error'

# ---- case 2b (criterion 3, 核對回執): a REFUSED child end is retried and reported, never fabricated -------
# The courier answers the end with rc 1: the adapter retries (CHILD_END_ATTEMPTS=2), says on stderr
# that the receipt was NOT verified (the courier kept the lease; its TTL reclaims it), still frees
# the .started slot for 補位, and still exits with the dispatch's own rc — a dead courier must not
# lose the run's result.
reset_case
out="$(FAKE_END_RC=1 REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch-slots-full" bash "$SCRIPT" --task "$TASK" --lease lease-receipt1 --expires-at "$FUTURE" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '1' 'case2b: the adapter exits with the dispatch rc even when the end receipt is refused'
assert_eq "$(grep -c 'child end' "$FAKE_CALLS")" '2' 'case2b: the refused end is RETRIED (CHILD_END_ATTEMPTS=2)'
assert_contains "$out" 'receipt not verified' 'case2b: the unverified receipt is reported on stderr — never fabricated as released'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-adapter/lease-receipt1.started" 'case2b: the lease slot is still freed for 補位'

finalize_test