#!/usr/bin/env bash
# PM 01M9FJKVD9 #12: dispatch no longer waits on strix-bench-window.
# The previous yield cases were removed with bench_window_wait / bench_window_applies.
. "$(dirname "$0")/lib.sh"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
if grep -q 'bench_window_wait()' "$SCRIPT"; then
  fail "bench_window_wait is still defined"
fi
if grep -q 'bench_window_applies()' "$SCRIPT"; then
  fail "bench_window_applies is still defined"
fi
if grep -n 'wait-bench-window' "$SCRIPT" | grep -v 'BENCH WINDOW: removed' | grep -q .; then
  fail "wait-bench-window is still a dispatch entry"
fi
# The suite runner used to invoke the flag and treat exit 75 as "yield and stop".
# That call is gone with the flag. A line that still runs it (or exits 75 on it) fails.
RUNNER="$REPO_ROOT/hooks/tests/run.sh"
if grep -n 'wait-bench-window' "$RUNNER" | grep -v 'does not call --wait-bench-window' | grep -q .; then
  fail "hooks/tests/run.sh still invokes --wait-bench-window"
fi
if grep -n 'exit 75' "$RUNNER" | grep -q 'bench'; then
  fail "hooks/tests/run.sh still exits 75 for the bench window"
fi
echo "bench-window-yield: dispatch path has no strix wait"
finalize_test
