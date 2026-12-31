#!/usr/bin/env bash
# A first attempt commits, then dies (rc=1, timed_out); the same-branch re-dispatch answers
# no_op already_equivalent. The branch tip is the delivery: review it, test it, merge it.
# A third call here would be the partner seat failing to start (rc=1, no result JSON).
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

FAKE_HETERO="$TEST_TMP/fake-hetero-noop-branch.sh"
cat > "$FAKE_HETERO" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
n="$(cat "$TICKET_RUN_FAKE_MODE_DIR/hetero-calls" 2>/dev/null || echo 0)"; n=$((n + 1))
printf '%s' "$n" > "$TICKET_RUN_FAKE_MODE_DIR/hetero-calls"
kind="$(cat "$TICKET_RUN_FAKE_MODE_DIR/noop-kind" 2>/dev/null || echo already_equivalent)"
wt="$(cat "$TICKET_RUN_FAKE_MODE_DIR/noop-wt" 2>/dev/null || true)"
case "$n" in
  1) printf '{"status":"engine_unavailable","runner":"cc-shim","model":"qwen4-a3b","commit":null,"timed_out":true}\n' ;;
  2) printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","no_op_kind":"%s","commit":null,"worktree":"%s"}\n' "$kind" "$wt" ;;
  *) echo 'login-copy: login expired, engine not started' >&2 ;;
esac
exit 1
FAKE
chmod +x "$FAKE_HETERO"

printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"

calls() { cat "$MODE_DIR/hetero-calls" 2>/dev/null || echo 0; }
start_case() { # <label> — the base has advanced past the branch's fork point
  make_repo "$1"
  printf 'moved\n' > "$WORK/c.txt"
  git -C "$WORK" add c.txt
  git -C "$WORK" commit -qm moved
  git -C "$WORK" push -q origin develop
  rm -f "$MODE_DIR/hetero-calls" "$MODE_DIR/noop-kind" "$MODE_DIR/noop-wt"
}
run_case() { run_ticket "$WORK" "$TEST_TMP/state-$1.json" --impl-runner cc-shim --impl-model qwen4-a3b "${@:2}"; }

start_case ahead
run_case ahead
assert_eq "$TICKET_RC" "0" "branch ahead: exits 0"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "merged" "branch ahead: terminal merged"
assert_eq "$(calls)" "2" "branch ahead: no partner dispatch after already_equivalent"
assert_eq "$(step_field "$TICKET_OUT" review sha)" "$FEAT_SHA" "branch ahead: the branch tip was reviewed"
assert_eq "$(git -C "$WORK" merge-base --is-ancestor "$FEAT_SHA" develop; echo $?)" "0" "branch ahead: the tip is merged"

start_case only
run_case only --branch-only
assert_eq "$(jfield "$TICKET_OUT" terminal)" "branch_delivered" "branch only: delivers the branch"
assert_eq "$(jfield "$TICKET_OUT" commit)" "$FEAT_SHA" "branch only: names the tip"

unchanged() { # <label>
  assert_eq "$TICKET_RC" "1" "$1: exits 1"
  assert_eq "$(jfield "$TICKET_OUT" terminal)" "impl_failed" "$1: stays impl_failed"
  assert_eq "$(calls)" "3" "$1: the partner seat is still asked"
}

start_case empty
git -C "$WORK" branch -q -f feat/ticket develop
run_case empty
unchanged "no commit ahead"

start_case refused
printf 'refused' > "$MODE_DIR/noop-kind"
run_case refused
unchanged "refused"

start_case unclassified
printf 'unclassified' > "$MODE_DIR/noop-kind"
run_case unclassified
unchanged "unclassified"

start_case dirty
git -C "$WORK" worktree add -q "$TEST_TMP/dirty-wt" feat/ticket
printf 'half\n' > "$TEST_TMP/dirty-wt/half.txt"
printf '%s' "$TEST_TMP/dirty-wt" > "$MODE_DIR/noop-wt"
run_case dirty
unchanged "dirty worktree"

start_case hidden
git -C "$WORK" config status.showUntrackedFiles no
git -C "$WORK" worktree add -q "$TEST_TMP/hidden-wt" feat/ticket
printf 'half\n' > "$TEST_TMP/hidden-wt/half.txt"
printf '%s' "$TEST_TMP/hidden-wt" > "$MODE_DIR/noop-wt"
run_case hidden
unchanged "untracked work hidden by git config"

start_case twice
git -C "$WORK" worktree add -q "$TEST_TMP/twice-a" feat/ticket
git -C "$WORK" worktree add -q --force "$TEST_TMP/twice-b" feat/ticket
printf 'half\n' > "$TEST_TMP/twice-b/half.txt"
printf '%s' "$TEST_TMP/twice-a" > "$MODE_DIR/noop-wt"
run_case twice
unchanged "second worktree of the branch is dirty"

finalize_test
