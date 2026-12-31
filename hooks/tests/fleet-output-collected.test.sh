#!/usr/bin/env bash
# fleet-output-collected.test.sh — fleet output is collected before node parses it
# (a live `fleet … | node` pipe aborted node, rc 134), and a node abort while
# parsing a digest lock list is recorded instead of being treated as unlocked.
. "$(dirname "$0")/lib.sh"

# 1. static: no fleet / SHOWCMD output piped straight into node in the five A scripts.
for f in dispatch-refill.sh lane-launch.sh pm-accept-drain.sh refill-adapter.sh refill-sweep.sh; do
  joined=$(awk '{ if (sub(/\\$/,"")) { buf = buf $0; next } print buf $0; buf = "" } END { if (buf) print buf }' "$REPO_ROOT/scripts/$f")
  bad=$(printf '%s\n' "$joined" | grep -v '^[[:space:]]*#' | grep -E '"\$FLEET"[^|]*\|[[:space:]]*node|fleet task show[^|]*\|[[:space:]]*node|\$SHOWCMD[^|]*\|[[:space:]]*node' || true)
  assert_eq "$bad" "" "$f: no fleet output piped directly into node"
done

# 2. _digest_node_note: rc >= 128 records the last 3 errfile lines; rc 1 is silent.
extract_fn() { sed -n "/^$1() {/,/^}/p" "$REPO_ROOT/scripts/dispatch-hetero.sh"; }
printf '%s\n' "first-line-secret" "second-line" "third-line" "fourth-line" > "$TEST_TMP/node-err.txt"
{
  printf 'unset MANIFEST_FILE\n'
  extract_fn _digest_lock_note
  extract_fn _digest_node_note
  printf '_digest_node_note "wait-loop holder" "$2" "$1"\n'
} > "$TEST_TMP/digest-node-note.sh"
out=$(bash "$TEST_TMP/digest-node-note.sh" "$TEST_TMP/node-err.txt" 134 2>&1 >/dev/null) || true
assert_contains "$out" "rc 134" "node abort records rc 134"
assert_contains "$out" "second-line" "node abort keeps last-3 lines (second)"
assert_contains "$out" "third-line" "node abort keeps last-3 lines (third)"
assert_contains "$out" "fourth-line" "node abort keeps last-3 lines (fourth)"
assert_not_contains "$out" "first-line-secret" "node abort drops lines before last 3"
out1=$(bash "$TEST_TMP/digest-node-note.sh" "$TEST_TMP/node-err.txt" 1 2>&1 >/dev/null) || true
assert_eq "$out1" "" "rc 1 parse failure stays silent"

# 3. static: the wait loop only gives up on an unusable answer when the holder
# parse did not abort (>= 128 with a readable list goes to the still-held path).
cond=$(grep -B1 -F 'fleet lock answer unusable; continuing without the digest lock' "$REPO_ROOT/scripts/dispatch-hetero.sh" | head -1)
assert_contains "$cond" "-ge 128" "unusable-answer branch guards node-abort rc"

finalize_test
