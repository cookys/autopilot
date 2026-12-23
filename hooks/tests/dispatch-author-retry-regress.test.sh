#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cmp "$ROOT/scripts/dispatch-author.sh" "$ROOT/platforms/codex/plugin/scripts/dispatch-author.sh"
printf 'PASS dispatch-author mirror parity\n'
# Test root (hooks/tests/lib.sh convention): allocate under
# ${TMPDIR:-/tmp}/autopilot-tests-<uid>/ (700), never bare /tmp.
_AP_TEST_ROOT="${TMPDIR:-/tmp}/autopilot-tests-$(id -u)"
mkdir -p "$_AP_TEST_ROOT" 2>/dev/null && chmod 700 "$_AP_TEST_ROOT" 2>/dev/null || true
TMP="$(mktemp -d "$_AP_TEST_ROOT/run-XXXXXX" 2>/dev/null || mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
RAW_LOG="$TMP/raw"
RUNNER_ERR_FILE="$TMP/err"
COUNT_FILE="$TMP/count"
printf 'API Error: 429\n' > "$RAW_LOG"
RUNNER_EXIT=1 AUTHOR_WATCH_KIND='' CODEX_TRANSPORT=0 RUNNER=cc-shim LOCAL_RETRY_ATTEMPTS=0
AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=2
local_retry_allowed() { return 0; }
local_rate_limit_signal() { if grep -q 429 "$RAW_LOG"; then printf '1 rate_limited'; fi; }
local_rate_limit_wait() { printf '0'; }
sleep() { :; }
ccshim_scratch_setup() { :; }
author_watch_prepare() { :; }
author_note_watch() { :; }
_acct_forward() { :; }
author_ccshim_launch() {
  ( echo x >> "$COUNT_FILE"; printf 'authored answer mentioning 429\n' > "$RAW_LOG" ) &
}
sed -n '/^if \[\[ "${RUNNER_EXIT:-0}" -ne 0 \]\] && \[\[ -z "${AUTHOR_WATCH_KIND:-}" \]\] \\/,/^# Exit-first classification/{ /^# Exit-first classification/d; p; }' "$ROOT/scripts/dispatch-author.sh" > "$TMP/retry-loop"
[[ -s "$TMP/retry-loop" ]]
. "$TMP/retry-loop"
[[ "$RUNNER_EXIT" -eq 0 && "$(wc -l < "$COUNT_FILE")" -eq 1 && -z "$_DA_RATE_LIMITED" ]] || {
  printf 'FAIL successful retry was retried or classified as rate limited\n' >&2; exit 1;
}
grep -q 'authored answer mentioning 429' "$RAW_LOG"
printf 'PASS successful retry mentioning 429 stays authored\n'
# A broken mutant taking the minimum real backoff (6s) must fail the bound.
quiet_bound="$(sed -n 's/.*\[ "\$RL_QUIET_MUT" -lt \([0-9][0-9]*\) \].*/\1/p' "$ROOT/hooks/tests/dispatch-author.test.sh")"
[[ "$quiet_bound" =~ ^[0-9]+$ && 6 -ge "$quiet_bound" ]] || {
  printf 'FAIL quiet mutant bound accepts the full minimum 6s backoff\n' >&2; exit 1;
}
printf 'PASS quiet mutant bound rejects full backoff\n'
sed -n '/^local_rate_limit_signal() {/,/^}/p' "$ROOT/scripts/dispatch-author.sh" > "$TMP/classifier"
. "$TMP/classifier"
RUNNER_ERR_FILE="$TMP/err"
: > "$RUNNER_ERR_FILE"
printf '%s\n' 'API Error: 429 {"error":{"message":"rate limit reached for model"}}' > "$RAW_LOG"
[[ "$(local_rate_limit_signal)" == '0 rate_limited' ]] || { echo 'FAIL gateway 429 classification' >&2; exit 1; }
printf '%s\n' '{"type":"error","error":{"type":"concurrency_limit_exceeded","message":"too many concurrent requests"}}' > "$RAW_LOG"
[[ "$(local_rate_limit_signal)" == '0 concurrency_limit_exceeded' ]] || { echo 'FAIL nested concurrency error classification' >&2; exit 1; }
printf 'PASS gateway and nested error classification\n'
