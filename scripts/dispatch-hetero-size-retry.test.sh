#!/usr/bin/env bash
# Test dispatch_size_from_ticket / dispatch_size_unknown_reason in
# dispatch-hetero.sh (Fleet-Task 01MB7WG3J2QNTMT6D6FPKZZ1PR): a first empty
# ticket lookup is retried once after 1s, a second success wins, two failures
# stay empty (caller records "unknown") and the unknown reason splits on
# whether a fleet task is bound. dispatch_task_size and sleep are stubbed —
# no real `fleet` call, no live config; sandboxes under TMPDIR only.
set -u
cd "$(dirname "$0")/.." || exit 1
SRC="scripts/dispatch-hetero.sh"
TEST_ROOT="$(mktemp -d)" || exit 1
trap 'rm -rf "$TEST_ROOT"' EXIT
export HOME="$TEST_ROOT/home"
mkdir -p "$HOME"

fail=0
check() { # description expected actual
  if [ "$2" != "$3" ]; then echo "FAIL: $1 — expected [$2], got [$3]"; fail=1; fi
}

awk '/^dispatch_size_from_ticket\(\) \{/,/^\}/' "$SRC" > "$TEST_ROOT/helpers.sh"
awk '/^dispatch_size_unknown_reason\(\) \{/,/^\}/' "$SRC" >> "$TEST_ROOT/helpers.sh"
grep -q '^dispatch_size_from_ticket' "$TEST_ROOT/helpers.sh" \
  || { echo "FAIL: dispatch_size_from_ticket not found in $SRC"; fail=1; }
grep -q '^dispatch_size_unknown_reason' "$TEST_ROOT/helpers.sh" \
  || { echo "FAIL: dispatch_size_unknown_reason not found in $SRC"; fail=1; }
# Wiring: the size block uses the helpers instead of a single raw lookup.
grep -q 'DISPATCH_SIZE_VALUE="$(dispatch_size_from_ticket)"' "$SRC" \
  || { echo "FAIL: size block does not call dispatch_size_from_ticket"; fail=1; }
grep -q 'dispatch_size_unknown_reason "${HETERO_FLEET_TASK_ID:-}"' "$SRC" \
  || { echo "FAIL: unknown fallback does not call dispatch_size_unknown_reason"; fail=1; }
grep -q 'no size from --size, the task book or the task ticket' "$SRC" \
  && { echo "FAIL: old single unknown message still present"; fail=1; }
. "$TEST_ROOT/helpers.sh"

# --- stubs ---------------------------------------------------------------------
# dispatch_task_size stub: counts calls in a file (subshell-safe); succeeds on
# the 2nd call only when STUB_MODE=retry-success.
dispatch_task_size() {
  printf 'call\n' >> "$TEST_ROOT/calls"
  local n; n="$(wc -l < "$TEST_ROOT/calls")"
  if [ "${STUB_MODE:-}" = "retry-success" ] && [ "$n" -ge 2 ]; then printf 'S'; fi
  return 0
}
sleep() { printf '%s\n' "$1" >> "$TEST_ROOT/sleeps"; }

reset_state() { : > "$TEST_ROOT/calls"; : > "$TEST_ROOT/sleeps"; STUB_MODE=""; HETERO_FLEET_TASK_ID=""; }

# --- case 1: first lookup fails, retry succeeds --------------------------------
reset_state; STUB_MODE="retry-success"; HETERO_FLEET_TASK_ID="01MB7TAJE9V01F3GBEEEJCFAP4"
out="$(dispatch_size_from_ticket)"
check "retry: final size is ticket size" "S" "$out"
check "retry: lookup called twice" "2" "$(wc -l < "$TEST_ROOT/calls")"
check "retry: slept 1s once" "1" "$(head -1 "$TEST_ROOT/sleeps")"

# --- case 2: both lookups fail -> empty, two calls ------------------------------
reset_state; STUB_MODE="always-fail"; HETERO_FLEET_TASK_ID="01MB7TAJE9V01F3GBEEEJCFAP4"
out="$(dispatch_size_from_ticket)"
check "always-fail: result stays empty (unknown)" "" "$out"
check "always-fail: lookup called twice" "2" "$(wc -l < "$TEST_ROOT/calls")"
check "always-fail: slept 1s once" "1" "$(head -1 "$TEST_ROOT/sleeps")"

# --- case 3: no ticket bound -> no lookup at all --------------------------------
reset_state; STUB_MODE="retry-success"; HETERO_FLEET_TASK_ID=""
out="$(dispatch_size_from_ticket)"
check "unbound: result empty" "" "$out"
check "unbound: lookup never called" "0" "$(wc -l < "$TEST_ROOT/calls")"

# --- case 4: unknown reasons split on binding -----------------------------------
err="$(dispatch_size_unknown_reason "" 2>&1 >/dev/null)"
check "unbound reason" "dispatch-hetero: no fleet task bound and no size from --size or the task book; recording size=unknown (no ticket to look up)" "$err"
err="$(dispatch_size_unknown_reason "01MB7TAJE9V01F3GBEEEJCFAP4" 2>&1 >/dev/null)"
check "bound reason" "dispatch-hetero: fleet task 01MB7TAJE9V01F3GBEEEJCFAP4 named no size and no size from --size or the task book; recording size=unknown" "$err"

# --- case 5: run the real resolution block, assert the final value and stderr ---
# The block is cut from the script itself (from its first SIZE_ARG_SUPPLIED test
# up to the attribution export), so a caller that drops or misassigns the helper
# result shows up here even while the helper cases above still pass.
awk '/^if \[ "\$\{SIZE_ARG_SUPPLIED:-0\}" -ne 1 \]/{on=1} /^declare -F dispatch_export_attribution/{on=0} on' "$SRC" > "$TEST_ROOT/block.sh"
grep -q 'DISPATCH_SIZE_VALUE="unknown"' "$TEST_ROOT/block.sh" \
  || { echo "FAIL: size resolution block not found in $SRC"; exit 1; }
run_block() { # mode task-id size-arg-supplied preset-size
  reset_state; STUB_MODE="$1"; HETERO_FLEET_TASK_ID="$2"
  SIZE_ARG_SUPPLIED="$3"; DISPATCH_SIZE_VALUE="$4"
  . "$TEST_ROOT/block.sh" 2> "$TEST_ROOT/err"
}
TID="01MB7TAJE9V01F3GBEEEJCFAP4"

run_block retry-success "$TID" 0 ""
check "block retry: DISPATCH_SIZE_VALUE is the ticket size" "S" "$DISPATCH_SIZE_VALUE"
check "block retry: lookup called twice" "2" "$(wc -l < "$TEST_ROOT/calls")"
check "block retry: no stderr" "" "$(cat "$TEST_ROOT/err")"

run_block always-fail "$TID" 0 ""
check "block always-fail: DISPATCH_SIZE_VALUE" "unknown" "$DISPATCH_SIZE_VALUE"
check "block always-fail: stderr" "dispatch-hetero: fleet task $TID named no size and no size from --size or the task book; recording size=unknown" "$(cat "$TEST_ROOT/err")"

run_block always-fail "" 0 ""
check "block unbound: DISPATCH_SIZE_VALUE" "unknown" "$DISPATCH_SIZE_VALUE"
check "block unbound: stderr" "dispatch-hetero: no fleet task bound and no size from --size or the task book; recording size=unknown (no ticket to look up)" "$(cat "$TEST_ROOT/err")"

run_block retry-success "$TID" 1 "M"
check "block --size: value kept" "M" "$DISPATCH_SIZE_VALUE"
check "block --size: lookup never called" "0" "$(wc -l < "$TEST_ROOT/calls")"

run_block retry-success "$TID" 0 "L"
check "block book size: value kept" "L" "$DISPATCH_SIZE_VALUE"
check "block book size: lookup never called" "0" "$(wc -l < "$TEST_ROOT/calls")"

if [ "$fail" -eq 0 ]; then echo "PASS: dispatch-hetero size retry"; fi
exit "$fail"
