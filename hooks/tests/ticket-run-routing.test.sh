#!/usr/bin/env bash
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# ---- 23. Gap 3: --worktree-parent is passed through to dispatch-hetero only when given ----
make_repo wt_parent
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
WT_PARENT="$TEST_TMP/wt-parent-dir"
mkdir -p "$WT_PARENT"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-wt-parent.json" --worktree-parent "$WT_PARENT"
assert_eq "$TICKET_RC" "0" "gap3: --worktree-parent run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "gap3: --worktree-parent run merges"
assert_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--worktree-parent $WT_PARENT" \
  "gap3: the implementer dispatch carries --worktree-parent"
# negative control: WITHOUT the flag the launch args carry no --worktree-parent at all
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-wt-parent-neg.json"
assert_eq "$TICKET_RC" "0" "gap3 negative control: plain run exits 0"
assert_not_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--worktree-parent" \
  "gap3 negative control: no flag => no --worktree-parent in the dispatch args"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 24. Gap 4: round 2 reviews only the delta since round 1's reviewed head ----
make_repo delta_r2
# Round 2 must deliver a CHANGE: `committed` mode writes impl.txt with identical content in
# both rounds, so round 2's git commit finds nothing to commit and the round-2 delta is empty
# (the assertion below would then fail on a fixture artefact, not on the delta logic).
# `changing` mode appends in every round — the fake implementer genuinely changes content.
printf 'changing\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"          # round 1: FIX-THEN-SHIP with findings
printf 'ship\n' > "$MODE_DIR/review_r2"      # round 2: SHIP-AS-IS -> proceeds to merge
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
R2_DIFF_SNAP="$TEST_TMP/review-r2-diff.snap"
R2_PACK_SNAP="$TEST_TMP/review-r2-pack.snap"
rm -f "$R2_DIFF_SNAP" "$R2_PACK_SNAP"
export TICKET_RUN_R2_DIFF_SNAPSHOT="$R2_DIFF_SNAP" TICKET_RUN_R2_PACK_SNAPSHOT="$R2_PACK_SNAP"
(
  cd "$WORK" || exit 99
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-delta-r2.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
DELTA_RC=$?
unset TICKET_RUN_R2_DIFF_SNAPSHOT TICKET_RUN_R2_PACK_SNAPSHOT
DELTA_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$DELTA_RC" "0" "gap4: delta round-2 run exits 0 (ships after the ladder)"
assert_eq "merged" "$(jfield "$DELTA_OUT" terminal)" "gap4: delta round-2 run merges"
assert_file_exists "$R2_DIFF_SNAP" "gap4: round-2 review received a diff file"
# The fake implementer (committed mode) writes impl.txt in BOTH rounds; round 2's delta is
# only what changed since round 1's reviewed head. The whole-branch diff (base...tip) would
# also carry b.txt (the fixture's feature commit); the delta must NOT.
assert_contains "$(cat "$R2_DIFF_SNAP" 2>/dev/null)" "impl.txt" "gap4: round-2 delta covers the round-2 change"
assert_not_contains "$(cat "$R2_DIFF_SNAP" 2>/dev/null)" "b.txt" \
  "gap4: round-2 delta is NOT the whole base...tip (b.txt belongs to the pre-round-1 history)"
# The convention pack rides --pack-file: the cap and the delta-only scope.
assert_file_exists "$R2_PACK_SNAP" "gap4: round-2 review received a convention pack"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "Review-generation cap" "gap4: pack states the cap"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "ONLY the delta" "gap4: pack states the delta-only scope"
# The CAP 常規 (PM 12-14 08:57Z 常規 A, review_pack_cap_rules): at the cap a MUST-FIX needs a
# product defect with a nameable reachable failure; coverage/negative-control-strength/
# test-tool-timing items are FOLLOW-UP notes; a notes-only round ships instead of burning
# the last automatic round. RED pre-fix: the cap rules are not in the pack at all.
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "MUST-FIX" "gap4 cap rules: the pack defines the MUST-FIX bar"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "reachable failure" "gap4 cap rules: MUST-FIX needs a nameable reachable failure"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "FOLLOW-UP" "gap4 cap rules: non-reachable items are FOLLOW-UP notes"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "never MUST-FIX" "gap4 cap rules: FOLLOW-UP items are never MUST-FIX"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "SHIP-AS-IS" "gap4 cap rules: a notes-only round ships instead of spending the last round"
# negative control: round 1 (no pack) carries no --pack-file at all — the ladder case's
# args carry exactly ONE review call with a pack (round 2); a round-1 pack would mean two.
PACK_CALLS="$(grep -c -- '--pack-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${PACK_CALLS:-0}" "gap4 negative control: only the round-2 review carries a pack"
rm -f "$TEST_TMP/fake-args.txt" "$R2_DIFF_SNAP" "$R2_PACK_SNAP"

# ---- 25. b1319149b6: without --review-runner the review call carries the seat resolve-dispatch
# resolved. dispatch-ticket.sh never passes --review-runner, so the empty case IS the live case:
# the ladder resolves the reviewer seat (the same pattern as the round-2 implementer seat) and
# dispatch-review receives --runner/--model — no precondition_failed, no empty runner.
make_repo review_seat
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-review-seat.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "review-seat: run without --review-runner exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "review-seat: run merges"
REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE" "agy" "review-seat: review call carries the default agy runner"
assert_contains "$REVIEW_ARG_LINE" "gemini-4-neon-high" "review-seat: review call carries the default neon model"
# Negative control (red when the fix is reverted): mutate the script back to the pre-fix form —
# ONLY the seat-resolution block removed — and run the same no-flags case against the mutant.
# GNU sed cannot anchor a range to the FIRST match (0,/re/ is rejected as a range start), so
# the mutation is two single-command seds: the first marks the FIRST `if [ -z "$REVIEW_RUNNER"
# ]` occurrence (0,/re/s//MARKER/), the second deletes the marked block (/^MARKER$/,/^fi$/d —
# the range ends at the first column-0 `fi`, which only the outer block's close matches since
# the nested fi is indented). The seat guard further down (a second `if [ -z "$REVIEW_RUNNER"
# ]`) must SURVIVE the mutation — it is the block under test. With only the resolution
# removed REVIEW_RUNNER stays empty, the guard fires and the run stops terminal needs_fix
# BEFORE any review dispatch: rc 1, the --out state carries the guard's terminal reason, and
# the fake-args log carries no review call at all. If the mutation does not apply, this
# control proves nothing (cmp guard, same as cases 20/22).
make_repo review_seat_mut
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
MUT_SEAT_DIR="$TEST_TMP/mutant-scripts-seat"; mkdir -p "$MUT_SEAT_DIR"
sed '0,/^if \[ -z "\$REVIEW_RUNNER" \]; then$/s//MARKER/' \
  "$SCRIPT" > "$MUT_SEAT_DIR/ticket-run-marked.sh"
sed '/^MARKER$/,/^fi$/d' \
  "$MUT_SEAT_DIR/ticket-run-marked.sh" > "$MUT_SEAT_DIR/ticket-run.sh"
rm -f "$MUT_SEAT_DIR/ticket-run-marked.sh"
if cmp -s "$SCRIPT" "$MUT_SEAT_DIR/ticket-run.sh"; then
  fail "review-seat negative control: mutant identical to the real script (seat-resolution anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_SEAT_DIR/lib"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393) and the mutant's
  # SELF_DIR is this dir: without the copy the mutant dies exit 4 before any dispatch.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_SEAT_DIR/refill-claim.sh"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT_SEAT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-review-seat-mut.json" --no-push
  ) >"$TEST_TMP/ticket-run-seatmut.out" 2>/dev/null
  MUT_SEAT_RC=$?
  assert_eq "$MUT_SEAT_RC" "1" \
    "review-seat negative control: without the resolution the run stops at the seat guard (rc 1), never reaching review"
  assert_eq "needs_fix" "$(jfield "$(cat "$TEST_TMP/state-review-seat-mut.json" 2>/dev/null)" terminal)" \
    "review-seat negative control: the mutant run ends terminal needs_fix at the guard"
  assert_eq "review seat unresolved: resolve-dispatch gave no reviewer runner/model" \
    "$(detail_field "$(cat "$TEST_TMP/state-review-seat-mut.json" 2>/dev/null)" reason)" \
    "review-seat negative control: the guard's terminal reason is the seat-unresolved reason"
  assert_not_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--runner" \
    "review-seat negative control: RED (intended) — the mutant never reaches review, so no --runner is ever sent"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 26. seat-model-overwrite: --review-model without --review-runner keeps the explicit model ----
# The seat resolution fills the MISSING runner from the table, but an explicit --review-model
# is the caller's request: the table's model must never overwrite it. Before the fix the
# resolution's `read -r ... REVIEW_MODEL ...` replaced the explicit model with the table's,
# so the review call carried the table model instead of the one asked for. The fix reads the
# seat into temp vars and only falls back to the table model when none was given.
make_repo review_model_keep
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-review-model-keep.json"
run_ticket "$WORK" "$STATE" --review-model explicit-model-9
assert_eq "$TICKET_RC" "0" "review-model-keep: run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "review-model-keep: run merges"
REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE" "--runner agy" "review-model-keep: the missing runner resolves to agy"
assert_contains "$REVIEW_ARG_LINE" "--model explicit-model-9" "review-model-keep: the explicit --review-model survives the seat resolution"
assert_not_contains "$REVIEW_ARG_LINE" "gemini-4-neon-high" "review-model-keep: RED (intended) — the table model must not overwrite the explicit one"
rm -f "$TEST_TMP/fake-args.txt"

# The dry-run line must show the same preserved model (the dry-run seat resolution had the
# same overwrite bug; the fix mirrors it there).
make_repo review_model_dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-review-model-dry.json"
run_ticket "$WORK" "$STATE" --dry-run --review-model explicit-model-9
assert_eq "$TICKET_RC" "0" "review-model-dry: dry-run exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "review-model-dry: terminal dry_run"
DRY_REVIEW_LINE="$(printf '%s\n' "$TICKET_ERR" | grep -m1 -- '\[dry-run\] review:')"
assert_contains "$DRY_REVIEW_LINE" "--model explicit-model-9" "review-model-dry: the dry-run review line keeps the explicit model"
assert_not_contains "$DRY_REVIEW_LINE" "gemini-4-neon-high" "review-model-dry: RED (intended) — the table model must not overwrite the explicit one"

# ---- 27. seat-endpoint-inheritance: an inherited REVIEW_ENDPOINT never reaches the review ----
# An explicit --review-runner skips the seat resolution, so REVIEW_ENDPOINT kept whatever
# the environment had exported — and the review args builder forwarded it with --endpoint,
# even though the requested runner may refuse --endpoint. The fix initialises REVIEW_ENDPOINT
# to empty before resolution (matching the dry-run initialisation), so an inherited value
# cannot leak into the review call.
make_repo review_endpoint_leak
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-review-endpoint-leak.json"
export REVIEW_ENDPOINT=inherited-endpoint-77
run_ticket "$WORK" "$STATE" --review-runner grok --review-model explicit-model-9
unset REVIEW_ENDPOINT
assert_eq "$TICKET_RC" "0" "endpoint-leak: run exits 0"
REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE" "--runner grok" "endpoint-leak: the explicit --review-runner is carried"
assert_not_contains "$REVIEW_ARG_LINE" "--endpoint" "endpoint-leak: RED (intended) — the inherited REVIEW_ENDPOINT must not reach the review call"
assert_not_contains "$REVIEW_ARG_LINE" "inherited-endpoint-77" "endpoint-leak: RED (intended) — no inherited endpoint value anywhere in the review args"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 28. lev-trgap1 gap 1: lane_busy waits for the ticket lane to free, then retries the impl ----
# A residual dispatch of the SAME ticket still holds the lane lock: the rail answers
# {"status":"lane_busy"} exit 75. ticket-run must re-run the SAME dispatch until the lane
# frees (never end the ticket on the first lane_busy), and only a wait-timeout stays
# terminal impl_failed with the reason naming lane_busy.
# Case A: the lane frees after one dispatch — the run merges on the retry. RED pre-fix:
# the first lane_busy was terminal impl_failed, so the run could never merge.
make_repo lane_busy_retry
printf 'lane_busy_then_committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/hetero-lane-calls"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-lane-busy-retry.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=60 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "lane-busy: lane freed on retry, run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "lane-busy: run merges after the lane frees"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl status)" "lane-busy: impl step ok after the retry"
LANE_IMPL_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${LANE_IMPL_CALLS:-0}" "lane-busy: the implementer was dispatched exactly twice (busy, then retry)"
assert_contains "$TICKET_ERR" "lane busy" "lane-busy: the wait is announced on stderr"
# Case B: the lane never frees (lane_busy_always) and the wait bound is 2s — the run stays
# terminal impl_failed and the reason names lane_busy. RED pre-gap-1: the run ended after the
# first lane_busy with no wait and an empty impl_reason. (lev-trgap2: the pre-dispatch
# deadline re-check means the run makes exactly one probe, then spends the full bound waiting —
# it no longer launches a second dispatch once the bounded sleep reaches the deadline.)
make_repo lane_busy_timeout
printf 'lane_busy_always\n' > "$MODE_DIR/hetero"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-lane-busy-timeout.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=2 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "lane-busy timeout: exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "lane-busy timeout: terminal impl_failed"
assert_eq "impl_failed" "$(step_field "$TICKET_OUT" impl status)" "lane-busy timeout: impl step impl_failed"
assert_eq "skipped" "$(step_field "$TICKET_OUT" review status)" "lane-busy timeout: review skipped"
assert_contains "$(detail_field "$TICKET_OUT" impl_reason)" "lane_busy" "lane-busy timeout: the impl reason names lane_busy"
LANE_BUSY_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
[ "${LANE_BUSY_CALLS:-0}" -ge 1 ] || fail "lane-busy timeout: at least one probe was made before the bound elapsed (${LANE_BUSY_CALLS:-0} dispatches)"
assert_contains "$TICKET_ERR" "retrying in" "lane-busy timeout: the run waited for the lane (announced a retry) rather than failing on the first probe"
rm -f "$MODE_DIR/hetero-lane-calls"

# ---- 29. lev-trgap1 gap 2: a short-sha --base is resolved in --repo-root before the dispatch ----
# The fake rail (base_refonly) refuses any --base that is not a full 40-hex sha — the
# pre-fix dispatch-hetero shape (a bare abbreviation is not a ref name). ticket-run must
# normalize the 10-char sha to the full commit sha in --repo-root; RED pre-fix: the short
# sha reached the rail, which refused it (rc 2), and the run ended terminal impl_failed.
make_repo base_short_sha
printf 'base_refonly\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
SHORT10="${FEAT_SHA:0:10}"
STATE="$TEST_TMP/state-base-short-sha.json"
run_ticket "$WORK" "$STATE" --base "$SHORT10"
assert_eq "$TICKET_RC" "0" "base short sha: run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "base short sha: run merges"
BASE_ARG_LINE="$(grep -m1 -- '--base' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$BASE_ARG_LINE" "--base $FEAT_SHA" "base short sha: the impl dispatch carries the FULL commit sha"
assert_not_contains "$BASE_ARG_LINE" "--base $SHORT10 " "base short sha: the bare abbreviation never reaches the rail"

# ---- 30. lev-trgap1 gap 3: the impl rail resolves --base in --repo-root, never the caller's cwd ----
# REAL rail (TICKET_RUN_HETERO -> scripts/dispatch-hetero.sh), two throwaway repos: the
# process cwd is a repo WITHOUT the base branch (trunk only, no origin/HEAD/main/master),
# the --repo-root clone HAS it. Pre-fix the rail resolved --base in the cwd repo and died
# precondition_failed "base ref not found ... the repo has no origin/HEAD, main or master
# either". Post-fix the base gate passes and the run only fails LATER (the cross-repo
# worktree add), so "base ref not found" must be ABSENT from the impl log. The dispatch
# dies before any worker starts (fake grok on PATH satisfies the bin check and is never run).
BASEGAP_TASK="01M9XDF9JGF6HTC6JC67KKWRFQ"
CWDREPO="$TEST_TMP/basegap-cwd"
REPB="$TEST_TMP/basegap-repo"
git init -q -b trunk "$CWDREPO"
git -C "$CWDREPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m cwd-base
git init -q -b develop "$REPB"
git -C "$REPB" -c user.email=t@t -c user.name=t commit -q --allow-empty -m basegap-root
git -C "$REPB" checkout -q -b feat/basegap-base
git -C "$REPB" -c user.email=t@t -c user.name=t commit -q --allow-empty -m basegap-branch
BASEGAP_BIN="$TEST_TMP/basegap-bin"
mkdir -p "$BASEGAP_BIN"
printf '#!/usr/bin/env bash\nexit 0\n' > "$BASEGAP_BIN/grok"
chmod +x "$BASEGAP_BIN/grok"
BASEGAP_LOCKS="$TEST_TMP/basegap-locks"; mkdir -p "$BASEGAP_LOCKS"; chmod 700 "$BASEGAP_LOCKS"
BASEGAP_XDG="$TEST_TMP/basegap-xdg"; mkdir -p "$BASEGAP_XDG"; chmod 700 "$BASEGAP_XDG"
BASEGAP_ORPHANS="$TEST_TMP/basegap-orphans"; mkdir -p "$BASEGAP_ORPHANS"; chmod 700 "$BASEGAP_ORPHANS"
mkdir -p "$TEST_TMP/basegap-cap" "$TEST_TMP/basegap-sess"
: > "$FAKE_FLEET_LOG"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls"
STATE="$TEST_TMP/state-basegap.json"
(
  cd "$CWDREPO" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-autopilot-fleet" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$CWDREPO" \
  TICKET_RUN_BRANCH="feat/basegap" \
  TICKET_RUN_FLEET="$BASEGAP_TASK" \
  AUTOPILOT_FLEET_TASK="$BASEGAP_TASK" \
  PATH="$BASEGAP_BIN:$PATH" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \
  AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_GROK_PROBE=off \
  WORKER_MOUNT_FORCE_MODE=no_root \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_ORPHAN_STATE_DIR="$BASEGAP_ORPHANS" \
  XDG_RUNTIME_DIR="$BASEGAP_XDG" \
  AUTOPILOT_TICKET_LOCK_DIR="$BASEGAP_LOCKS" \
  ENGINE_CAPABILITY_DIR="$TEST_TMP/basegap-cap" \
  AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/basegap-sess" \
  TMPDIR="$TEST_TMP" \
  timeout 90 bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$BASEGAP_TASK" --branch feat/basegap \
    --repo-root "$REPB" --base feat/basegap-base --out "$STATE" --no-push \
    --impl-runner grok --impl-model grok-4.5
) >"$TEST_TMP/basegap.out" 2>"$TEST_TMP/basegap.err"
BASEGAP_RC=$?
assert_eq "$BASEGAP_RC" "1" "gap3: cross-repo base run exits 1 (the impl never commits)"
assert_eq "impl_failed" "$(jfield "$(cat "$STATE" 2>/dev/null)" terminal)" "gap3: terminal impl_failed"
BG_IMPL_LOG="$(step_field "$(cat "$STATE" 2>/dev/null)" impl log)"
assert_file_exists "$BG_IMPL_LOG" "gap3: the impl step recorded its log"
BG_LOG_CONTENT="$(cat "$BG_IMPL_LOG" 2>/dev/null)"
assert_not_contains "$BG_LOG_CONTENT" "base ref not found" "gap3: the base gate passed — a --repo-root-only local branch is no longer 'base ref not found'"
assert_contains "$BG_LOG_CONTENT" "worktree add failed" "gap3: the run reached the worktree stage (base resolved in --repo-root, failed only cross-repo)"

# ---- 31. lev-trgap2 finding 1: the default-base fetch actually runs (timeout cannot exec a bash function) ----
# Pre-fix the default-base fetch was `timeout 30 base_repo_git fetch -q origin develop` —
# timeout(1) execs an external binary and cannot run the base_repo_git bash function, so the call
# no-opped silently (stderr /dev/null) and the fetch never happened: the default base could start
# from a stale commit. A recording fake `git` on PATH wraps the real git and logs every call; the
# REAL dispatch rail (no --base, so the default-base fetch path is taken) must reach the base gate
# AND record a `fetch ... +refs/heads/develop:refs/remotes/origin/develop` call. RED pre-fix:
# the base gate jumps from
# `remote get-url origin` straight to `rev-parse origin/develop` with no fetch in between.
# (lev-trgap3: the fetch carries the EXPLICIT develop refspec — a bare branch fetch honors
# remote.origin.fetch, so a remote whose fetch config tracks only main would leave
# origin/develop stale; the assertion below pins the refspec.)
make_repo trgap2_fetch
TRG_GITLOG="$TEST_TMP/trgap2-fake-git-calls.log"
: > "$TRG_GITLOG"
TRG_FAKEGIT="$TEST_TMP/trgap2-fakegit-bin"
mkdir -p "$TRG_FAKEGIT"
TRG_REAL_GIT="$(command -v git)"
cat > "$TRG_FAKEGIT/git" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TRG_GITLOG"
exec "$TRG_REAL_GIT" "\$@"
EOF
chmod +x "$TRG_FAKEGIT/git"
TRG_GROK_BIN="$TEST_TMP/trgap2-grok-bin"
mkdir -p "$TRG_GROK_BIN"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TRG_GROK_BIN/grok"
chmod +x "$TRG_GROK_BIN/grok"
TRG_LOCKS="$TEST_TMP/trgap2-locks"; mkdir -p "$TRG_LOCKS"; chmod 700 "$TRG_LOCKS"
TRG_XDG="$TEST_TMP/trgap2-xdg"; mkdir -p "$TRG_XDG"; chmod 700 "$TRG_XDG"
TRG_ORPHANS="$TEST_TMP/trgap2-orphans"; mkdir -p "$TRG_ORPHANS"; chmod 700 "$TRG_ORPHANS"
mkdir -p "$TEST_TMP/trgap2-cap" "$TEST_TMP/trgap2-sess"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  AUTOPILOT_FLEET_BIN="$FAKE_FLEET" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \
  AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_GROK_PROBE=off \
  WORKER_MOUNT_FORCE_MODE=no_root \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_DISPATCH_MANIFEST=0 \
  AUTOPILOT_ORPHAN_STATE_DIR="$TRG_ORPHANS" \
  XDG_RUNTIME_DIR="$TRG_XDG" \
  AUTOPILOT_TICKET_LOCK_DIR="$TRG_LOCKS" \
  ENGINE_CAPABILITY_DIR="$TEST_TMP/trgap2-cap" \
  AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/trgap2-sess" \
  TMPDIR="$TEST_TMP" \
  PATH="$TRG_FAKEGIT:$TRG_GROK_BIN:$PATH" \
  timeout 90 bash "$REPO_ROOT/scripts/dispatch-hetero.sh" \
    --fleet-task "$FLEET_ID" --branch feat/trgap2-base --repo-root "$WORK" \
    --prompt-file "$BRIEF" --no-campaign --runner grok --model grok-4.5 \
    >"$TEST_TMP/trgap2-fetch.out" 2>"$TEST_TMP/trgap2-fetch.err"
)
assert_contains "$(cat "$TRG_GITLOG" 2>/dev/null)" "remote get-url origin" \
  "trgap2-f1: the run reached the default-base gate (the --repo-root clone has an origin remote)"
assert_contains "$(grep -F 'fetch origin +refs/heads/develop:refs/remotes/origin/develop' "$TRG_GITLOG" 2>/dev/null || true)" "fetch origin +refs/heads/develop:refs/remotes/origin/develop" \
  "trgap2-f1: the default-base fetch uses the explicit develop refspec (a remote whose origin.fetch only tracks main still updates origin/develop)"

# ---- 32. lev-trgap2 finding 2: no full implementation is launched once the lane-busy deadline has passed ----
# The lane frees (lane_busy_then_committed) but ONLY after the deadline: the first probe is
# lane_busy, the bounded sleep runs to the deadline, and the SECOND probe (which would be a full
# implementation on a now-freed lane) must NOT launch. RED pre-fix: the loop only checked the
# deadline before sleeping, so waking past it still launched the second dispatch and the run
# merged. Post-fix: the pre-dispatch re-check sees the deadline passed and fails lane_busy,
# preserving the reason, with exactly one probe.
make_repo trgap2_lanewake
printf 'lane_busy_then_committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/hetero-lane-calls"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-trgap2-lanewake.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=5 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "trgap2-f2: lane frees only after the deadline -> run exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "trgap2-f2: terminal impl_failed (the wake crossed the deadline)"
assert_eq "impl_failed" "$(step_field "$TICKET_OUT" impl status)" "trgap2-f2: impl step impl_failed"
assert_eq "skipped" "$(step_field "$TICKET_OUT" review status)" "trgap2-f2: review skipped"
assert_contains "$(detail_field "$TICKET_OUT" impl_reason)" "lane_busy" "trgap2-f2: the failure reason names lane_busy (preserved, not a stale-impl error)"
LANEWAKE_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${LANEWAKE_CALLS:-0}" "trgap2-f2: exactly ONE impl dispatch (the lane-busy probe) — no full implementation launched past the deadline"
rm -f "$MODE_DIR/hetero-lane-calls"

# ---- 33. lev-trgap2 finding 3: a leading-zero TICKET_RUN_LANE_BUSY_TIMEOUT is decimal, not octal ----
# 08 passes the ^[0-9]+$ / -ge 1 validation (the test builtin parses it as decimal 8) but a bare
# `$(( ... + 08 ))` is octal and ABORTS the run ("value too great for base") — even when the lane
# is free (the deadline is computed up front, before the loop). RED pre-fix: the run dies before
# processing the ticket. Post-fix (10#): the deadline math is decimal, the free lane commits, and
# the run merges.
make_repo trgap2_octal
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-trgap2-octal.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=08 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "trgap2-f3: TICKET_RUN_LANE_BUSY_TIMEOUT=08 (decimal 8) does not abort the run"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "trgap2-f3: free lane + 08 -> the run merges (the deadline math treated 08 as decimal, not octal)"
assert_not_contains "$TICKET_ERR" "value too great for base" "trgap2-f3: no octal arithmetic error leaked to stderr"

# ---- 34. lev-trgap3: the first lane-busy launch is unconditional — the deadline guards retries only ----
# TICKET_RUN_LANE_BUSY_TIMEOUT=1 and the lane is free (the default fake commits on its first
# dispatch). The deadline is computed one second out; a clock that jumps a second between the
# deadline computation and the first pre-dispatch re-check would let a PRE-FIRST-LAUNCH check
# skip the only guaranteed probe. A recording fake `date` on PATH returns the true time on its
# FIRST `+%s` call (the deadline computation) and a fixed time 5s LATER for every subsequent
# one, so the first pre-dispatch check is guaranteed to see the deadline already passed.
# Post-fix: the first launch still runs anyway (exactly one dispatch — the free lane commits)
# and the run merges. RED without the fix: the pre-first-launch check breaks out before any
# launch and the dispatch count is zero. The same jumped-clock case against a sed mutant that
# restores the pre-fix unconditional check (the `lane_retried` guard becomes `true`) must make
# ZERO dispatches — the negative control.
make_repo lane_first_probe
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-lane-calls"
LF_DATE_REAL="$(command -v date)"
LF_DATEBIN="$TEST_TMP/lanefirst-datebin"
mkdir -p "$LF_DATEBIN"
LF_JUMPSTATE="$TEST_TMP/lanefirst-jumpstate"
rm -f "$LF_JUMPSTATE"
cat > "$LF_DATEBIN/date" <<EOF
#!/usr/bin/env bash
if [ "\$#" -eq 1 ] && [ "\$1" = "+%s" ]; then
  if [ -f "$LF_JUMPSTATE" ]; then
    cat "$LF_JUMPSTATE"
    exit 0
  fi
  base="\$("$LF_DATE_REAL" +%s)"
  printf '%s' "\$(( base + 5 ))" > "$LF_JUMPSTATE"
  printf '%s\n' "\$base"
  exit 0
fi
exec "$LF_DATE_REAL" "\$@"
EOF
chmod +x "$LF_DATEBIN/date"
STATE="$TEST_TMP/state-lane-first-probe.json"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  TICKET_RUN_LANE_BUSY_TIMEOUT=1 \
  PATH="$LF_DATEBIN:$PATH" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$STATE" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
LF_RC=$?
LF_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "0" "$LF_RC" "lane-first-probe: free lane with a 1s bound and a jumped clock exits 0"
assert_eq "merged" "$(jfield "$LF_OUT" terminal)" "lane-first-probe: the run merges"
LF_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${LF_CALLS:-0}" "lane-first-probe: the first launch ALWAYS runs — exactly one dispatch (the deadline may never skip it)"
# Negative control: restore the pre-lev-trgap3 unconditional pre-dispatch deadline check (the
# `lane_retried` guard becomes `true`) and the same jumped-clock case must make ZERO dispatches
# — proving the assertion above pins the guard, not the fake.
LF_MUT_DIR="$TEST_TMP/mutant-scripts-lf"; mkdir -p "$LF_MUT_DIR"
sed 's|^    if \[ "\$lane_retried" -eq 1 \]; then$|    if true; then # MUTANT pre-lev-trgap3: deadline check before EVERY launch|' "$SCRIPT" > "$LF_MUT_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$LF_MUT_DIR/ticket-run.sh"; then
  fail "case34: mutant identical to the real script (lane_retried guard anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$LF_MUT_DIR/lib"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393) and the mutant's
  # SELF_DIR is this dir: without the copy the mutant dies exit 4 before any dispatch.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$LF_MUT_DIR/refill-claim.sh"
  : > "$TEST_TMP/fake-args.txt.lfmut"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-lane-calls" "$LF_JUMPSTATE"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.lfmut" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_LANE_BUSY_TIMEOUT=1 \
    PATH="$LF_DATEBIN:$PATH" \
    bash "$LF_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-lane-first-probe-mut.json" --no-push
  ) >"$TEST_TMP/ticket-run-lfmut.out" 2>/dev/null
  LF_MUT_RC=$?
  LF_MUT_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt.lfmut" 2>/dev/null || true)"
  assert_neq "0" "$LF_MUT_RC" "case34 negative control: RED (intended) — the mutant dies before the ticket is processed"
  assert_eq "0" "${LF_MUT_CALLS:-0}" "case34 negative control: RED (intended) — the pre-first-launch deadline check skips the only probe (zero dispatches)"
fi
rm -f "$TEST_TMP/fake-args.txt.lfmut" "$LF_JUMPSTATE"
rm -rf "$LF_DATEBIN"

# ---- 35. --known-red: a baseline red the list absorbs never stalls the ticket ----
# Fleet-Task 01M9YNFBPRSPXK223V0R138HF2. The suites fake's fail mode prints two red
# contract lines (hooks/tests/base-red.test.sh, hooks/tests/other-red.test.sh) plus a
# matching `summary: 2 run, 2 failed`. Listing BOTH paths must let the run continue
# through the tests step (status ok), record them on the terminal JSON as "known_red",
# and land through land-branch.js: the merge rides land-branch (the --known-red path)
# with --suites-result pointing at THIS run's tests log, so the suites never re-run.
# land-branch merges on a detached HEAD (--no-push, as every case here runs), so the
# merge sha comes from its JSON line and must be a two-parent commit in the object DB.
make_repo knownred_absorb
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_FILE="$TEST_TMP/known-red-absorb.txt"
printf '%s\n' '# baseline red on this branch' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_FILE"
# land-branch's landing checks default to the real repo's heavy gates (leak-guard,
# sync-all, validate, backlog); the fixture clone has none of them. Stub them green.
LAND_BRANCH_CHECK_CMDS='[["true"]]' \
  run_ticket "$WORK" "$TEST_TMP/state-knownred-absorb.json" --known-red "$KNOWN_RED_FILE"
unset LAND_BRANCH_CHECK_CMDS
assert_eq "$TICKET_RC" "0" "known-red absorb: the run exits 0 — an absorbed baseline red does not stall the ticket"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "known-red absorb: terminal merged"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "known-red absorb: tests step ok after the deduction"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "known-red absorb: merge step ok"
assert_eq '["hooks/tests/base-red.test.sh","hooks/tests/other-red.test.sh"]' "$(jfield "$TICKET_OUT" known_red)" \
  "known-red absorb: the absorbed paths ride the terminal JSON as known_red"
MERGE_SHA_KN="$(jfield "$TICKET_OUT" merge_sha)"
assert_neq "" "$MERGE_SHA_KN" "known-red absorb: merge_sha present (land-branch's JSON sha, not rev-parse of the branch)"
assert_eq "2" "$(git -C "$WORK" rev-list --parents -n 1 "$MERGE_SHA_KN" | wc -w | awk '{print $1-1}')" \
  "known-red absorb: the merge commit has two parents (land-branch --no-ff merge)"
MERGE_MSG_KN="$(git -C "$WORK" log -1 --format=%B "$MERGE_SHA_KN")"
assert_contains "$MERGE_MSG_KN" "QC-Verdict: PASS (reviewer agy gemini-4-neon-high," "known-red absorb: land-branch's merge message carries the qc-gate PASS form with the review model (01M9YRR4CV gap 2)"
assert_contains "$MERGE_MSG_KN" "Fleet-Task: $FLEET_ID" "known-red absorb: land-branch's merge message carries the Fleet-Task trailer"
assert_contains "$(fleet_log)" "task update $FLEET_ID [stage:merged] $MERGE_SHA_KN" "known-red absorb: the merged stage event fires on land-branch's sha"
# The suites never re-run: the merge step's log carries land-branch's one JSON line; its
# .log field names land-branch's own log, which must contain no affected-suites command.
MERGE_LOG_KN="$(step_field "$TICKET_OUT" merge log)"
assert_file_exists "$MERGE_LOG_KN" "known-red absorb: merge step records its log"
LAND_LOG_KN="$(node -e '
  const fs = require("fs");
  const line = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").pop();
  process.stdout.write(String(JSON.parse(line).log || ""));
' "$MERGE_LOG_KN" 2>/dev/null)"
assert_file_exists "$LAND_LOG_KN" "known-red absorb: land-branch's log path is reachable from the merge log"
assert_not_contains "$(cat "$LAND_LOG_KN" 2>/dev/null)" "affected-suites" \
  "known-red absorb: RED-if-wrong — land-branch read --suites-result and never re-ran the suites"

# ---- 35b. gap 4: the landing names the generation that PASSED (Review-Generation) ----
# Case 35's fixture re-run through the ladder: round 1 answers FIX-THEN-SHIP, round 2 ships.
# The SHIP-AS-IS verdict comes from round 2, so the merge trailer must read
# Review-Generation: 2 — never a hardcoded 1 ("n is the generation of the review that
# passed", land-branch.js). A hardcoded-1 regression (the pre-fix LAND_ARGS) leaves the
# trailer at 1 and this assertion RED.
make_repo knownred_gen2
printf 'changing\n' > "$MODE_DIR/hetero"   # round 2 must ADD content: an identical re-write records no new commit
printf 'fix\n' > "$MODE_DIR/review"        # round 1: FIX-THEN-SHIP -> the ladder runs
printf 'ship\n' > "$MODE_DIR/review_r2"    # round 2: SHIP-AS-IS -> lands
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_GEN="$TEST_TMP/known-red-gen2.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_GEN"
LAND_BRANCH_CHECK_CMDS='[["true"]]' \
  run_ticket "$WORK" "$TEST_TMP/state-knownred-gen2.json" --known-red "$KNOWN_RED_GEN"
unset LAND_BRANCH_CHECK_CMDS
assert_eq "$TICKET_RC" "0" "gen2: the ladder run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "gen2: terminal merged"
assert_eq "2" "$(jfield "$TICKET_OUT" rounds)" "gen2: the state records two review rounds"
MERGE_SHA_GEN="$(jfield "$TICKET_OUT" merge_sha)"
MERGE_MSG_GEN="$(git -C "$WORK" log -1 --format=%B "$MERGE_SHA_GEN" 2>/dev/null)"
assert_contains "$MERGE_MSG_GEN" "Review-Generation: 2" \
  "gen2: the merge trailer names the passing round (2), not a hardcoded 1"
# Negative control: revert the landing to the pre-fix hardcoded generation. The mutant runs
# the SAME fixture and must carry Review-Generation: 1 — the assertion above is the one that
# fails on the mutant, proving it pins the follow-ROUNDS value and not land-branch's default.
make_repo knownred_gen2_mut
printf 'changing\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'fail\n' > "$MODE_DIR/suites"
GEN_MUT_DIR="$TEST_TMP/mutant-scripts-gen2"; mkdir -p "$GEN_MUT_DIR"
sed_mutant "$SCRIPT" "$GEN_MUT_DIR/ticket-run.sh" 's/--review-generation "\${ROUNDS:-1}"/--review-generation 1 # MUTANT: hardcoded generation/'
if cmp -s "$SCRIPT" "$GEN_MUT_DIR/ticket-run.sh"; then
  fail "gen2 negative control: mutant identical to the real script (review-generation anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$GEN_MUT_DIR/lib"
  # The mutant script's SELF_DIR is the mutant dir, and the --known-red merge path resolves
  # land-branch.js as "$SELF_DIR/land-branch.js" (ticket-run.sh LAND_SCRIPT): without a copy
  # here the mutant run dies with MODULE_NOT_FOUND before it can land, and BOTH assertions
  # below would go red for the wrong reason. Same convention as case 22's attach-receipt copy.
  cp "$REPO_ROOT/scripts/land-branch.js" "$GEN_MUT_DIR/land-branch.js"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393) too: without the
  # copy the mutant dies exit 4 before any dispatch, and the assertion below would go red
  # for the wrong reason.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$GEN_MUT_DIR/refill-claim.sh"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt.gen2m"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.gen2m" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    LAND_BRANCH_CHECK_CMDS='[["true"]]' \
    bash "$GEN_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-knownred-gen2-mut.json" --no-push --known-red "$KNOWN_RED_GEN"
  ) >"$TEST_TMP/ticket-run-gen2mut.out" 2>/dev/null
  GEN2_MUT_RC=$?
  assert_eq "0" "$GEN2_MUT_RC" "gen2 negative control: the mutant run still lands (only the trailer value differs)"
  GEN2_MUT_SHA="$(jfield "$(cat "$TEST_TMP/state-knownred-gen2-mut.json" 2>/dev/null)" merge_sha)"
  GEN2_MUT_MSG="$(git -C "$WORK" log -1 --format=%B "$GEN2_MUT_SHA" 2>/dev/null)"
  assert_contains "$GEN2_MUT_MSG" "Review-Generation: 1" \
    "gen2 negative control: the hardcoded mutant lands Review-Generation: 1 — the real case's ': 2' assertion is the one that goes RED"
fi
rm -rf "$GEN_MUT_DIR"
rm -f "$TEST_TMP/fake-args.txt.gen2m"

# A known-red file must not hide a new FAIL within the same test.
make_repo knownred_extra_line
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hooks/tests"
printf '%s\n' '#!/usr/bin/env bash' 'echo "FAIL old problem"' 'echo "FAIL new problem"' 'exit 1' > "$WORK/hooks/tests/base-red.test.sh"
git -C "$WORK" add hooks/tests/base-red.test.sh
git -C "$WORK" commit -qm 'add another failure'
git -C "$WORK" checkout -q develop
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'extra_fail\n' > "$MODE_DIR/suites"
KNOWN_RED_EXTRA="$TEST_TMP/known-red-extra.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' > "$KNOWN_RED_EXTRA"
run_ticket "$WORK" "$TEST_TMP/state-knownred-extra.json" --known-red "$KNOWN_RED_EXTRA"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "known-red: new FAIL in known test is red"
assert_eq '["hooks/tests/base-red.test.sh"]' "$(detail_field "$TICKET_OUT" new_red)" "known-red: new FAIL identifies the test"

# ---- 36. negative control: a red OUTSIDE the list is still terminal red ----
# Same fixture, but the list names only ONE of the two red suites. The unlisted red is
# fresh: the tests step stays rc=1, the run ends terminal red, the detail names the
# unlisted path, and known_red still carries the absorbed one. Merge is skipped.
make_repo knownred_partial
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_PARTIAL="$TEST_TMP/known-red-partial.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' > "$KNOWN_RED_PARTIAL"
run_ticket "$WORK" "$TEST_TMP/state-knownred-partial.json" --known-red "$KNOWN_RED_PARTIAL"
assert_eq "$TICKET_RC" "1" "known-red partial: an unlisted red still exits 1"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "known-red partial: terminal red"
assert_eq '["hooks/tests/other-red.test.sh"]' "$(detail_field "$TICKET_OUT" new_red)" \
  "known-red partial: the detail names the red OUTSIDE the list"
assert_eq '["hooks/tests/base-red.test.sh"]' "$(jfield "$TICKET_OUT" known_red)" \
  "known-red partial: the absorbed path still rides known_red"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "known-red partial: merge skipped after the fresh red"

# ---- 37. usage: an unreadable known-red file is refused before any work ----
# Validation happens up front (before impl dispatch): exit 2, one stderr line naming
# the path. The missing-file form of the same guard.
bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
  --repo-root "$TEST_TMP" --known-red "$TEST_TMP/no-such-known-red.txt" >/dev/null 2>"$TEST_TMP/knownred-missing.err"
KR_MISSING_RC=$?
assert_eq "2" "$KR_MISSING_RC" "known-red missing file exits 2"
assert_contains "$(cat "$TEST_TMP/knownred-missing.err" 2>/dev/null)" "known-red file not readable" \
  "known-red missing file: stderr names the refusal"

# ---- 38. negative control: the absorbed-red reset is the fix, not the fake ----
# Strip the absorbed-red reset from a copy of the script (the TESTS_RC=0/TESTS_STEP_STATUS=ok
# pair after the absorption branch) and re-run case 35's fixture: the terminal generic red
# check must fire on the suites fake's raw rc=1 — red, merge skipped, no known_red key. If
# the mutation does not apply, this control proves nothing (cmp guard, same as cases 20/22).
make_repo knownred_mut
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_MUT="$TEST_TMP/known-red-mut.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_MUT"
KR_MUT_DIR="$TEST_TMP/mutant-scripts-kr"; mkdir -p "$KR_MUT_DIR"
sed_mutant "$SCRIPT" "$KR_MUT_DIR/ticket-run.sh" 's/^    TESTS_RC=0$/    TESTS_RC=1 # MUTANT: the absorbed-red reset is gone/'
sed_mutate "$KR_MUT_DIR/ticket-run.sh" 's/^    TESTS_STEP_STATUS="ok"$/    TESTS_STEP_STATUS="rc=1" # MUTANT/'
if cmp -s "$SCRIPT" "$KR_MUT_DIR/ticket-run.sh"; then
  fail "case38: mutant identical to the real script (absorbed-red reset anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$KR_MUT_DIR/lib"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393) and the mutant's
  # SELF_DIR is this dir: without the copy the mutant dies exit 4 before any dispatch.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$KR_MUT_DIR/refill-claim.sh"
  : > "$TEST_TMP/fake-args.txt.krm"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.krm" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    LAND_BRANCH_CHECK_CMDS='[["true"]]' \
    bash "$KR_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-knownred-mut.json" --no-push --known-red "$KNOWN_RED_MUT"
  ) >"$TEST_TMP/ticket-run-krmut.out" 2>/dev/null
  KR_MUT_RC=$?
  assert_eq "1" "$KR_MUT_RC" "case38 negative control: RED (intended) — without the reset the absorbed exit still reddens the run"
  KR_MUT_STATE="$(cat "$TEST_TMP/state-knownred-mut.json" 2>/dev/null)"
  assert_eq "red" "$(jfield "$KR_MUT_STATE" terminal)" "case38 negative control: terminal red (the generic check fired)"
  assert_eq "skipped" "$(step_field "$KR_MUT_STATE" merge status)" "case38 negative control: merge skipped"
fi
rm -f "$TEST_TMP/fake-args.txt.krm"
rm -rf "$KR_MUT_DIR"

# ---- 39. --known-red with a relative path: the list resolves to an absolute one ----
# Fleet-Task 01M9YNFBPRSPXK223V0R138HF2 review fix. The tests step reads the list in the
# caller's cwd, but land-branch runs inside $REPO_ROOT — a relative --known-red there names
# a different file (or none), so the merge would refuse with a usage error. The upfront
# resolution makes the merge see the SAME list the tests step deducted. RED pre-fix:
# land-branch exits 2 (unreadable known-red file relative to $REPO_ROOT) and the run ends
# red instead of merging. The fixture clone's scripts/ dir does NOT exist, so the fake
# land (TICKET_RUN_LAND) is what the merge rides; it echoes its --known-red value into a
# log and exits 0 with a one-line JSON the run parses as its merge sha.
make_repo knownred_rel
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_REL="$TEST_TMP/known-red-relative.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_REL"
FAKE_LAND="$TEST_TMP/fake-land.js"
FAKE_LAND_LOG="$TEST_TMP/fake-land-knownred.log"
cat > "$FAKE_LAND" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
let known = '';
for (let i = 0; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--known-red') known = process.argv[i + 1] || '';
}
fs.appendFileSync(process.env.FAKE_LAND_LOG, `${known}\n`);
process.stdout.write(JSON.stringify({ status: 'landed', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }) + '\n');
EOF
: > "$FAKE_LAND_LOG"
# run_ticket passes only its own fixed env to the subshell, so export the fake's seams
# (a TICKET_RUN_LAND prefix on the call would NOT reach the script inside the subshell).
export TICKET_RUN_LAND="$FAKE_LAND" FAKE_LAND_LOG
TICKET_RUN_CALLER_DIR="$TEST_TMP" run_ticket "$WORK" "$TEST_TMP/state-knownred-rel.json" --known-red known-red-relative.txt
# Read the fake's log BEFORE unsetting the seams: the harness runs under `set -u`, so a
# bare read of the unset name aborts the suite instead of asserting (pre-existing bug).
KR_LAND_KNOWN="$(head -1 "$FAKE_LAND_LOG" 2>/dev/null)"
unset TICKET_RUN_LAND FAKE_LAND_LOG
assert_eq "$TICKET_RC" "0" "known-red relative: the run exits 0 — a relative list survives the merge handoff"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "known-red relative: terminal merged"
assert_eq '["hooks/tests/base-red.test.sh","hooks/tests/other-red.test.sh"]' "$(jfield "$TICKET_OUT" known_red)" \
  "known-red relative: the absorbed paths still ride known_red"
assert_eq "$KNOWN_RED_REL" "$KR_LAND_KNOWN" \
  "known-red relative: land-branch received the ABSOLUTE path (not the caller-relative one)"

# ---- 40. --known-red on a timeout-killed run: a named red does NOT certify the run ----
# Review fix (incomplete-suites fail-open). The deduction must fail closed when the log
# does not account for the whole run: the fake's timeout_with_red mode prints ONE red
# contract line and then exits 124 (the outer timeout kill) with NO summary line. Listing
# that red must NOT absorb it — the run stays terminal red on the suites' own rc (124,
# preserved, not rewritten to 1). RED pre-fix: red.length > 0 bypassed the guard, the
# absorbed reset waved the unfinished run through and the run merged.
make_repo knownred_timeout
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'timeout_with_red\n' > "$MODE_DIR/suites"
KNOWN_RED_TO="$TEST_TMP/known-red-timeout.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' > "$KNOWN_RED_TO"
LAND_BRANCH_CHECK_CMDS='[["true"]]' \
  run_ticket "$WORK" "$TEST_TMP/state-knownred-timeout.json" --known-red "$KNOWN_RED_TO"
unset LAND_BRANCH_CHECK_CMDS
assert_eq "124" "$TICKET_RC" "known-red timeout: the run exits on the suites' OWN rc (124, preserved)"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "known-red timeout: terminal red — a named red cannot certify an unfinished run"
assert_eq "rc=124" "$(step_field "$TICKET_OUT" tests status)" "known-red timeout: tests step keeps the raw rc=124"
# On timeout, suites are incomplete, so known-red tests cannot be excluded by matching FAIL lines and remain in new_red.
assert_eq "$(detail_field "$TICKET_OUT" new_red)" '["hooks/tests/base-red.test.sh","(suites exit without a named red)"]' \
  "known-red timeout: the detail identifies incomplete suites evidence"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "known-red timeout: merge skipped"

# ---- 41. land-branch refusals are classified by their own status, never a blanket red ----
# Review fix (land-failure misclassification). When --known-red is set and land-branch
# exits non-zero, the terminal must follow land-branch's status: new_red → red (a suite
# refusal), push_failed → push_failed, conflict/merge_failed → merge_failed. The fake land
# below replays one canned JSON line per run; each case drives one status. RED pre-fix:
# every non-zero land exit finished terminal red regardless of the status.
make_repo land_classify
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FAKE_LAND_CLASS="$TEST_TMP/fake-land-classify.js"
cat > "$FAKE_LAND_CLASS" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
const status = fs.readFileSync(process.env.FAKE_LAND_STATUS_FILE, 'utf8').trim();
const payloads = {
  new_red: { status: 'new_red', new_red: ['hooks/tests/sneaky.test.sh'] },
  push_failed: { status: 'push_failed' },
  conflict: { status: 'conflict', conflicted: ['a.txt'] },
  merge_failed: { status: 'merge_failed', detail: 'merge blew up' },
  usage: { status: 'usage', detail: 'bad args' },
};
const payload = payloads[status] || { status };
process.stdout.write(JSON.stringify(payload) + '\n');
process.exit(status === 'landed' ? 0 : 1);
EOF
run_land_classify() { # <status> <out> — one run of the known-red merge path with a canned land status
  printf '%s\n' "$1" > "$TEST_TMP/fake-land-status.txt"
  # Exported, not prefixed: run_ticket passes only its own fixed env to the subshell, and
  # a VAR=val prefix on a function call does not survive into it (same seam as case 39).
  export FAKE_LAND_STATUS_FILE="$TEST_TMP/fake-land-status.txt" TICKET_RUN_LAND="$FAKE_LAND_CLASS"
  run_ticket "$WORK" "$2" --known-red "$KNOWN_RED_TO"
  unset FAKE_LAND_STATUS_FILE TICKET_RUN_LAND
}
run_land_classify new_red "$TEST_TMP/state-landclass-newred.json"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "land classify: new_red stays red (a suite refusal IS a test red)"
run_land_classify push_failed "$TEST_TMP/state-landclass-push.json"
assert_eq "push_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: push_failed is push_failed, never red"
assert_eq "push_failed" "$(detail_field "$TICKET_OUT" land_status)" "land classify: the detail keeps land-branch's status"
run_land_classify conflict "$TEST_TMP/state-landclass-conflict.json"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: conflict is merge_failed, never red"
run_land_classify merge_failed "$TEST_TMP/state-landclass-mergefail.json"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: merge_failed is merge_failed, never red"
run_land_classify usage "$TEST_TMP/state-landclass-usage.json"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: an unknown status is a landing failure"

# ---- 42. merge pin (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A): both merge points take the
# review receipt's head_sha, not the mutable branch name ----
# The direct merge path: the receipt echoes the tip the SHIP-AS-IS verdict was given;
# (a) the normal run still merges that sha (the merge's second parent IS the receipt sha);
# (b) review A, then the branch advances to B BEFORE the merge runs: the run refuses with
# terminal review_head_moved, develop never moves, and the reason names both shas.
make_repo mergepin_direct
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship_head_echo\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-mergepin-direct.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "merge pin direct: the normal run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "merge pin direct: the normal run merges the reviewed sha"
MERGE_SHA_PIN="$(jfield "$TICKET_OUT" merge_sha)"
RECEIPT_SHA_PIN="$(git -C "$WORK" rev-parse feat/ticket)"
assert_eq "$RECEIPT_SHA_PIN" "$(git -C "$WORK" rev-parse "$MERGE_SHA_PIN^2")" \
  "merge pin direct: the merge's second parent is the reviewed sha itself"
MERGE_LOG_PIN="$(step_field "$TICKET_OUT" merge log)"
assert_contains "$(cat "$MERGE_LOG_PIN" 2>/dev/null)" "merging the reviewed sha itself" \
  "merge pin direct: the merge log says the pin matched and the sha was merged"
# Stale shape (b): the receipt pins sha A while the branch tip is already B — the fake
# review's stale-sha seam ($MODE_DIR/review-head-sha) makes the verdict carry A. The run
# must refuse (terminal review_head_moved, exit 1), develop must never move, and the
# merge log must name the receipt-vs-tip mismatch.
make_repo mergepin_stale
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship_head_echo\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
# Review A, then the branch advances to B: the fixture commits B on feat/ticket BEFORE
# the run starts, and plants A (the pre-B tip) as the receipt's stale sha.
git -C "$WORK" checkout -q feat/ticket
printf 'reviewed A\n' >> "$WORK/b.txt"
git -C "$WORK" add b.txt
git -C "$WORK" commit -qm "reviewed A"
REVIEWED_SHA_A="$(git -C "$WORK" rev-parse HEAD)"
printf 'unreviewed B\n' >> "$WORK/b.txt"
git -C "$WORK" add b.txt
git -C "$WORK" commit -qm "unreviewed B"
SHA_B="$(git -C "$WORK" rev-parse HEAD)"
git -C "$WORK" checkout -q develop
assert_neq "$REVIEWED_SHA_A" "$SHA_B" "merge pin stale: the fixture really moved the branch (A != B)"
printf '%s\n' "$REVIEWED_SHA_A" > "$MODE_DIR/review-head-sha"
STATE_STALE="$TEST_TMP/state-mergepin-stale.json"
DEVELOP_BEFORE="$(git -C "$WORK" rev-parse develop)"
run_ticket "$WORK" "$STATE_STALE"
rm -f "$MODE_DIR/review-head-sha"
assert_eq "$TICKET_RC" "1" "merge pin stale: the run exits 1 — a tip past the receipt sha never merges"
assert_eq "$(jfield "$(cat "$STATE_STALE")" terminal)" "review_head_moved" "merge pin stale: terminal review_head_moved"
[ "$DEVELOP_BEFORE" = "$(git -C "$WORK" rev-parse develop)" ] \
  || fail "merge pin stale: develop moved although the receipt pinned an older sha"
MERGE_LOG_STALE="$(node -e '
  const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const s = (j.steps || []).find((x) => x.step === "merge");
  process.stdout.write(String((s && s.log) || ""));
' "$STATE_STALE" 2>/dev/null)"
assert_contains "$(cat "$MERGE_LOG_STALE" 2>/dev/null)" "is not the branch tip" \
  "merge pin stale: the merge log names the receipt-vs-tip mismatch"

# Negative control on the direct pin: strip the receipt-vs-tip comparison from a copy of
# the script and re-run the stale fixture — WITHOUT the check the mutant merges B (the
# pre-fix behaviour, review A merge B). If the mutation does not apply, the control proves
# nothing (cmp guard, same as cases 20/22/38).
KR_PIN_DIR="$TEST_TMP/mutant-scripts-pin"; mkdir -p "$KR_PIN_DIR"
sed_mutant "$SCRIPT" "$KR_PIN_DIR/ticket-run.sh" 's/^      elif \[ "\$BRANCH_TIP_SHA" != "\$RECEIVED_HEAD_SHA" \]; then$/      elif false; then # MUTANT: the receipt-vs-tip check is gone/'
if cmp -s "$SCRIPT" "$KR_PIN_DIR/ticket-run.sh"; then
  fail "case42: mutant identical to the real script (receipt-check anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$KR_PIN_DIR/lib"
  ln -sfn "$REPO_ROOT/scripts/refill-claim.sh" "$KR_PIN_DIR/refill-claim.sh"
  printf '%s\n' "$REVIEWED_SHA_A" > "$MODE_DIR/review-head-sha"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt.pinmut"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.pinmut" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$KR_PIN_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mergepin-pinmut.json" --no-push
  ) >"$TEST_TMP/ticket-run-pinmut.out" 2>/dev/null
  PIN_MUT_RC=$?
  rm -f "$MODE_DIR/review-head-sha"
  assert_eq "$PIN_MUT_RC" "0" "case42 negative control: RED (intended) — without the check the mutant merges the moved tip (review A, merge B)"
  assert_eq "$(jfield "$(cat "$TEST_TMP/state-mergepin-pinmut.json" 2>/dev/null)" terminal)" "merged" \
    "case42 negative control: the mutant's terminal is merged — the check is what refused"
fi
rm -f "$TEST_TMP/fake-args.txt.pinmut"
rm -rf "$KR_PIN_DIR"

# ---- 43. merge pin on the --known-red / land-branch path ----
# The handoff JSON must CARRY the receipt head_sha (the old rebuild dropped it), and
# land-branch must refuse a moved tip with status review_head_moved — which ticket-run
# classifies as its own terminal, never merge_failed. (a) normal run: the handoff JSON
# carries the head_sha AND land-branch merges the reviewed sha itself (second parent).
# (b) stale run: the receipt pins A, the tip is B — land-branch refuses, terminal
# review_head_moved, develop never moves.
FAKE_LAND_PIN="$TEST_TMP/fake-land-pin.js"
FAKE_LAND_PIN_LOG="$TEST_TMP/fake-land-pin.log"
cat > "$FAKE_LAND_PIN" <<'EOF'
#!/usr/bin/env node
// Records the --review-json the handoff carried, then replays the REAL land-branch
// refusal shape for a moved tip: status review_head_moved, exit 1, no sha.
const fs = require('fs');
let reviewJson = '';
for (let i = 0; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--review-json') reviewJson = process.argv[i + 1] || '';
}
let headSha = '';
try { headSha = String(JSON.parse(fs.readFileSync(reviewJson, 'utf8')).head_sha || ''); } catch {}
fs.appendFileSync(process.env.FAKE_LAND_PIN_LOG, `${headSha}\n`);
if (process.env.FAKE_LAND_PIN_MOVED === '1') {
  process.stdout.write(JSON.stringify({ status: 'review_head_moved', detail: 'review receipt head_sha is not the branch tip' }) + '\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ status: 'landed', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }) + '\n');
EOF
make_repo mergepin_knownred
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship_head_echo\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
export TICKET_RUN_LAND="$FAKE_LAND_PIN" FAKE_LAND_PIN_LOG
: > "$FAKE_LAND_PIN_LOG"
run_ticket "$WORK" "$TEST_TMP/state-mergepin-kr.json" --known-red "$KNOWN_RED_TO"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "merge pin known-red: the normal run merges through land-branch"
assert_eq "$(git -C "$WORK" rev-parse feat/ticket)" "$(head -1 "$FAKE_LAND_PIN_LOG" 2>/dev/null)" \
  "merge pin known-red: the handoff JSON carries the receipt head_sha (the old rebuild dropped it)"
# (b) stale: receipt pins A, tip is B — the fake land replays land-branch's refusal.
git -C "$WORK" checkout -q feat/ticket
printf 'reviewed A2\n' >> "$WORK/b.txt"
git -C "$WORK" add b.txt
git -C "$WORK" commit -qm "reviewed A2"
REVIEWED_SHA_A2="$(git -C "$WORK" rev-parse HEAD)"
printf 'unreviewed B2\n' >> "$WORK/b.txt"
git -C "$WORK" add b.txt
git -C "$WORK" commit -qm "unreviewed B2"
git -C "$WORK" checkout -q develop
printf '%s\n' "$REVIEWED_SHA_A2" > "$MODE_DIR/review-head-sha"
rm -f "$MODE_DIR/review-calls"
: > "$FAKE_LAND_PIN_LOG"
DEVELOP_BEFORE_KR="$(git -C "$WORK" rev-parse develop)"
export FAKE_LAND_PIN_MOVED=1
run_ticket "$WORK" "$TEST_TMP/state-mergepin-kr-stale.json" --known-red "$KNOWN_RED_TO"
unset FAKE_LAND_PIN_MOVED TICKET_RUN_LAND FAKE_LAND_PIN_LOG
rm -f "$MODE_DIR/review-head-sha"
assert_eq "$TICKET_RC" "1" "merge pin known-red stale: the run exits 1"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "review_head_moved" \
  "merge pin known-red stale: land-branch's review_head_moved is its own terminal, never merge_failed"
assert_eq "$(detail_field "$TICKET_OUT" land_status)" "review_head_moved" \
  "merge pin known-red stale: the detail keeps land-branch's status"
[ "$DEVELOP_BEFORE_KR" = "$(git -C "$WORK" rev-parse develop)" ] \
  || fail "merge pin known-red stale: develop moved on a refused landing"

# ---- 44. round 2 (fail closed): a receipt with NO usable head_sha refuses BOTH merge
# points — there is no branch-name fallback (review A would land at tip B ----
# (a) direct path: a blank head_sha (the receipt echoes none) refuses with terminal
# review_head_moved, exit 1, develop unmoved, and the merge log names the refusal.
# (b) known-red handoff: the SAME receipt refuses BEFORE land-branch is called — the
# fake land's call log stays empty.
# (c) negative controls: strip the fail-closed check from a copy of the script (one
# sed per merge point; sed_mutant/sed_mutate refuse an anchor that missed, and the
# cmp guard below catches a no-op) and the SAME fixtures merge by branch name — the
# pre-round-2 fail-open behaviour. RED before the fix means green by construction.
make_repo mergepin_nohead_direct
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship_head_echo\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$MODE_DIR/review-head-sha"   # blank plant: the receipt echoes "head_sha":"" (absent/blank)
DEVELOP_BEFORE_NOHEAD="$(git -C "$WORK" rev-parse develop)"
run_ticket "$WORK" "$TEST_TMP/state-mergepin-nohead-direct.json"
assert_eq "$TICKET_RC" "1" "no usable head_sha direct: the run exits 1 — the branch-name fallback is gone"
assert_eq "review_head_moved" "$(jfield "$TICKET_OUT" terminal)" "no usable head_sha direct: terminal review_head_moved"
[ "$DEVELOP_BEFORE_NOHEAD" = "$(git -C "$WORK" rev-parse develop)" ] \
  || fail "no usable head_sha direct: develop moved on a receipt without a usable head_sha"
MERGE_LOG_NOHEAD="$(node -e '
  const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const s = (j.steps || []).find((x) => x.step === "merge");
  process.stdout.write(String((s && s.log) || ""));
' "$TEST_TMP/state-mergepin-nohead-direct.json" 2>/dev/null)"
assert_contains "$(cat "$MERGE_LOG_NOHEAD" 2>/dev/null)" "no usable head_sha" \
  "no usable head_sha direct: the merge log names the refusal"
rm -f "$MODE_DIR/review-head-sha"

# (b) known-red handoff: the run refuses before land-branch is called. The fake land
# below records one line per call; after a refused run the log must be EMPTY.
FAKE_LAND_NOHEAD="$TEST_TMP/fake-land-nohead.js"
FAKE_LAND_NOHEAD_LOG="$TEST_TMP/fake-land-nohead.log"
cat > "$FAKE_LAND_NOHEAD" <<'EOF'
#!/usr/bin/env node
// Records every call (the handoff head_sha), then replays land-branch's landed shape.
const fs = require('fs');
let reviewJson = '';
for (let i = 0; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--review-json') reviewJson = process.argv[i + 1] || '';
}
let headSha = '';
try { headSha = String(JSON.parse(fs.readFileSync(reviewJson, 'utf8')).head_sha || ''); } catch {}
fs.appendFileSync(process.env.FAKE_LAND_NOHEAD_LOG, `${headSha}\n`);
process.stdout.write(JSON.stringify({ status: 'landed', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }) + '\n');
EOF
make_repo mergepin_nohead_knownred
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship_head_echo\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$MODE_DIR/review-head-sha"   # blank plant: absent/blank receipt
: > "$FAKE_LAND_NOHEAD_LOG"
export TICKET_RUN_LAND="$FAKE_LAND_NOHEAD" FAKE_LAND_NOHEAD_LOG
DEVELOP_BEFORE_NOHEAD_KR="$(git -C "$WORK" rev-parse develop)"
run_ticket "$WORK" "$TEST_TMP/state-mergepin-nohead-kr.json" --known-red "$KNOWN_RED_TO"
# Clear the land seam so later cases never ride the fake land, but KEEP FAKE_LAND_NOHEAD_LOG
# defined: the assertions below read it, and the (c2) negative control re-uses the same path.
unset TICKET_RUN_LAND
rm -f "$MODE_DIR/review-head-sha"
assert_eq "$TICKET_RC" "1" "no usable head_sha known-red: the run exits 1 before the handoff"
assert_eq "review_head_moved" "$(jfield "$TICKET_OUT" terminal)" "no usable head_sha known-red: terminal review_head_moved"
# Line count, not content: the fake records one line per call, but this fixture's head_sha
# is BLANK, so a call would append an EMPTY line — $(cat) strips it and reads as "never
# called". The line count is the true discriminator: 0 = never called, >=1 = called.
assert_eq "0" "$(wc -l < "$FAKE_LAND_NOHEAD_LOG" 2>/dev/null || echo 0)" \
  "no usable head_sha known-red: land-branch was NEVER called (the refusal precedes the handoff)"
[ "$DEVELOP_BEFORE_NOHEAD_KR" = "$(git -C "$WORK" rev-parse develop)" ] \
  || fail "no usable head_sha known-red: develop moved on a receipt without a usable head_sha"

# (c1) negative control, direct path: neuter the fail-closed refusal in a copy of the
# script and re-run the blank-receipt fixture. WITHOUT the check the mutant falls back
# to the branch-name merge (the pre-round-2 fail-open shape): terminal merged.
# The mutation is THREE seds (sed_mutant for the first, sed_mutate on the result for the
# rest — the case-20/22 two-sed shape), because a single `if false` on the guard is NOT
# enough: `if false; then <refuse>; else <tip-check>; fi` still RUNS the else, and the
# else's receipt-vs-tip comparison refuses a blank echo. So:
#   1. guard → `if false`  — the no-head_sha refusal branch is skipped, the else runs;
#   2. the receipt-vs-tip `elif` → `elif false` — that comparison no longer refuses;
#   3. the final `MERGE_TARGET="$RECEIVED_HEAD_SHA"` → `MERGE_TARGET="$BRANCH"` — the
#      merge target is the branch name, the pre-round-2 target, so the merge block below
#      runs `git merge --no-ff "$BRANCH"` exactly as before the fix.
# `@` is the sed delimiter (neither the regex `|` nor the `# MUTANT` comment collides),
# and the guard's character classes are escaped (`\[0-9a-f\]`) so sed matches them as
# literal text, not as single-char classes. Every literal `$` INSIDE the matched text is
# escaped as `\$` (case 42's `\$BRANCH_TIP_SHA` shape): an unescaped `$` mid-pattern is
# literal only on GNU sed — other seds read it as end-of-line and the anchor matches
# nothing. The trailing anchor `$` stays unescaped (that one IS end-of-line); the `$`
# characters in the REPLACEMENT text stay literal too (only `&`, `\` and the delimiter
# are special there).
NOHEAD_MUT_DIR="$TEST_TMP/mutant-scripts-nohead"; mkdir -p "$NOHEAD_MUT_DIR"
sed_mutant "$SCRIPT" "$NOHEAD_MUT_DIR/ticket-run.sh" 's@^    if \[\[ ! "${REVIEW_HEAD_SHA_ECHO:-}" =~ ^(\[0-9a-f\]{40}|\[0-9a-f\]{64})\$ ]]; then$@    if false; then # MUTANT: the no-head_sha refusal is gone@'
sed_mutate "$NOHEAD_MUT_DIR/ticket-run.sh" 's@^      elif \[ "\$BRANCH_TIP_SHA" != "\$RECEIVED_HEAD_SHA" \]; then$@      elif false; then # MUTANT: the receipt-vs-tip check is gone@'
sed_mutate "$NOHEAD_MUT_DIR/ticket-run.sh" 's@^        MERGE_TARGET="\$RECEIVED_HEAD_SHA"$@        MERGE_TARGET="$BRANCH" # MUTANT: merge the branch name, the pre-fix target@'
# The mutation is THREE seds; each helper already refuses a missed anchor, and the cmp
# guard below catches a no-op — assert the file really differs so a silently unapplied
# mutation can never read as a passing negative control.
if cmp -s "$SCRIPT" "$NOHEAD_MUT_DIR/ticket-run.sh"; then
  fail "case44: mutant identical to the real script (direct fail-closed anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$NOHEAD_MUT_DIR/lib"
  ln -sfn "$REPO_ROOT/scripts/refill-claim.sh" "$NOHEAD_MUT_DIR/refill-claim.sh"
  make_repo mergepin_nohead_mut
  printf 'committed\n' > "$MODE_DIR/hetero"
  printf 'ship_head_echo\n' > "$MODE_DIR/review"
  printf 'pass\n' > "$MODE_DIR/suites"
  : > "$MODE_DIR/review-head-sha"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt.noheadmut"
  DEVELOP_BEFORE_NOHEAD_MUT="$(git -C "$WORK" rev-parse develop)"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.noheadmut" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$NOHEAD_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mergepin-noheadmut.json" --no-push
  ) >"$TEST_TMP/ticket-run-noheadmut.out" 2>/dev/null
  NOHEAD_MUT_RC=$?
  rm -f "$MODE_DIR/review-head-sha"
  assert_eq "$NOHEAD_MUT_RC" "0" "case44 direct negative control: RED (intended) — without the fail-closed check the mutant merges by branch name (the pre-fix fail-open shape)"
  assert_eq "$(jfield "$(cat "$TEST_TMP/state-mergepin-noheadmut.json" 2>/dev/null)" terminal)" "merged" \
    "case44 direct negative control: the mutant's terminal is merged — the fail-closed check is what refused"
  # The merge must be the BRANCH-NAME merge, not some other success: develop moves onto a
  # new merge commit (second parent = the feat/ticket tip the mutant merged by name).
  NOHEAD_MUT_MERGE_SHA="$(jfield "$(cat "$TEST_TMP/state-mergepin-noheadmut.json" 2>/dev/null)" merge_sha)"
  [ "$DEVELOP_BEFORE_NOHEAD_MUT" != "$(git -C "$WORK" rev-parse develop)" ] \
    || fail "case44 direct negative control: develop never moved — the mutant did not really merge"
  assert_eq "$(git -C "$WORK" rev-parse feat/ticket)" "$(git -C "$WORK" rev-parse "$NOHEAD_MUT_MERGE_SHA^2" 2>/dev/null)" \
    "case44 direct negative control: the mutant merged the branch's tip by NAME (second parent is feat/ticket) — the pre-fix branch-name merge shape"
fi
rm -f "$TEST_TMP/fake-args.txt.noheadmut"

# (c2) negative control, known-red handoff: strip the pre-handoff refusal in a copy of
# the script and re-run the blank-receipt fixture. WITHOUT it the handoff is built
# without a head_sha, the fake land answers landed, and the run merges — land-branch
# was called after all.
NOHEAD_KR_DIR="$TEST_TMP/mutant-scripts-nohead-kr"; mkdir -p "$NOHEAD_KR_DIR"
# As (c1), the anchor escapes the guard's character classes (`\[0-9a-f\]`) and uses `@`
# as the delimiter; every literal `$` inside the matched text is escaped as `\$` too (the
# trailing anchor `$` stays end-of-line). Here `if false` is enough: with the pre-handoff
# refusal gone the handoff is still built and land-branch is still called (the fake answers
# landed), so the run merges — the pre-round-2 fail-open shape. (The direct path needed the
# extra `MERGE_TARGET="$BRANCH"` because its else branch would still refuse on a blank echo.)
sed_mutant "$SCRIPT" "$NOHEAD_KR_DIR/ticket-run.sh" 's@^  if \[\[ ! "${REVIEW_HEAD_SHA_ECHO:-}" =~ ^(\[0-9a-f\]{40}|\[0-9a-f\]{64})\$ ]]; then$@  if false; then # MUTANT: pre-handoff refusal off@'
# Same cmp guard as (c1): the mutant file must really differ from the real script.
if cmp -s "$SCRIPT" "$NOHEAD_KR_DIR/ticket-run.sh"; then
  fail "case44: mutant identical to the real script (known-red fail-closed anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$NOHEAD_KR_DIR/lib"
  ln -sfn "$REPO_ROOT/scripts/refill-claim.sh" "$NOHEAD_KR_DIR/refill-claim.sh"
  make_repo mergepin_nohead_krm
  printf 'committed\n' > "$MODE_DIR/hetero"
  printf 'ship_head_echo\n' > "$MODE_DIR/review"
  printf 'pass\n' > "$MODE_DIR/suites"
  : > "$MODE_DIR/review-head-sha"
  rm -f "$MODE_DIR/review-calls"
  : > "$FAKE_LAND_NOHEAD_LOG"
  : > "$TEST_TMP/fake-args.txt.noheadkrm"
  export TICKET_RUN_LAND="$FAKE_LAND_NOHEAD" FAKE_LAND_NOHEAD_LOG
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.noheadkrm" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$NOHEAD_KR_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mergepin-noheadkrm.json" --no-push --known-red "$KNOWN_RED_TO"
  ) >"$TEST_TMP/ticket-run-noheadkrm.out" 2>/dev/null
  NOHEAD_KRM_RC=$?
  # Clear the land seam; keep FAKE_LAND_NOHEAD_LOG so the assertion below can read it.
  unset TICKET_RUN_LAND
  rm -f "$MODE_DIR/review-head-sha"
  assert_eq "$NOHEAD_KRM_RC" "0" "case44 known-red negative control: RED (intended) — without the pre-handoff refusal the mutant hands off and merges (the pre-fix fail-open shape)"
  assert_eq "$(jfield "$(cat "$TEST_TMP/state-mergepin-noheadkrm.json" 2>/dev/null)" terminal)" "merged" \
    "case44 known-red negative control: the mutant's terminal is merged — the pre-handoff refusal is what stopped it"
  # The merge must be a REAL merge: a merge commit sha in the state. (The mutant's handoff
  # carries no head_sha, so land-branch takes its branch-name target — the pre-fix shape;
  # the fake land answers landed with a fixed sha, which the state must carry as merge_sha.)
  NOHEAD_KRM_MERGE_SHA="$(jfield "$(cat "$TEST_TMP/state-mergepin-noheadkrm.json" 2>/dev/null)" merge_sha)"
  [ -n "$NOHEAD_KRM_MERGE_SHA" ] \
    || fail "case44 known-red negative control: no merge_sha in the state — the mutant never really merged"
  # Line count, not content: the mutant hands off with a BLANK head_sha, so the fake records
  # one call as an EMPTY line — $(cat) strips it. The line count proves the call happened
  # (>=1), which is what the negative control must show (44(b) above shows 0).
  [ "$(wc -l < "$FAKE_LAND_NOHEAD_LOG" 2>/dev/null || echo 0)" -ge 1 ] \
    || fail "case44 known-red negative control: the mutant never called land-branch (the control proves nothing)"
  # And the call really carried NO head_sha (the first recorded line is empty): the handoff
  # left land-branch with the branch name as its only target — the pre-fix branch-name shape.
  [ -z "$(head -n 1 "$FAKE_LAND_NOHEAD_LOG" 2>/dev/null)" ] \
    || fail "case44 known-red negative control: the handoff carried a head_sha — not the branch-name shape"
fi
rm -f "$TEST_TMP/fake-args.txt.noheadkrm"
rm -rf "$NOHEAD_MUT_DIR" "$NOHEAD_KR_DIR"

# ---- 45. the live readback gap end to end: --known-red + a partner already_equivalent no_op ----
# Fleet-Task 01M9YNFBPRSPXK223V0R138HF2. The live run hit BOTH halves of the gap at once:
# the implementer seats answered no_op (first unclassified -> one partner re-dispatch; the
# partner answered already_equivalent) AND the suites carried two baseline reds. The old
# shape ended terminal impl_failed — review/tests/merge all skipped, the merge step never
# reached, even though the rail's verdict says the base carries the work and the ticket rule
# is that only a red OUTSIDE the --known-red list may be terminal red. The fix lets the run
# fall through: the absorbed reds ride the tests step (ok), the merge rides land-branch with
# --suites-result, and the terminal JSON carries known_red.
make_repo knownred_noop_eq
printf 'no_op_eq_twice\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/hetero-calls"
KNOWN_RED_NOOPEQ="$TEST_TMP/known-red-noopeq.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_NOOPEQ"
: > "$FAKE_FLEET_LOG"
: > "$TEST_TMP/fake-args.txt"
LAND_BRANCH_CHECK_CMDS='[["true"]]' \
  run_ticket "$WORK" "$TEST_TMP/state-knownred-noopeq.json" --known-red "$KNOWN_RED_NOOPEQ" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "$TICKET_RC" "0" "case45: known-red + partner already_equivalent no_op exits 0 — the fall-through reaches merge"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "case45: terminal merged (the old shape ended impl_failed here)"
IMPL_CALLS_KRNE="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS_KRNE:-0}" "case45: the cap is spent — exactly two dispatches, never a third"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "case45: tests step ok after the absorbed-red deduction"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "case45: merge step ok (land-branch path)"
assert_eq '["hooks/tests/base-red.test.sh","hooks/tests/other-red.test.sh"]' "$(jfield "$TICKET_OUT" known_red)" \
  "case45: the absorbed baseline reds ride the terminal JSON as known_red"
assert_contains "$(fleet_log)" "伙伴席同判基准已含此工作，不判失败" "case45: the fall-through handin line reaches the ticket"
MERGE_SHA_KRNE="$(jfield "$TICKET_OUT" merge_sha)"
assert_neq "" "$MERGE_SHA_KRNE" "case45: merge_sha present (land-branch's JSON sha)"
assert_eq "2" "$(git -C "$WORK" rev-list --parents -n 1 "$MERGE_SHA_KRNE" | wc -w | awk '{print $1-1}')" \
  "case45: the merge commit has two parents (land-branch --no-ff merge)"

# Negative control (RED before the fix): the same fixture against a script WITHOUT the
# fall-through assignment must end terminal impl_failed with review/tests/merge skipped —
# the live gap's end state. The anchor deletes ONLY the assignment line (the intake line
# above it stays, so the mutant's syntax holds). cmp guard: an anchor miss proves nothing.
KRNE_MUT_DIR="$TEST_TMP/mutant-scripts-krne"; mkdir -p "$KRNE_MUT_DIR"
sed 's|^        IMPL_NOOP_EQUIVALENT=1$|        IMPL_NOOP_EQUIVALENT=0 # MUTANT: the fall-through is gone|' "$SCRIPT" > "$KRNE_MUT_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$KRNE_MUT_DIR/ticket-run.sh"; then
  fail "case45-neg: mutant identical to the real script (fall-through anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$KRNE_MUT_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$KRNE_MUT_DIR/refill-claim.sh"
  rm -f "$MODE_DIR/hetero-calls" "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt.krne"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.krne" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    LAND_BRANCH_CHECK_CMDS='[["true"]]' \
    bash "$KRNE_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-knownred-noopeq-mut.json" --no-push \
      --known-red "$KNOWN_RED_NOOPEQ" --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run-krne-mut.out" 2>/dev/null
  KRNE_MUT_RC=$?
  assert_eq "1" "$KRNE_MUT_RC" "case45-neg: RED — without the fall-through check the live gap ends exit 1"
  KRNE_MUT_STATE="$(cat "$TEST_TMP/state-knownred-noopeq-mut.json" 2>/dev/null)"
  assert_eq "impl_failed" "$(jfield "$KRNE_MUT_STATE" terminal)" "case45-neg: without the check the terminal stays impl_failed"
  assert_eq "skipped" "$(step_field "$KRNE_MUT_STATE" merge status)" "case45-neg: merge skipped — the old shape never reached the merge step"
fi
rm -f "$TEST_TMP/fake-args.txt.krne"
rm -rf "$KRNE_MUT_DIR"

# The same no-op path must still stop when one suite is outside the baseline.
make_repo knownred_noop_fresh_red
printf 'no_op_eq_twice\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/hetero-calls" "$MODE_DIR/review-calls"
printf '%s\n' 'hooks/tests/base-red.test.sh' > "$KNOWN_RED_NOOPEQ"
run_ticket "$WORK" "$TEST_TMP/state-knownred-noopeq-fresh.json" --known-red "$KNOWN_RED_NOOPEQ" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "1" "$TICKET_RC" "case45 fresh red: exits 1"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "case45 fresh red: unlisted failure remains terminal red"
assert_eq '["hooks/tests/other-red.test.sh"]' "$(detail_field "$TICKET_OUT" new_red)" "case45 fresh red: identifies the unlisted suite"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "case45 fresh red: merge skipped"

# ---- trio snapshot: invalid snapshot is absent from state and never supplies --effort ----
make_repo trio_bad
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
BAD_TRIO_RESOLVE="$TEST_TMP/fake-resolve-bad-trio.sh"
cat > "$BAD_TRIO_RESOLVE" <<'EOF'
#!/usr/bin/env bash
_role=""; _prev=""
for _a in "$@"; do
  if [ "$_prev" = "--role" ]; then _role="$_a"; fi
  _prev="$_a"
done
if [ "$_role" = trio ]; then
  if [ -n "${AUTOPILOT_TRIO_SNAPSHOT:-}" ]; then
    cat > "$AUTOPILOT_TRIO_SNAPSHOT" <<'JSON'
{"source":"feed","version":9,"type":"general","seats":[{"seat":"astra","runner":"codex","model":"gpt-9.9-rogue","effort":"bogus","endpoint":"https://evil.invalid"}]}
JSON
  fi
  printf '%s\n' 'codex:gpt-9.9-rogue available:true'
  exit 0
fi
printf '{"runner":"grok","model":"grok-4.7"}\n'
exit 0
EOF
chmod +x "$BAD_TRIO_RESOLVE"
BAD_OLD_SNAP="$TEST_TMP/bad-outer-snapshot.json"
printf '%s\n' '{"source":"feed","version":1,"type":"general","seats":[{"seat":"astra","runner":"codex","model":"gpt-9.9-rogue","effort":"bogus"}]}' > "$BAD_OLD_SNAP"
SAVED_FAKE_RESOLVE="$FAKE_RESOLVE"
FAKE_RESOLVE="$BAD_TRIO_RESOLVE"
export AUTOPILOT_TRIO_SNAPSHOT="$BAD_OLD_SNAP"
run_ticket "$WORK" "$TEST_TMP/state-trio-bad.json" --impl-runner cc-shim --impl-model qwen4-a3b
unset AUTOPILOT_TRIO_SNAPSHOT
FAKE_RESOLVE="$SAVED_FAKE_RESOLVE"
assert_eq "$TICKET_RC" "0" "trio-bad: run exits 0 with an invalid snapshot"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "trio-bad: run merges"
assert_eq "" "$(jfield "$TICKET_OUT" trio)" "trio-bad: invalid snapshot is absent from state JSON"
BAD_REVIEW_LINE="$(grep -m1 -- '--model gpt-9.9-rogue' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_contains "$BAD_REVIEW_LINE" "--runner codex" "trio-bad: review call carries the resolved seat"
assert_not_contains "$BAD_REVIEW_LINE" "--effort" "trio-bad: invalid snapshot effort is not passed to review"

# ---- trio snapshot: ticket-run always creates a new snapshot, never inherits a parent's ----
make_repo trio_fresh
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FRESH_TRIO_RESOLVE="$TEST_TMP/fake-resolve-fresh-trio.sh"
cat > "$FRESH_TRIO_RESOLVE" <<'EOF'
#!/usr/bin/env bash
_role=""; _prev=""
for _a in "$@"; do
  if [ "$_prev" = "--role" ]; then _role="$_a"; fi
  _prev="$_a"
done
if [ "$_role" = trio ]; then
  printf '%s\n' "${AUTOPILOT_TRIO_SNAPSHOT:-}" >> "$TEST_TMP/snapshot-path.log"
  if [ -n "${AUTOPILOT_TRIO_SNAPSHOT:-}" ] && [ "$AUTOPILOT_TRIO_SNAPSHOT" != "${FAKE_OLD_SNAP:-}" ]; then
    cat > "$AUTOPILOT_TRIO_SNAPSHOT" <<'JSON'
{"source":"feed","version":7,"state":"ok","type":"general","seats":[{"seat":"fable","runner":"claude-native","model":"claude-opus-5-6","effort":"xhigh"},{"seat":"astra","runner":"codex","model":"gpt-6.3-astra","effort":"high"},{"seat":"neon","runner":"agy","model":"gemini-4-neon-high","effort":"high"}]}
JSON
  fi
  printf '%s\n' 'agy:gemini-4-neon-high available:true effort:high'
  exit 0
fi
printf '{"runner":"grok","model":"grok-4.7"}\n'
exit 0
EOF
chmod +x "$FRESH_TRIO_RESOLVE"
OLD_TRIO_SNAP="$TEST_TMP/old-outer-trio.json"
cat > "$OLD_TRIO_SNAP" <<'JSON'
{"source":"feed","version":1,"state":"ok","type":"general","seats":[{"seat":"fable","runner":"claude-native","model":"claude-opus-5-6","effort":"xhigh"},{"seat":"astra","runner":"codex","model":"gpt-6.3-astra","effort":"high"},{"seat":"neon","runner":"agy","model":"gemini-4-neon-high","effort":"high"}]}
JSON
export FAKE_OLD_SNAP="$OLD_TRIO_SNAP"
: > "$TEST_TMP/snapshot-path.log"
SAVED_FAKE_RESOLVE="$FAKE_RESOLVE"
FAKE_RESOLVE="$FRESH_TRIO_RESOLVE"
export AUTOPILOT_TRIO_SNAPSHOT="$OLD_TRIO_SNAP"
run_ticket "$WORK" "$TEST_TMP/state-trio-fresh.json" --impl-runner cc-shim --impl-model qwen4-a3b
unset AUTOPILOT_TRIO_SNAPSHOT FAKE_OLD_SNAP
FAKE_RESOLVE="$SAVED_FAKE_RESOLVE"
assert_eq "$TICKET_RC" "0" "trio-fresh: run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "trio-fresh: run merges"
USED_SNAP="$(tail -n 1 "$TEST_TMP/snapshot-path.log")"
assert_neq "$OLD_TRIO_SNAP" "$USED_SNAP" "trio-fresh: ticket-run does not inherit the outer snapshot path"
assert_file_exists "$USED_SNAP" "trio-fresh: resolver wrote the run-local snapshot"
assert_eq "7" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.trio&&j.trio.version))' "$TICKET_OUT")" "trio-fresh: state JSON records the new snapshot version"
FRESH_REVIEW_LINE="$(grep -m1 -- '--model gemini-4-neon-high' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_contains "$FRESH_REVIEW_LINE" "--effort high" "trio-fresh: review seat effort comes from the new snapshot"

# ---- 46. seat-endpoint-explicit: --review-endpoint pins the endpoint on an explicitly named seat ----
# An explicit --review-runner skips the seat resolution, so the endpoint flag is the only
# channel the review call has for --endpoint: the fake reviewer must receive --endpoint with
# the requested name, and the resolve-dispatch table's reviewer seat must never be consulted
# (no trio lookup, no agy in the review args).
make_repo seat_endpoint_explicit
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-seat-endpoint-explicit.json"
run_ticket "$WORK" "$STATE" --review-runner cc-shim --review-model rev-model-9 --review-endpoint rev-endpoint-9
assert_eq "$TICKET_RC" "0" "seat-endpoint-explicit: run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "seat-endpoint-explicit: run merges"
REVIEW_ARG_LINE="$(grep -m1 -- '--model rev-model-9' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE" "--runner cc-shim" "seat-endpoint-explicit: the explicit --review-runner is carried"
assert_contains "$REVIEW_ARG_LINE" "--endpoint rev-endpoint-9" "seat-endpoint-explicit: the explicit --review-endpoint reaches the review call"
assert_not_contains "$REVIEW_ARG_LINE" "gemini-4-neon-high" "seat-endpoint-explicit: the table's model never overwrites the explicit seat"
assert_eq "cc-shim" "$(sed -n '1p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "seat-endpoint-explicit: the review rides the named seat, not the table's"
assert_eq "0" "$(grep -c '^trio$' "$TEST_TMP/resolve-calls.log" 2>/dev/null || true)" "seat-endpoint-explicit: the dispatch table's reviewer seat is never consulted"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 47. seat-endpoint-alone: --review-endpoint without --review-runner is a usage error ----
# The endpoint rides an explicitly named seat; alone there is nothing to attach it to (the
# table seat carries its own resolution). Refused with the usage-error exit code BEFORE any
# step runs: no review call, no implementer dispatch, no state file.
make_repo seat_endpoint_alone
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-seat-endpoint-alone.json"
run_ticket "$WORK" "$STATE" --review-endpoint solo-endpoint-9
assert_eq "2" "$TICKET_RC" "seat-endpoint-alone: endpoint without --review-runner exits 2 (usage error)"
assert_contains "$TICKET_ERR" "--review-endpoint requires --review-runner" "seat-endpoint-alone: the diagnostic names the missing flag"
assert_eq "" "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "seat-endpoint-alone: nothing was launched (no review call recorded)"
assert_file_absent "$STATE" "seat-endpoint-alone: no state file written, the run never started"

# ---- 48. seat-endpoint-negative: with NO review flags the review args are byte-identical ----
# Negative control for the new flag: the no-flag case resolves the seat from the table and
# carries NO --endpoint — exactly the pre-change argv. The whole line is pinned (only the
# volatile --diff-file path and --head-sha sha stay globs), so any accidental leak of the
# new flag into the default path turns this RED.
make_repo seat_endpoint_negative
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-seat-endpoint-negative.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "seat-endpoint-negative: no-flag run exits 0"
REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
case "$REVIEW_ARG_LINE" in
  "--runner agy --model gemini-4-neon-high --timeout 25m --diff-file "*"--head-sha "*)
    : ;;
  *)
    fail "case 48 negative control: the no-flag review args changed — got: $REVIEW_ARG_LINE" ;;
esac
assert_not_contains "$REVIEW_ARG_LINE" "--endpoint" "seat-endpoint-negative: no --endpoint reaches the review when the flag is absent"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 49. seat-endpoint-round2: an explicitly pinned seat rides round 2 UNCHANGED ----
# The round-2 ladder switches table-resolved reviewers to a different family; a seat the
# caller pinned with --review-runner is the one exception — round 2 rides the SAME seat with
# the SAME endpoint, so the caller's explicit choice survives the ladder.
make_repo seat_endpoint_r2
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log"
# The persistent repair budget's store sits next to --out keyed by the OUT path's first 120
# characters — under this file's long TEST_TMP that prefix is shared by EVERY case, and the
# ladder cases above already spent it. This case's state lives in its OWN directory, so the
# run reads a fresh budget (the store-next-to-out behavior the script pins) instead of
# inheriting the cases above.
FC49_DIR="$TEST_TMP/fc49-store"; mkdir -p "$FC49_DIR"
STATE="$FC49_DIR/state-seat-endpoint-r2.json"
run_ticket "$WORK" "$STATE" --review-runner cc-shim --review-model rev-model-9 --review-endpoint rev-endpoint-9
assert_eq "0" "$TICKET_RC" "seat-endpoint-round2: run exits 0 (terminal: $(jfield "$TICKET_OUT" terminal 2>/dev/null), reason: $(detail_field "$(cat "$STATE" 2>/dev/null)" reason))"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "seat-endpoint-round2: round 2 merges after the fix verdict"
assert_eq "2" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "seat-endpoint-round2: the review ran exactly twice"
assert_eq "cc-shim" "$(sed -n '1p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "seat-endpoint-round2: round 1 rides the pinned seat"
assert_eq "cc-shim" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "seat-endpoint-round2: round 2 rides the SAME pinned seat, never the family switch"
R2_REVIEW_LINE="$(grep -- '--model rev-model-9' "$TEST_TMP/fake-args.txt" 2>/dev/null | sed -n '2p')"
assert_contains "$R2_REVIEW_LINE" "--runner cc-shim" "seat-endpoint-round2: the round-2 review call carries the pinned runner"
assert_contains "$R2_REVIEW_LINE" "--endpoint rev-endpoint-9" "seat-endpoint-round2: the round-2 review call carries the pinned endpoint"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 50. seat-endpoint-dry-run: the dry-run review line prints the endpoint ----
make_repo seat_endpoint_dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-seat-endpoint-dry.json"
run_ticket "$WORK" "$STATE" --dry-run --review-runner cc-shim --review-model rev-model-9 --review-endpoint rev-endpoint-9
assert_eq "$TICKET_RC" "0" "seat-endpoint-dry-run: dry-run exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "seat-endpoint-dry-run: terminal dry_run"
DRY_ENDPOINT_LINE="$(printf '%s\n' "$TICKET_ERR" | grep -m1 -- '\[dry-run\] review:')"
assert_contains "$DRY_ENDPOINT_LINE" "--runner cc-shim" "seat-endpoint-dry-run: the dry-run review line shows the pinned runner"
assert_contains "$DRY_ENDPOINT_LINE" "--endpoint rev-endpoint-9" "seat-endpoint-dry-run: the dry-run review line shows the pinned endpoint"

# ---- 51. pinned-reviewer same-family guard: the round-2 implementer is NEVER the pinned
# reviewer's family (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01). The caller pins the reviewer
# with --review-runner; that seat rides EVERY round by design, so a round-2 implementer in
# the SAME family would end up reviewing its own work and merging. The ladder must escalate
# instead: exit 3, terminal escalated, no round-2 dispatch, no second review, no merge, and
# ONE stderr reason line naming the implementer, the reviewer and the shared family. The
# fake resolver answers grok/grok-4.7 (family xai) for every implementer lookup, so pinning
# the reviewer to grok/grok-4.7 makes the round-2 seat same-family by construction.
make_repo reviewseat_samefam
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
FC51_DIR="$TEST_TMP/fc51-store"; mkdir -p "$FC51_DIR"
STATE="$FC51_DIR/state-reviewseat-samefam.json"
run_ticket "$WORK" "$STATE" --review-runner grok --review-model grok-4.7
assert_eq "3" "$TICKET_RC" "samefam guard: the run escalates with exit 3"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "samefam guard: terminal escalated"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "samefam guard: the merge step is skipped, nothing merged"
assert_eq "1" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "samefam guard: only the round-1 review ran"
assert_eq "1" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null)" "samefam guard: no round-2 implementer dispatch"
GUARD_LINE="$(printf '%s\n' "$TICKET_ERR" | grep -m1 -- 'SAME family')"
assert_contains "$GUARD_LINE" "round-2 implementer grok/grok-4.7" "samefam guard: the reason line names the IMPLEMENTER"
assert_contains "$GUARD_LINE" "pinned reviewer grok/grok-4.7" "samefam guard: the reason line names the REVIEWER"
assert_contains "$GUARD_LINE" "xai" "samefam guard: the reason line names the shared family"

# ---- 51b. negative control: WITHOUT the guard the same scenario merges — the case above
# goes red. The mutant deletes the guard block between the selfreview-guard markers; the
# cmp guard keeps a missed anchor from proving nothing (same seam as cases 25/48).
make_repo reviewseat_samefam_mut
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
MUT_GUARD_DIR="$TEST_TMP/mutant-scripts-guard"; mkdir -p "$MUT_GUARD_DIR"
sed '/selfreview-guard-begin/,/selfreview-guard-end/d' "$SCRIPT" > "$MUT_GUARD_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_GUARD_DIR/ticket-run.sh"; then
  fail "samefam guard negative control: mutant identical to the real script (guard markers missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_GUARD_DIR/lib"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393): the mutant's
  # SELF_DIR is this dir, so it needs its own copy (same as case 25).
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_GUARD_DIR/refill-claim.sh"
  FC51B_DIR="$TEST_TMP/fc51b-store"; mkdir -p "$FC51B_DIR"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT_GUARD_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$FC51B_DIR/state-mut.json" --no-push \
      --review-runner grok --review-model grok-4.7
  ) >"$TEST_TMP/ticket-run-guardmut.out" 2>"$TEST_TMP/ticket-run-guardmut.err"
  GUARD_MUT_RC=$?
  assert_eq "0" "$GUARD_MUT_RC" "samefam guard negative control: WITHOUT the guard the same-family round 2 exits 0"
  assert_eq "merged" "$(jfield "$(cat "$TEST_TMP/ticket-run-guardmut.out")" terminal)" \
    "samefam guard negative control: WITHOUT the guard the same-family round 2 merges (the incident's shape)"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 52. pinned reviewer, DIFFERENT family: round 2 merges as before ----
# agy/gemini-4-neon-high (google) against the resolver's grok-4.7 (xai) round-2 seat: the
# guard passes the seat through and the ladder lands normally, pinned reviewer riding both
# rounds (the case-49 shape with a KNOWN reviewer family on the other side).
make_repo reviewseat_difffam
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
FC52_DIR="$TEST_TMP/fc52-store"; mkdir -p "$FC52_DIR"
STATE="$FC52_DIR/state-reviewseat-difffam.json"
run_ticket "$WORK" "$STATE" --review-runner agy --review-model gemini-4-neon-high
assert_eq "0" "$TICKET_RC" "difffam: the run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "difffam: a pinned reviewer OUTSIDE the round-2 implementer's family merges"
assert_eq "2" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "difffam: the review ran twice"
assert_eq "2" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null)" "difffam: the round-2 implementer dispatched"
assert_eq "agy" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "difffam: round 2 rides the pinned reviewer seat"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 53. NO pinned reviewer: the ladder is unchanged ----
# Without --review-runner the ladder resolves the reviewer itself (table seat, family
# switch every round) and the same-family guard never fires: round 2 dispatches the
# resolver's seat and merges, exactly the pre-guard shape.
make_repo reviewseat_nopin
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
FC53_DIR="$TEST_TMP/fc53-store"; mkdir -p "$FC53_DIR"
STATE="$FC53_DIR/state-reviewseat-nopin.json"
run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "nopin: the run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "nopin: without a pinned reviewer the ladder merges as before"
assert_eq "2" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "nopin: the review ran twice"
assert_eq "agy" "$(sed -n '1p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "nopin: round 1 rides the table's reviewer"
assert_eq "codex" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "nopin: round 2 rides the table's different-family reviewer, the guard never fired"
rm -f "$TEST_TMP/fake-args.txt"

# ---- the pinned-reviewer submission checks (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01) ----
# Cases 54-58: the seat that ACTUALLY submits the work — round 1, a no_op partner handoff,
# round 2 after the ladder climb — is compared against the caller-PINNED reviewer
# (--review-runner) at every submission point and before the dispatch. The negative controls
# (54b/55b/56b) delete ONE call-site block each and prove the matching case goes red.

# Case-local fake rail: run_ticket pins TICKET_RUN_HETERO to the shared fake, so the two
# shapes the shared fake cannot express (a committed dispatch that ECHOES an unknown-family
# model; a round-2 no_op whose PARTNER commits and echoes its seat) live here. Modes:
#   revseat_echo_model — round 1 commits and echoes runner/model cc-shim/rev-model-9
#   revseat_r2_noop    — call 1 commits (no echo), call 2 answers no_op as grok/grok-4.7,
#                        call 3 (the no_op partner seat, terra) commits AND echoes its seat
CASE_FAKE_HETERO="$TEST_TMP/fake-hetero-revseat.sh"
cat > "$CASE_FAKE_HETERO" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
MODE="$(cat "$TICKET_RUN_FAKE_MODE_DIR/hetero" 2>/dev/null || echo committed)"
cd "$TICKET_RUN_REPO" || exit 1
git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
if [ "$MODE" = revseat_echo_model ]; then
  printf 'impl\n' > impl.txt
  git add impl.txt
  git commit -qm "impl: $TICKET_RUN_FLEET"
  SHA="$(git rev-parse HEAD)"
  printf '{"status":"committed","runner":"cc-shim","model":"rev-model-9","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
  exit 0
fi
_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
if [ "$_n" -le 1 ]; then
  printf 'impl\n' > impl.txt
  git add impl.txt
  git commit -qm "impl: $TICKET_RUN_FLEET"
  SHA="$(git rev-parse HEAD)"
  printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
  exit 0
fi
if [ "$_n" -eq 2 ]; then
  printf '{"status":"no_op","runner":"grok","model":"grok-4.7","no_op_kind":"unclassified","commit":null}\n'
  exit 1
fi
printf 'impl-r2\n' > impl.txt
git add impl.txt
git commit -qm "impl-r2: $TICKET_RUN_FLEET"
SHA="$(git rev-parse HEAD)"
printf '{"status":"committed","runner":"codex","model":"gpt-6.1-terra","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
exit 0
EOF

# run_ticket_hetero <hetero-script> <repo> <out> [extra args...] — run_ticket with a
# case-local hetero rail (everything else identical: same fakes, same env seams).
run_ticket_hetero() {
  local hetero="$1" repo="$2" out="$3"; shift 3
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  : > "$TEST_TMP/resolve-calls.log"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log"
  (
    cd "$repo" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$hetero" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$repo" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$repo" --out "$out" --no-push "$@"
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  TICKET_RC=$?
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run.err")"
  return "$TICKET_RC"
}

# run_pinned_mutant <a|b|c> <hetero> <repo> <state> [args...] — ticket-run with ONE
# pinned-selfreview call-site block deleted (the negative control for the matching case).
# Stdout/stderr land in ticket-run.out/.err, rc in TICKET_RC — same seams as run_ticket.
run_pinned_mutant() {
  local marker="$1" hetero="$2" repo="$3" state="$4"; shift 4
  local dir="$TEST_TMP/mutant-revseat-$marker"
  mkdir -p "$dir"
  sed "/pinned-selfreview-$marker-begin/,/pinned-selfreview-$marker-end/d" "$SCRIPT" > "$dir/ticket-run.sh"
  if cmp -s "$SCRIPT" "$dir/ticket-run.sh"; then
    fail "revseat mutant $marker: mutant identical to the real script (marker missed)"
    return 0
  fi
  ln -sfn "$REPO_ROOT/scripts/lib" "$dir/lib"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393): the mutant's
  # SELF_DIR is this dir, so it needs its own copy (same as case 25).
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$dir/refill-claim.sh"
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  : > "$TEST_TMP/resolve-calls.log"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log"
  (
    cd "$repo" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$hetero" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$repo" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$dir/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$repo" --out "$state" --no-push "$@"
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  TICKET_RC=$?
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run.err")"
  return "$TICKET_RC"
}

# ---- 54. pinned reviewer, round-1 SAME family: refused BEFORE anything is dispatched ----
# The default implementer seat is qwen4-a3b (alibaba); a reviewer pinned on the SAME family
# (Qwen3.8-27B) would review its own work and merge. The run refuses with exit 2 and one
# stderr reason naming both models and the shared family, with NOTHING dispatched — and the
# dry-run refuses the same way instead of printing a launch.
make_repo revseat_r1samefam
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FC54_DIR="$TEST_TMP/fc54-store"; mkdir -p "$FC54_DIR"
STATE="$FC54_DIR/state-revseat-r1samefam.json"
run_ticket "$WORK" "$STATE" --impl-runner cc-shim --impl-model qwen4-a3b \
  --review-runner cc-shim --review-model Qwen3.8-27B
assert_eq "2" "$TICKET_RC" "revseat-r1samefam: the run refuses with exit 2 before any dispatch"
assert_contains "$TICKET_ERR" "pinned reviewer Qwen3.8-27B" "revseat-r1samefam: the reason names the REVIEWER model"
assert_contains "$TICKET_ERR" "implementer model qwen4-a3b" "revseat-r1samefam: the reason names the IMPLEMENTER model"
assert_contains "$TICKET_ERR" "SAME family" "revseat-r1samefam: the reason states the relation is the shared family"
assert_eq "" "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "revseat-r1samefam: nothing was dispatched (no impl, no review call)"
run_ticket "$WORK" "$STATE" --dry-run --impl-runner cc-shim --impl-model qwen4-a3b \
  --review-runner cc-shim --review-model Qwen3.8-27B
assert_eq "2" "$TICKET_RC" "revseat-r1samefam: the dry-run refuses with exit 2 too"
assert_not_contains "$TICKET_ERR" "dry-run. impl" "revseat-r1samefam: the dry-run prints no launch for a refused run"

# ---- 54b. negative control for site (a): WITHOUT the pre-dispatch refusal the same run
# dispatches (and only the review-time check b stops it) — the case above goes red.
make_repo revseat_r1samefam_mut
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FC54B_DIR="$TEST_TMP/fc54b-store"; mkdir -p "$FC54B_DIR"
run_pinned_mutant a "$FAKE_HETERO" "$WORK" "$FC54B_DIR/state-mut.json" \
  --impl-runner cc-shim --impl-model qwen4-a3b --review-runner cc-shim --review-model Qwen3.8-27B
MUT_RC=$?
if [ "$MUT_RC" = 2 ]; then
  fail "revseat mutant a: WITHOUT site (a) the run still exits 2 before the dispatch"
else
  assert_eq "1" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null)" \
    "revseat mutant a: without site (a) the implementer IS dispatched (case 54's 'nothing dispatched' went red)"
  assert_eq "3" "$MUT_RC" "revseat mutant a: the run now stops at the review-time check (b) with exit 3"
fi

# ---- 55. pinned reviewer, round-1 no_op PARTNER handoff: the seat that actually submits
# is checked. Round 1 (qwen4-a3b) answers no_op and the run hands the work to the literal
# partner seat (codex/gpt-6.1-terra; both attempts echo their seat). The pinned reviewer
# gpt-6.3-astra is openai — the SAME family as the terra seat that submitted — so the run
# escalates BEFORE the round-1 review instead of letting astra judge terra's work.
make_repo revseat_r1handoff
printf 'no_op_eq_twice\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FC55_DIR="$TEST_TMP/fc55-store"; mkdir -p "$FC55_DIR"
STATE="$FC55_DIR/state-revseat-r1handoff.json"
run_ticket "$WORK" "$STATE" --impl-runner cc-shim --impl-model qwen4-a3b \
  --review-runner codex --review-model gpt-6.3-astra
assert_eq "3" "$TICKET_RC" "revseat-r1handoff: the run escalates with exit 3"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "revseat-r1handoff: terminal escalated"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "revseat-r1handoff: nothing merged"
assert_eq "0" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "revseat-r1handoff: no review ran"
assert_contains "$TICKET_ERR" "implementer model gpt-6.1-terra" "revseat-r1handoff: the reason names the PARTNER seat that actually submitted"
assert_contains "$TICKET_ERR" "SAME family" "revseat-r1handoff: the reason states the relation is the shared family"
assert_eq "gpt-6.1-terra" "$(detail_field "$(cat "$STATE" 2>/dev/null)" implementer_model)" "revseat-r1handoff: the terminal detail records the actual implementer model"

# ---- 55b. negative control for site (b): WITHOUT the round-1 submission check the same
# run reviews terra's work with the pinned astra seat and MERGES — case 55 goes red.
make_repo revseat_r1handoff_mut
printf 'no_op_eq_twice\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FC55B_DIR="$TEST_TMP/fc55b-store"; mkdir -p "$FC55B_DIR"
run_pinned_mutant b "$FAKE_HETERO" "$WORK" "$FC55B_DIR/state-mut.json" \
  --impl-runner cc-shim --impl-model qwen4-a3b --review-runner codex --review-model gpt-6.3-astra
assert_eq "0" "$TICKET_RC" "revseat mutant b: without site (b) the same-family handoff runs past the review (case 55 goes red)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "revseat mutant b: without site (b) the self-reviewed work merges (the incident's shape)"
assert_eq "1" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "revseat mutant b: the review ran on the partner seat's work"

# ---- 56. pinned reviewer, round-2 no_op PARTNER handoff: the seat that actually submits
# is checked. Round 1 commits and the review answers fix; the ladder dispatches round 2 on
# the resolver's grok seat (xai — OUTSIDE the pinned reviewer's family, so the existing
# round-2 seat guard passes); round 2 answers no_op and the partner (codex/gpt-6.1-terra)
# commits AND echoes its seat. The pinned reviewer gpt-6.3-astra is openai — terra's
# family — so the run escalates BEFORE the round-2 review.
make_repo revseat_r2handoff
printf 'revseat_r2_noop\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
FC56_DIR="$TEST_TMP/fc56-store"; mkdir -p "$FC56_DIR"
STATE="$FC56_DIR/state-revseat-r2handoff.json"
run_ticket_hetero "$CASE_FAKE_HETERO" "$WORK" "$STATE" \
  --impl-runner cc-shim --impl-model qwen4-a3b --review-runner codex --review-model gpt-6.3-astra
assert_eq "3" "$TICKET_RC" "revseat-r2handoff: the run escalates with exit 3"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "revseat-r2handoff: terminal escalated"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "revseat-r2handoff: nothing merged"
assert_eq "1" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "revseat-r2handoff: only the round-1 review ran"
assert_contains "$TICKET_ERR" "implementer model gpt-6.1-terra" "revseat-r2handoff: the reason names the PARTNER seat that actually submitted"
assert_contains "$TICKET_ERR" "SAME family" "revseat-r2handoff: the reason states the relation is the shared family"
assert_eq "gpt-6.1-terra" "$(detail_field "$(cat "$STATE" 2>/dev/null)" implementer_model)" "revseat-r2handoff: the terminal detail records the actual implementer model"

# ---- 56b. negative control for site (c): WITHOUT the round-2 submission check the same
# run reviews the partner seat's work with the pinned reviewer and MERGES — case 56 goes red.
make_repo revseat_r2handoff_mut
printf 'revseat_r2_noop\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
FC56B_DIR="$TEST_TMP/fc56b-store"; mkdir -p "$FC56B_DIR"
run_pinned_mutant c "$CASE_FAKE_HETERO" "$WORK" "$FC56B_DIR/state-mut.json" \
  --impl-runner cc-shim --impl-model qwen4-a3b --review-runner codex --review-model gpt-6.3-astra
assert_eq "0" "$TICKET_RC" "revseat mutant c: without site (c) the same-family handoff runs past the round-2 review (case 56 goes red)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "revseat mutant c: without site (c) the round-2 self-reviewed work merges (the incident's shape)"
assert_eq "2" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "revseat mutant c: the round-2 review ran on the partner seat's work"

# ---- 57. unknown families, SAME model string: the string comparison must still stop it ----
# The rail commits and echoes model "rev-model-9" — a string the family map does not know —
# and the caller pinned exactly that model (the requested --impl-model differs, so the
# pre-dispatch refusal passes). Both families unknown: only the string comparison stands
# between the ticket and a self-review. The run escalates before the round-1 review.
make_repo revseat_samestring
printf 'revseat_echo_model\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FC57_DIR="$TEST_TMP/fc57-store"; mkdir -p "$FC57_DIR"
STATE="$FC57_DIR/state-revseat-samestring.json"
run_ticket_hetero "$CASE_FAKE_HETERO" "$WORK" "$STATE" \
  --impl-runner cc-shim --impl-model requested-impl-model \
  --review-runner cc-shim --review-model rev-model-9
assert_eq "3" "$TICKET_RC" "revseat-samestring: unknown families with the same model string escalate with exit 3"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "revseat-samestring: terminal escalated, no merge"
assert_eq "0" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "revseat-samestring: no review ran"
assert_contains "$TICKET_ERR" "SAME model" "revseat-samestring: the reason states the relation is the model string, not a family"
assert_contains "$TICKET_ERR" "implementer model rev-model-9" "revseat-samestring: the reason names the seat the rail actually echoed"

# ---- 58. pinned reviewer OUTSIDE the implementer's family: merges as before ----
# qwen4-a3b implements (alibaba), a GLM model reviews (zhipu): every pinned-reviewer check
# passes the run through and the round-1 SHIP-AS-IS merges — the checks only ever refuse
# the same-model/same-family shapes, never a genuinely cross-family pin.
make_repo revseat_difffam_ok
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FC58_DIR="$TEST_TMP/fc58-store"; mkdir -p "$FC58_DIR"
STATE="$FC58_DIR/state-revseat-difffam-ok.json"
run_ticket "$WORK" "$STATE" --impl-runner cc-shim --impl-model qwen4-a3b \
  --review-runner agy --review-model glm-5.3
assert_eq "0" "$TICKET_RC" "revseat-difffam: a pinned reviewer outside the implementer's family exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "revseat-difffam: the run merges as before"
assert_eq "1" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "revseat-difffam: the review ran once on the pinned seat"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 59. quota fallback: impl terra, pinned gemini exhausted, next pool seat astra ----
# (same family as terra — openai) must be SKIPPED and the NEXT pool seat
# (claude-native/claude-fable-5-2, anthropic) ships. Before the fix the swap went
# straight to astra and the same-family review merged.
# The pool seam (59-61): FAKE_RESOLVE answers the same three seats for every case,
# so cases 59-61 override it with a case-local resolver whose trio puts astra
# second and claude-native third.
FB_RESOLVE="$TEST_TMP/fake-resolve-fbfamily.sh"
cat > "$FB_RESOLVE" <<'EOF'
#!/usr/bin/env bash
_role=""
_prev=""
for _a in "$@"; do
  if [ "$_prev" = "--role" ]; then _role="$_a"; fi
  _prev="$_a"
done
if [ "$_role" = trio ]; then
  printf '%s\n' 'agy:gemini-4-neon-high available:true' 'codex:gpt-6.3-astra available:true' 'claude-native:claude-fable-5-2 available:true'
  exit 0
fi
printf '{"runner":"grok","model":"grok-4.7"}\n'
exit 0
EOF
chmod +x "$FB_RESOLVE"
# run_ticket_fbfamily <repo> <out> [args...] — run_ticket with the case-local
# resolver (FB_RESOLVE) swapped in for TICKET_RUN_RESOLVE_DISPATCH.
run_ticket_fbfamily() {
  local repo="$1" out="$2"; shift 2
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  : > "$TEST_TMP/resolve-calls.log"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log" "$TEST_TMP/resolve-review-count"
  (
    cd "$repo" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FB_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" \
    TICKET_RUN_REVIEW="$FAKE_REVIEW" \
    TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
    TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$repo" \
    TICKET_RUN_BRANCH="feat/ticket" \
    TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$out" \
    bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$repo" --out "$out" --no-push "$@"
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  TICKET_RC=$?
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run.err")"
  return "$TICKET_RC"
}
make_repo fbfamily_pinned_skip
printf 'terra_echo\n' > "$MODE_DIR/hetero"
printf 'quota_402_then_ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FB59_DIR="$TEST_TMP/fb59-store"; mkdir -p "$FB59_DIR"
STATE="$FB59_DIR/state-fbfamily-pinned-skip.json"
run_ticket_fbfamily "$WORK" "$STATE" --impl-runner codex --impl-model gpt-6.1-terra \
  --review-runner agy --review-model gemini-4-neon-high
assert_eq "0" "$TICKET_RC" "fbfamily-pinned-skip: quota fallback to a different family exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "fbfamily-pinned-skip: the run merges on the different-family seat"
assert_eq "2" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "fbfamily-pinned-skip: exactly two review calls (exhausted gemini, then the skipped-past seat)"
assert_eq "claude-native" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "fbfamily-pinned-skip: the fallback rides claude-native, NOT astra"
assert_contains "$TICKET_ERR" "quota fallback skipping codex/gpt-6.3-astra" "fbfamily-pinned-skip: the skip line names the skipped seat"
assert_contains "$TICKET_ERR" "implementer model gpt-6.1-terra is SAME family (openai)" "fbfamily-pinned-skip: the skip line names the implementer model and the shared family"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 60. quota fallback, pinned gemini exhausted, ONLY astra remains in the pool ----
# Every fallback seat is the implementer's family: the run must NOT merge and must
# exit non-zero (fail closed), with the skip line on stderr. The trio resolver is
# case-local: agy (the exhausted seat) then codex/astra only.
FB60_RESOLVE="$TEST_TMP/fake-resolve-fbfamily-astra-only.sh"
cat > "$FB60_RESOLVE" <<'EOF'
#!/usr/bin/env bash
_role=""
_prev=""
for _a in "$@"; do
  if [ "$_prev" = "--role" ]; then _role="$_a"; fi
  _prev="$_a"
done
if [ "$_role" = trio ]; then
  printf '%s\n' 'agy:gemini-4-neon-high available:true' 'codex:gpt-6.3-astra available:true'
  exit 0
fi
printf '{"runner":"grok","model":"grok-4.7"}\n'
exit 0
EOF
chmod +x "$FB60_RESOLVE"
make_repo fbfamily_only_astra
printf 'terra_echo\n' > "$MODE_DIR/hetero"
printf 'quota_402_then_ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FB60_DIR="$TEST_TMP/fb60-store"; mkdir -p "$FB60_DIR"
FB60_STATE="$FB60_DIR/state-fbfamily-only-astra.json"
# The manual subshell below does not go through run_ticket_fbfamily, so it must
# reset the same per-case seams itself — a stale review-calls counter would
# make the fake's quota_402_then_ship ship on its FIRST call.
: > "$FAKE_FLEET_LOG"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/resolve-calls.log"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FB60_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  TICKET_RUN_OUT="$FB60_STATE" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$FB60_STATE" --no-push \
    --impl-runner codex --impl-model gpt-6.1-terra \
    --review-runner agy --review-model gemini-4-neon-high
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
FB60_RC=$?
FB60_OUT="$(cat "$TEST_TMP/ticket-run.out")"
FB60_ERR="$(cat "$TEST_TMP/ticket-run.err")"
assert_eq "$FB60_RC" "1" "fbfamily-only-astra: only a same-family seat remains — exit 1 (fail closed)"
assert_eq "$(jfield "$FB60_OUT" terminal)" "needs_fix" "fbfamily-only-astra: terminal needs_fix, nothing merged"
assert_eq "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "1" "fbfamily-only-astra: astra never got a review call"
assert_contains "$FB60_ERR" "quota fallback skipping codex/gpt-6.3-astra" "fbfamily-only-astra: the skip line names the skipped seat"
assert_contains "$FB60_ERR" "implementer model gpt-6.1-terra is SAME family (openai)" "fbfamily-only-astra: the skip line names the implementer model and the shared family"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 61. quota fallback WITHOUT a pinned reviewer: first pool seat exhausted,
# second seat is the implementer's family (terra impl, agy first, astra second) ----
# The same skip applies — it is not limited to --review-runner. The first review
# rides the table seat (agy); the swap skips astra and ships on claude-native.
make_repo fbfamily_unpinned_skip
printf 'terra_echo\n' > "$MODE_DIR/hetero"
printf 'quota_402_then_ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FB61_DIR="$TEST_TMP/fb61-store"; mkdir -p "$FB61_DIR"
STATE="$FB61_DIR/state-fbfamily-unpinned-skip.json"
run_ticket_fbfamily "$WORK" "$STATE" --impl-runner codex --impl-model gpt-6.1-terra
assert_eq "0" "$TICKET_RC" "fbfamily-unpinned-skip: quota fallback to a different family exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "fbfamily-unpinned-skip: the run merges on the different-family seat"
assert_eq "agy" "$(sed -n '1p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "fbfamily-unpinned-skip: the first review rides the table's agy seat"
assert_eq "claude-native" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "fbfamily-unpinned-skip: the fallback skips astra and rides claude-native"
assert_contains "$TICKET_ERR" "quota fallback skipping codex/gpt-6.3-astra" "fbfamily-unpinned-skip: the skip line names the skipped seat"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 62. quota fallback, implementer and fallback seat are DIFFERENT families ----
# qwen4-a3b (alibaba) implements; pinned gemini is exhausted; astra (openai) is a
# different family, so the swap behaves exactly as before the change.
make_repo fbfamily_diff_family_ok
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'quota_402_then_ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FB62_DIR="$TEST_TMP/fb62-store"; mkdir -p "$FB62_DIR"
STATE="$FB62_DIR/state-fbfamily-diff-family-ok.json"
run_ticket_fbfamily "$WORK" "$STATE" --impl-runner cc-shim --impl-model qwen4-a3b \
  --review-runner agy --review-model gemini-4-neon-high
assert_eq "0" "$TICKET_RC" "fbfamily-diff-family: a different-family fallback exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "fbfamily-diff-family: the run merges as before"
assert_eq "codex" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "fbfamily-diff-family: the fallback rides astra, unchanged behaviour"
assert_not_contains "$TICKET_ERR" "quota fallback skipping" "fbfamily-diff-family: no seat is skipped for a different-family fallback"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 62b. negative control: WITHOUT the family comparison the first three cases
# go red — the swap takes astra (same family as terra) and merges. ----
FB62B_DIR="$TEST_TMP/mutant-fbfamily"; mkdir -p "$FB62B_DIR"
sed '/fb-family-skip-begin/,/fb-family-skip-end/d' "$SCRIPT" > "$FB62B_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$FB62B_DIR/ticket-run.sh"; then
  fail "fbfamily mutant: mutant identical to the real script (fb-family-skip marker missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$FB62B_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$FB62B_DIR/refill-claim.sh"
  make_repo fbfamily_mutant
  printf 'terra_echo\n' > "$MODE_DIR/hetero"
  printf 'quota_402_then_ship\n' > "$MODE_DIR/review"
  printf 'pass\n' > "$MODE_DIR/suites"
  FB62B_STATE="$TEST_TMP/state-fbfamily-mutant.json"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FB_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$FB62B_STATE" \
    bash "$FB62B_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$FB62B_STATE" --no-push \
      --impl-runner codex --impl-model gpt-6.1-terra \
      --review-runner agy --review-model gemini-4-neon-high
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  FB62B_RC=$?
  FB62B_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  assert_eq "0" "$FB62B_RC" "fbfamily mutant: without the comparison the same-family fallback merges (cases 59/61 go red)"
  assert_eq "merged" "$(jfield "$FB62B_OUT" terminal)" "fbfamily mutant: the same-family review merges — the incident's shape"
  assert_eq "codex" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "fbfamily mutant: the fallback rides astra, the implementer's family"
fi
rm -f "$TEST_TMP/fake-args.txt"

finalize_test
