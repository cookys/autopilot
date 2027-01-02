#!/usr/bin/env bash
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# Fake dispatch rail for the empty-diff cases. No model is called: it either returns
# the branch tip as a committed result without moving it, or commits a fixture file.
FAKE_HETERO="$TEST_TMP/fake-hetero-empty-diff.sh"
cat > "$FAKE_HETERO" <<'FAKE_HETERO_EOF'
#!/usr/bin/env bash
D="$TICKET_RUN_FAKE_MODE_DIR"
R="$TICKET_RUN_REPO"
B="$TICKET_RUN_BRANCH"
SCENARIO="$(cat "$D/empty-diff-scenario")"
case "$SCENARIO" in
  head_is_base|diff_fails)
    SHA="$(git -C "$R" rev-parse "refs/heads/$B")" || exit 2
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0
    ;;
  has_diff)
    cd "$R" || exit 1
    git checkout -q "$B" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0
    ;;
esac
printf 'fake-hetero: unknown scenario %s\n' "$SCENARIO" >&2
exit 2
FAKE_HETERO_EOF
chmod +x "$FAKE_HETERO"

# ---- 1. branch head equals base: empty diff stops before review ----
make_repo empty_head
git -C "$WORK" update-ref refs/heads/feat/ticket "$(git -C "$WORK" rev-parse origin/develop)"
printf 'head_is_base\n' > "$MODE_DIR/empty-diff-scenario"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/review-calls"
BASE_BEFORE="$(git -C "$WORK" rev-parse refs/heads/develop)"
REMOTE_BEFORE="$(git -C "$BARE" rev-parse develop)"
run_ticket "$WORK" "$TEST_TMP/state-empty-diff.json"
assert_eq "$TICKET_RC" "3" "empty diff: exits 3"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "escalated" "empty diff: terminal escalated"
assert_eq "$(detail_field "$TICKET_OUT" reason)" "review diff is empty (0 files)" "empty diff: reason names the empty diff"
assert_eq "0" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "empty diff: review never called"
assert_eq "$(step_field "$TICKET_OUT" review status)" "skipped" "empty diff: review step skipped"
assert_eq "$(step_field "$TICKET_OUT" tests status)" "skipped" "empty diff: tests step skipped"
assert_eq "$(step_field "$TICKET_OUT" merge status)" "skipped" "empty diff: merge step skipped"
assert_eq "$BASE_BEFORE" "$(git -C "$WORK" rev-parse refs/heads/develop)" "empty diff: develop not merged"
assert_eq "$REMOTE_BEFORE" "$(git -C "$BARE" rev-parse develop)" "empty diff: remote develop unchanged"

# ---- 2. a real diff is reviewed and merged normally ----
make_repo has_diff
printf 'has_diff\n' > "$MODE_DIR/empty-diff-scenario"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/review-calls"
BASE_BEFORE="$(git -C "$WORK" rev-parse refs/heads/develop)"
run_ticket "$WORK" "$TEST_TMP/state-has-diff.json"
assert_eq "$TICKET_RC" "0" "has diff: exits 0"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "merged" "has diff: terminal merged"
assert_eq "1" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "has diff: review called once"
assert_eq "$(step_field "$TICKET_OUT" merge status)" "ok" "has diff: merge step ok"
assert_neq "$BASE_BEFORE" "$(git -C "$WORK" rev-parse refs/heads/develop)" "has diff: develop moved by the merge"

# ---- 3. git diff failure stops as a git error, not an empty diff ----
make_repo diff_fails
EMPTY_TREE="$(git -C "$WORK" hash-object -t tree /dev/null)"
UNRELATED_ROOT="$(git -C "$WORK" commit-tree "$EMPTY_TREE" -m "unrelated root")"
git -C "$WORK" update-ref refs/heads/feat/ticket "$UNRELATED_ROOT"
printf 'diff_fails\n' > "$MODE_DIR/empty-diff-scenario"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/review-calls"
BASE_BEFORE="$(git -C "$WORK" rev-parse refs/heads/develop)"
run_ticket "$WORK" "$TEST_TMP/state-diff-fails.json"
assert_eq "$TICKET_RC" "1" "git diff failure: exits 1"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "needs_fix" "git diff failure: terminal needs_fix"
assert_eq "$(detail_field "$TICKET_OUT" reason)" "git diff failed" "git diff failure: reason names git diff failure"
assert_neq "review diff is empty (0 files)" "$(detail_field "$TICKET_OUT" reason)" "git diff failure: not reported as empty diff"
assert_eq "0" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "git diff failure: review never called"
assert_eq "$(step_field "$TICKET_OUT" merge status)" "skipped" "git diff failure: merge step skipped"
assert_eq "$BASE_BEFORE" "$(git -C "$WORK" rev-parse refs/heads/develop)" "git diff failure: develop not merged"

# ---- 4. an exit before the run starts leaves nothing in TMPDIR ----
LEAK_TMP="$TEST_TMP/leak-tmp"
mkdir -p "$LEAK_TMP"
for bad in --help --no-such-flag; do
  TMPDIR="$LEAK_TMP" AUTOPILOT_FAST_ROOT=off bash "$SCRIPT" "$bad" >/dev/null 2>&1
  assert_neq "$?" "0" "early exit ($bad): refused"
done
assert_eq "$(find "$LEAK_TMP" -mindepth 1 | wc -l | tr -d ' ')" "0" "early exit: no temp file left behind"

finalize_test
