#!/usr/bin/env bash
# 01MAPY2SXRVQSA1C3FJ4W1CZZQ: two rails in one file.
#
# (1) The usage-ledger upstream-task bind in scripts/dispatch-review.sh gains two sources AFTER
#     review_bind_upstream_task_from_head: the task brief's (--spec-file) `Fleet-Task:` line and
#     the dispatching parent's own AUTOPILOT_FLEET_TASK (read pre-export via _REVIEW_ORIG_ENV_*,
#     01MAM0R0V). Existing precedence (a)-(d) is untouched; the new sources fire only when the
#     head bind left AUTOPILOT_UPSTREAM_TASK_ID empty. Conflicting ids are NOT guessed — the
#     binding stays empty; neither present prints one stderr line and proceeds.
# (2) agy (Google) quota errors classify as quota_exhausted (transient rate limits stay
#     rate_limited), and dispatch-review's agy no_verdict result JSON carries error_category
#     (lib/dispatch-usage.js rowFromResult copies it into the usage-ledger row).
#
# The binding chain and the agy category helper are extracted from the script with awk and eval'd
# (no review engine, no runner spawn, no real agy call). Base-red evidence: every case marked
# [red-on-base] fails against `git show HEAD:scripts/dispatch-review.sh` (verified when written).
. "$(dirname "$0")/lib.sh"

REVIEW_SRC="$REPO_ROOT/scripts/dispatch-review.sh"
CAP_SRC="$REPO_ROOT/scripts/engine-capability-state.js"
AUTHOR_SRC="$REPO_ROOT/scripts/dispatch-author.sh"
HETERO_SRC="$REPO_ROOT/scripts/dispatch-hetero.sh"
TASK_ID="01MAPY2SXRVQSA1C3FJ4W1CZZQ"
OTHER_ID="01ARZ3NDEKTSV4RRFFQ69G5FAV"

unset AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_FLEET_TASK FLEET_TASK_ARG HEAD_SHA DIFF_FILE SPEC_FILE

# ── (1) upstream-task bind: extract the whole chain (head bind + new sources) ──────────
FN_SRC="$TEST_TMP/bind-chain.sh"
{
  echo 'set -uo pipefail'
  awk '/^review_bind_upstream_task_from_head\(\) \{/,/^review_bind_upstream_task_from_spec_and_parent \|\| true$/' "$REVIEW_SRC"
} > "$FN_SRC"
grep -q 'review_bind_upstream_task_from_head || true' "$FN_SRC" || fail "awk extraction missed the head bind call"
grep -q 'review_bind_upstream_task_from_spec_and_parent || true' "$FN_SRC" || fail "awk extraction missed the spec/parent bind call"
grep -q '_REVIEW_ORIG_ENV_FLEET_TASK=' "$FN_SRC" || fail "awk extraction missed the pre-export env capture (01MAM0R0V)"

# Runs the chain in a subshell from a NON-repo cwd (the head bind's trailer lookup no-ops; only
# the new sources can bind). Caller passes env assignments through; prints the bound id, and the
# new bind's stderr lands in $TEST_TMP/bind.err.
run_bind() {
  ( cd "$TEST_TMP" && env "$@" bash -c "
      _REVIEW_SELF_DIR='$REPO_ROOT/scripts'
      . '$FN_SRC' >/dev/null 2>&1
      review_bind_upstream_task_from_head >/dev/null 2>&1 || true
      review_bind_upstream_task_from_spec_and_parent 2>'$TEST_TMP/bind.err' || true
      printf '%s' \"\${AUTOPILOT_UPSTREAM_TASK_ID:-}\"
      printf '%s' \"\${AUTOPILOT_FLEET_TASK:-}\" > '$TEST_TMP/fleet-task.env'
    " )
}

SPEC="$TEST_TMP/spec.md"

# (a) the brief carries the ticket, nothing else does -> the ledger id comes from the brief
printf '## brief\nsome text\nFleet-Task: %s\ntail\n' "$TASK_ID" > "$SPEC"
out="$(run_bind SPEC_FILE="$SPEC")"
assert_eq "$out" "$TASK_ID" "(a) brief Fleet-Task line binds the ledger id [red-on-base]"
assert_not_contains "$(cat "$TEST_TMP/bind.err")" "沒有單號" "(a) no missing-id line when the brief binds"
[ -z "$(cat "$TEST_TMP/fleet-task.env")" ] || fail "(a) binding must not touch AUTOPILOT_FLEET_TASK"

# (b) only the parent carries a ticket -> it binds
out="$(run_bind AUTOPILOT_FLEET_TASK="$OTHER_ID")"
assert_eq "$out" "$OTHER_ID" "(b) the dispatching parent's own task id binds [red-on-base]"

# (c) brief and parent disagree -> no guess, empty binding, one stderr line says so
printf 'Fleet-Task: %s\n' "$TASK_ID" > "$SPEC"
out="$(run_bind SPEC_FILE="$SPEC" AUTOPILOT_FLEET_TASK="$OTHER_ID")"
assert_eq "$out" "" "(c) two different ids stay unbound (no guess)"
assert_contains "$(cat "$TEST_TMP/bind.err")" "不同單號" "(c) conflict is reported on stderr [red-on-base]"

# (d) neither source -> proceeds, exactly one mandated stderr line
printf 'no ticket in here\n' > "$SPEC"
out="$(run_bind SPEC_FILE="$SPEC")"
assert_eq "$out" "" "(d) no id anywhere stays unbound"
assert_contains "$(cat "$TEST_TMP/bind.err")" "這次審查沒有單號，請帶 --fleet-task" "(d) missing-id line on stderr [red-on-base]"

# (e) negative control: a malformed ticket line is not a ticket (ULID grammar enforced)
printf 'Fleet-Task: abc\n' > "$SPEC"
out="$(run_bind SPEC_FILE="$SPEC")"
assert_eq "$out" "" "(e) malformed Fleet-Task line does not bind"
assert_contains "$(cat "$TEST_TMP/bind.err")" "這次審查沒有單號" "(e) malformed line falls into the missing-id path"

# (f) precedence pinned: the head bind's existing sources still win over the new ones
out="$(run_bind FLEET_TASK_ARG="$OTHER_ID" SPEC_FILE="$SPEC")"
assert_eq "$out" "$OTHER_ID" "(f) --fleet-task still beats the brief (existing precedence (b))"
out="$(run_bind AUTOPILOT_UPSTREAM_TASK_ID="$OTHER_ID" SPEC_FILE="$SPEC")"
assert_eq "$out" "$OTHER_ID" "(f) an exported AUTOPILOT_UPSTREAM_TASK_ID is never overwritten (rule (a))"

# ── (2) agy (Google) quota classification ──────────────────────────────────────────────
classify() { node "$CAP_SRC" classify-error --file "$1" --exit-code 1; }

QUOTA_LOG="$TEST_TMP/agy-quota.log"        # public Google shape: HTTP 429 + status + message
printf 'agy CLI exited 1\nERROR: 429 RESOURCE_EXHAUSTED — Resource has been exhausted (e.g. check quota).\n' > "$QUOTA_LOG"
assert_eq "$(classify "$QUOTA_LOG")" "quota_exhausted" "agy quota error (429+RESOURCE_EXHAUSTED) is quota_exhausted, not a transient 429 [red-on-base: was rate_limited]"

QUOTA_LOG2="$TEST_TMP/agy-quota-msg.log"   # message only, no status line, no 429
printf 'Resource has been exhausted (e.g. check quota).\n' > "$QUOTA_LOG2"
assert_eq "$(classify "$QUOTA_LOG2")" "quota_exhausted" "agy quota message alone is quota_exhausted [red-on-base: was unknown]"

RATE_LOG="$TEST_TMP/agy-rate.log"          # transient rate limit stays rate_limited
printf 'Rate limit exceeded. Please retry in 2.5s.\n' > "$RATE_LOG"
assert_eq "$(classify "$RATE_LOG")" "rate_limited" "transient rate limit stays rate_limited"

# Negative control: review CONTENT mentioning quota/429 in prose never grades quota_exhausted —
# only the error shapes above do (a successful review's content is never scanned at all).
PROSE_LOG="$TEST_TMP/agy-prose.log"
printf 'We checked the quota handling in the diff and the 429 retry backoff; verdict SHIP-AS-IS.\n' > "$PROSE_LOG"
assert_neq "$(classify "$PROSE_LOG")" "quota_exhausted" "prose mentioning quota/429 never classifies quota_exhausted"

# ── (2b) dispatch-review's agy no_verdict wiring: extract the helper and run it ─────────
AGY_FN="$TEST_TMP/agy-cat.sh"
{ echo 'set -uo pipefail'; awk '/^review_agy_error_category\(\) \{/,/^\}$/' "$REVIEW_SRC"; } > "$AGY_FN"
grep -q 'review_agy_error_category()' "$AGY_FN" || fail "awk extraction missed review_agy_error_category"
run_agy_cat() { # $1 = runner, $2 = log; AGY_RC preset to 1 (a failed agy run)
  bash -c ". '$AGY_FN' >/dev/null 2>&1; _REVIEW_SELF_DIR='$REPO_ROOT/scripts'; RUNNER='$1'; RAW_LOG='$2'; AGY_RC=1; review_agy_error_category"
}
assert_eq "$(run_agy_cat agy "$QUOTA_LOG")" "quota_exhausted" "agy no_verdict helper classifies the quota log [red-on-base: helper absent on base]"
assert_eq "$(run_agy_cat agy "$QUOTA_LOG2")" "quota_exhausted" "agy no_verdict helper classifies the message-only log"
assert_eq "$(run_agy_cat codex "$QUOTA_LOG")" "" "the helper is scoped to the agy runner only"
EMPTY_LOG="$TEST_TMP/empty.log"; : > "$EMPTY_LOG"
assert_eq "$(run_agy_cat agy "$EMPTY_LOG")" "" "an unclassifiable log leaves error_category empty (JSON shape unchanged)"

# ── (2c) wiring pins: result JSON -> usage ledger on all three dispatch scripts ────────
# review: emit_no_verdict builds error_category into the same JSON it hands to record_dispatch_usage
NV_SRC="$(awk '/^emit_no_verdict\(\) \{/,/^\}$/' "$REVIEW_SRC")"
assert_contains "$NV_SRC" "error_category" "review no_verdict JSON carries error_category"
assert_contains "$NV_SRC" "record_dispatch_usage" "review no_verdict JSON reaches the usage ledger"
# author / hetero already write error_category from the shared classifier; the classifier
# extension above is what makes their agy rows non-empty. Pins so a refactor cannot silently
# cut the wires (author: emit_result; hetero: CLASSIFIED_ERROR -> result JSON -> usage append).
grep -q 'error_category' "$AUTHOR_SRC" || fail "author emit_result must keep writing error_category"
grep -q 'error_category_json=' "$HETERO_SRC" || fail "hetero result JSON must keep writing error_category from CLASSIFIED_ERROR"

finalize_test
