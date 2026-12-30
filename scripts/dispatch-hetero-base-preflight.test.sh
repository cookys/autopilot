#!/usr/bin/env bash
# Test run_base_preflight's strict-contract skip decision in dispatch-hetero.sh.
# Extracts the function, stubs die_precondition, and drives it with controlled
# environment variables. Cleans up its temp dir itself.
set -u
cd "$(dirname "$0")/.." || exit 1
SRC="scripts/dispatch-hetero.sh"
TMPDIR_TEST="$(mktemp -d)" || exit 1
trap 'rm -rf "$TMPDIR_TEST"' EXIT

awk '/^run_base_preflight\(\) \{/,/^\}/' "$SRC" > "$TMPDIR_TEST/run_base_preflight.sh"
grep -q '^run_base_preflight' "$TMPDIR_TEST/run_base_preflight.sh" || { echo "FAIL: function not extracted"; exit 1; }

# die_precondition stub: record and return 1 (never reached in these cases).
die_precondition() { printf '%s\n' "die_precondition: $*" >&2; return 1; }
# shellcheck source=/dev/null
. "$TMPDIR_TEST/run_base_preflight.sh"

fail=0
check() { # description expected actual
  if [ "$2" != "$3" ]; then echo "FAIL: $1 — expected [$2], got [$3]"; fail=1; fi
}

# strict-contract: explicit skip, status + stderr reason, no die.
BASE_PREFLIGHT=1 STRICT_CONTRACT=1 BASE_SHA=testsha
run_base_preflight 2>"$TMPDIR_TEST/err1"; rc=$?
check "strict rc" "0" "$rc"
check "strict status" "skipped_strict_contract" "$(printf '%s' "$BASE_PREFLIGHT_JSON" | sed -n 's/.*"status":"\([^"]*\)".*/\1/p')"
check "strict base" "testsha" "$(printf '%s' "$BASE_PREFLIGHT_JSON" | sed -n 's/.*"base":"\([^"]*\)".*/\1/p')"
grep -q 'skipped under --strict-contract' "$TMPDIR_TEST/err1" || { echo "FAIL: strict stderr missing skip reason"; fail=1; }

# flag off: skipped_by_flag, no stderr skip reason.
BASE_PREFLIGHT=0 STRICT_CONTRACT=0 BASE_SHA=testsha
run_base_preflight 2>"$TMPDIR_TEST/err2"; rc=$?
check "flag-off rc" "0" "$rc"
check "flag-off status" "skipped_by_flag" "$(printf '%s' "$BASE_PREFLIGHT_JSON" | sed -n 's/.*"status":"\([^"]*\)".*/\1/p')"
if grep -q 'skipped under --strict-contract' "$TMPDIR_TEST/err2"; then echo "FAIL: flag-off stderr must not contain skip reason"; fail=1; fi

[ "$fail" -eq 0 ] && echo "PASS: dispatch-hetero base-preflight skip decisions"
exit "$fail"
