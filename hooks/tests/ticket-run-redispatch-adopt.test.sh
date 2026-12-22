#!/usr/bin/env bash
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# Fake dispatch rail for the round-1 re-dispatch adoption cases. It never calls a model
# and never runs the real rail: it commits fixture files in throwaway worktrees and emits
# the rail result JSON. The scenario is read from $MODE_DIR/redispatch-scenario.
FAKE_HETERO="$TEST_TMP/fake-hetero-redispatch.sh"
cat > "$FAKE_HETERO" <<'FAKE_HETERO_EOF'
#!/usr/bin/env bash
D="$TICKET_RUN_FAKE_MODE_DIR"
R="$TICKET_RUN_REPO"
B="$TICKET_RUN_BRANCH"
T="$(dirname "$TICKET_RUN_FAKE_ARGS_FILE")"
printf '%s\n' "${AUTOPILOT_HETERO_REUSE_BRANCH:-unset}" >> "$TICKET_RUN_FAKE_ARGS_FILE.reuse"
N_FILE="$D/redispatch-calls"
N="$(cat "$N_FILE" 2>/dev/null || echo 0)"
N="$((N + 1))"
printf '%s' "$N" > "$N_FILE"
SCENARIO="$(cat "$D/redispatch-scenario")"

commit_on_worktree() { # <worktree-dir> <branch-or-empty> <base-ref> <filename> <label>
  local wt="$1" br="$2" base="$3" fn="$4" label="$5"
  if [ -n "$br" ]; then
    git -C "$R" worktree add -q -b "$br" "$wt" "$base" || exit 2
  else
    git -C "$R" worktree add -q "$wt" "$base" || exit 2
  fi
  printf '%s\n' "$label" > "$wt/$fn"
  git -C "$wt" add "$fn"
  git -C "$wt" commit -qm "$label: $TICKET_RUN_FLEET"
}

case "$SCENARIO" in
  A)
    if [ "$N" -eq 1 ]; then
      git -C "$R" worktree add -q "$T/wt-old-a" "$B" || exit 2
      printf '%s\n' "old-commit" > "$T/wt-old-a/old.txt"
      git -C "$T/wt-old-a" add old.txt
      git -C "$T/wt-old-a" commit -qm "old-commit: $TICKET_RUN_FLEET"
      OLD="$(git -C "$T/wt-old-a" rev-parse HEAD)"
      printf '%s\n' "$OLD" > "$D/old-sha"
      printf '{"status":"failure","timed_out":true,"timeout_kind":"idle","candidate_ref":"%s","commit":"%s","worktree":"%s","error":"idle timeout"}\n' "$OLD" "$OLD" "$T/wt-old-a"
      exit 1
    fi
    commit_on_worktree "$T/wt-new-a" "${B}-cA1B2" "$B" new.txt "redispatch-commit" || exit 2
    NEW="$(git -C "$T/wt-new-a" rev-parse HEAD)"
    printf '%s\n' "$NEW" > "$D/new-sha"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$NEW" "$NEW"
    exit 0
    ;;
  B)
    if [ "$N" -eq 1 ]; then
      git -C "$R" worktree add -q "$T/wt-old-b" "$B" || exit 2
      printf '%s\n' "old-commit" > "$T/wt-old-b/old.txt"
      git -C "$T/wt-old-b" add old.txt
      git -C "$T/wt-old-b" commit -qm "old-commit: $TICKET_RUN_FLEET"
      OLD="$(git -C "$T/wt-old-b" rev-parse HEAD)"
      printf '%s\n' "$OLD" > "$D/old-sha"
      printf '{"status":"failure","timed_out":true,"timeout_kind":"idle","candidate_ref":"%s","commit":"%s","worktree":"%s","error":"idle timeout"}\n' "$OLD" "$OLD" "$T/wt-old-b"
      exit 1
    fi
    commit_on_worktree "$T/wt-new-b" "${B}-cB2C3" "${B}^" new.txt "sibling-commit" || exit 2
    NEW="$(git -C "$T/wt-new-b" rev-parse HEAD)"
    printf '%s\n' "$NEW" > "$D/new-sha"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$NEW" "$NEW"
    exit 0
    ;;
  C)
    if [ "$N" -eq 1 ]; then
      git -C "$R" worktree add -q "$T/wt-old-c" "$B" || exit 2
      OLD="$(git -C "$R" rev-parse "$B")"
      printf '%s\n' "$OLD" > "$D/old-sha"
      printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null}\n'
      exit 1
    fi
    commit_on_worktree "$T/wt-new-c" "${B}-cC3D4" "$B" new.txt "redispatch-commit" || exit 2
    NEW="$(git -C "$T/wt-new-c" rev-parse HEAD)"
    printf '%s\n' "$NEW" > "$D/new-sha"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$NEW" "$NEW"
    exit 0
    ;;
esac
printf 'fake-redispatch: unknown scenario %s\n' "$SCENARIO" >&2
exit 2
FAKE_HETERO_EOF
chmod +x "$FAKE_HETERO"

review_head_from_args() {
  grep -- '--head-sha' "$TEST_TMP/fake-args.txt" | tail -n 1 | sed -n 's/.*--head-sha \([^ ]*\).*/\1/p'
}

# ---- A. timeout re-dispatch commit on a suffixed ref is the reviewed head ----
make_repo redispatch_a
printf 'A\n' > "$MODE_DIR/redispatch-scenario"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/redispatch-calls" "$MODE_DIR/old-sha" "$MODE_DIR/new-sha"
run_ticket "$WORK" "$TEST_TMP/state-redispatch-a.json" --impl-runner cc-shim --impl-model qwen4-a3b
NEW_A="$(tr -d ' \n' < "$MODE_DIR/new-sha")"
assert_eq "$TICKET_RC" "0" "A: timeout re-dispatch run exits 0"
assert_eq "$(sed -n '2p' "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null)" "1" "A: the re-dispatch enables branch reuse"
assert_eq "$(review_head_from_args)" "$NEW_A" "A: review head is the re-dispatch commit"
assert_eq "$(git -C "$WORK" rev-parse refs/heads/feat/ticket)" "$NEW_A" "A: the original branch moved to the re-dispatch commit"
assert_eq "$(git -C "$TEST_TMP/wt-old-a" symbolic-ref HEAD 2>/dev/null)" "refs/heads/feat/ticket" "A: the old worktree still has the original branch checked out"

# ---- B. re-dispatch commit not a descendant of the branch tip escalates, no review ----
make_repo redispatch_b
printf 'B\n' > "$MODE_DIR/redispatch-scenario"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/redispatch-calls" "$MODE_DIR/old-sha" "$MODE_DIR/new-sha"
run_ticket "$WORK" "$TEST_TMP/state-redispatch-b.json" --impl-runner cc-shim --impl-model qwen4-a3b
OLD_B="$(tr -d ' \n' < "$MODE_DIR/old-sha")"
assert_eq "$TICKET_RC" "3" "B: non-descendant re-dispatch exit code is escalation"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "escalated" "B: non-descendant re-dispatch escalates"
assert_eq "$(detail_field "$TICKET_OUT" reason)" "implementer commit is not a descendant of the reviewed head" "B: escalation reason says the commit is not a descendant"
assert_eq "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "0" "B: review was never called"
assert_eq "$(git -C "$WORK" rev-parse refs/heads/feat/ticket)" "$OLD_B" "B: the original branch tip did not move"
assert_eq "$(git -C "$TEST_TMP/wt-old-b" symbolic-ref HEAD 2>/dev/null)" "refs/heads/feat/ticket" "B: the old worktree still has the original branch checked out"
assert_not_contains "$TICKET_ERR" "command not found" "B: ticket-run stderr contains no command-not-found error"

# ---- C. no_op then engine-swapped re-dispatch commit is the reviewed head ----
make_repo redispatch_c
printf 'C\n' > "$MODE_DIR/redispatch-scenario"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/redispatch-calls" "$MODE_DIR/old-sha" "$MODE_DIR/new-sha"
run_ticket "$WORK" "$TEST_TMP/state-redispatch-c.json" --impl-runner cc-shim --impl-model qwen4-a3b
NEW_C="$(tr -d ' \n' < "$MODE_DIR/new-sha")"
assert_eq "$TICKET_RC" "0" "C: no_op re-dispatch run exits 0"
assert_eq "$(sed -n '2p' "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null)" "1" "C: the no_op re-dispatch enables branch reuse"
assert_eq "$(review_head_from_args)" "$NEW_C" "C: review head is the no_op re-dispatch commit"
assert_eq "$(git -C "$WORK" rev-parse refs/heads/feat/ticket)" "$NEW_C" "C: the original branch moved to the no_op re-dispatch commit"

finalize_test
