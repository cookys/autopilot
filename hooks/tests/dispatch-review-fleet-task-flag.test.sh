#!/usr/bin/env bash
# 01M9K9EM79K96S5PTNVZQ6WQER: dispatch-review.sh --fleet-task + review_bind_upstream_task_from_head
# precedence. The binding function is extracted from the script with awk and eval'd (no review engine,
# no runner spawn): (a) flag value wins when cwd is not a repo; (b) when cwd is another repo the
# function walks up from --diff-file's directory and reads the trailer from the repo that owns the diff;
# (c) an already-exported AUTOPILOT_UPSTREAM_TASK_ID is never overwritten; (d) negative control: no
# trailer, no flag stays empty. Plus a direct run asserting `--fleet-task abc` exits 2.
# Every git call runs with cwd pinned into a sandbox dir and GIT_* env stripped (lib.sh already unset them).
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"

SCRIPT_SRC="$REPO_ROOT/scripts/dispatch-review.sh"
TASK_ID="01M9K9EM79K96S5PTNVZQ6WQER"
OTHER_ID="01ARZ3NDEKTSV4RRFFQ69G5FAV"

# Extract the binding function definitions from the script (no sourcing: the whole script would run).
FN_SRC="$TEST_TMP/bind-fn.sh"
{
  echo 'set -uo pipefail'
  awk '/^review_bind_upstream_task_from_head\(\) \{/,/^review_bind_upstream_task_from_head \|\| true$/' "$SCRIPT_SRC"
} > "$FN_SRC"
grep -q 'review_bind_upstream_task_from_head || true' "$FN_SRC" || fail "awk extraction of review_bind_upstream_task_from_head missed"

run_bind() { # runs the function in a subshell with env from the caller; prints the binding result
  bash -c ". '$FN_SRC' >/dev/null 2>&1; review_bind_upstream_task_from_head >/dev/null 2>&1 || true; printf '%s' \"\${AUTOPILOT_UPSTREAM_TASK_ID:-}\""
}

# --- sandbox repos -------------------------------------------------------------
# The harness sandbox pins protocol.*=never via GIT_CONFIG_KEY_*/GIT_CONFIG_VALUE_* env (same as
# ticket-run.test.sh): the fixture's local bare remote is a file path, so drop that lockdown.
unset GIT_ALLOW_PROTOCOL
for _i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do unset "GIT_CONFIG_KEY_${_i}" "GIT_CONFIG_VALUE_${_i}"; done
unset _i
unset GIT_CONFIG_COUNT

# The reviewed commit must live in a repo the FUNCTION can find through --diff-file, and that repo
# must NOT be an ancestor of cwd (else step (c) would find it first and (d) never fires). The host
# git forbids cross-repo object access between two independent `git init` repos, so the commit repo
# is built as a real clone (push to a bare remote, then clone) — the same shape as a developer's
# second checkout. REPO_TRULY holds the commit; REPO_OTHER is an unrelated empty repo used as cwd.
REPO_TRULY="$TEST_TMP/repo-with-commit"       # the clone that holds the reviewed commit
REPO_OTHER="$TEST_TMP/repo-other"             # a different, empty repo (cwd case)
NOT_REPO="$TEST_TMP/not-a-repo"               # plain directory: cwd is not a repo
mkdir -p "$REPO_OTHER" "$NOT_REPO"
git init -q "$TEST_TMP/repo-src"
git -C "$TEST_TMP/repo-src" -c user.name=test -c user.email=test-fixture -c core.hooksPath=/dev/null \
  commit -q --allow-empty -m "fix: something

Fleet-Task: $TASK_ID"
git init --bare -q "$TEST_TMP/repo-src.git"
git -C "$TEST_TMP/repo-src" push -q "$TEST_TMP/repo-src.git" "HEAD:refs/heads/$(git -C "$TEST_TMP/repo-src" symbolic-ref --short HEAD)"
git clone -q "$TEST_TMP/repo-src.git" "$REPO_TRULY"
REVIEWED_SHA="$(git -C "$REPO_TRULY" rev-parse HEAD)"
[ -n "$REVIEWED_SHA" ] && [ "$REVIEWED_SHA" != HEAD ] || fail "fixture: clone has no resolvable HEAD"
git -C "$REPO_OTHER" init -q

# diff file inside the repo that owns the reviewed commit (case b lookup anchor)
DIFF_IN_REPO="$REPO_TRULY/some.diff"
printf '+x\n' > "$DIFF_IN_REPO"

unset AUTOPILOT_UPSTREAM_TASK_ID FLEET_TASK_ARG HEAD_SHA DIFF_FILE

# (a) flag wins even when cwd is not a repo
out="$(cd "$NOT_REPO" && HEAD_SHA="$REVIEWED_SHA" FLEET_TASK_ARG="$TASK_ID" run_bind)"
assert_eq "$out" "$TASK_ID" "(a) --fleet-task value used when cwd is not a repo"
out="$(cd "$REPO_OTHER" && HEAD_SHA="$REVIEWED_SHA" FLEET_TASK_ARG="$OTHER_ID" run_bind)"
assert_eq "$out" "$OTHER_ID" "(a) --fleet-task value used verbatim even when a cwd repo could resolve the sha"

# (b) cwd is another repo; the sha is unknown there; lookup walks up from --diff-file's dir and
#     resolves the sha with git -C in the repo that holds the diff file (no alternates: the cwd step
#     must fail on its own so only the walk can produce the value).
out="$(cd "$REPO_OTHER" && HEAD_SHA="$REVIEWED_SHA" DIFF_FILE="$DIFF_IN_REPO" run_bind)"
assert_eq "$out" "$TASK_ID" "(b) trailer found via --diff-file's repo when cwd repo cannot resolve the sha"

# (b2) negative control for the walk: the diff file sits OUTSIDE every repo, so the up-walk finds
# no repo and stops. The cwd repo is empty and the alternate is NOT set, so nothing can resolve the
# sha and the binding stays empty — a pass here cannot be the walk leaking step (b)'s success.
DIFF_OUTSIDE="$NOT_REPO/plain.diff"
printf '+x\n' > "$DIFF_OUTSIDE"
out="$(cd "$REPO_OTHER" && HEAD_SHA="$REVIEWED_SHA" DIFF_FILE="$DIFF_OUTSIDE" run_bind)"
assert_eq "$out" "" "(b2) no repo reachable from --diff-file leaves binding empty"

# (c) an already-exported value is never overwritten (flag or cwd both lose)
out="$(cd "$REPO_TRULY" && AUTOPILOT_UPSTREAM_TASK_ID="$OTHER_ID" HEAD_SHA="$REVIEWED_SHA" FLEET_TASK_ARG="$TASK_ID" run_bind)"
assert_eq "$out" "$OTHER_ID" "(c) existing AUTOPILOT_UPSTREAM_TASK_ID wins over --fleet-task"
out="$(cd "$REPO_OTHER" && AUTOPILOT_UPSTREAM_TASK_ID="$OTHER_ID" HEAD_SHA="$REVIEWED_SHA" DIFF_FILE="$DIFF_IN_REPO" run_bind)"
assert_eq "$out" "$OTHER_ID" "(c) existing AUTOPILOT_UPSTREAM_TASK_ID wins over the --diff-file walk"

# (d) negative control: commit without trailer, no flag -> stays empty
REPO_NO_TRAILER="$TEST_TMP/repo-no-trailer"
mkdir -p "$REPO_NO_TRAILER"
git -C "$REPO_NO_TRAILER" init -q
git -C "$REPO_NO_TRAILER" -c user.name=test -c user.email=test-fixture commit -q --allow-empty -m "chore: no trailer here"
NO_TRAILER_SHA="$(git -C "$REPO_NO_TRAILER" rev-parse HEAD)"
out="$(cd "$NOT_REPO" && HEAD_SHA="$NO_TRAILER_SHA" run_bind)"
assert_eq "$out" "" "(d) no trailer and no --fleet-task leaves the binding empty"
out="$(cd "$REPO_TRULY" && HEAD_SHA="$NO_TRAILER_SHA" run_bind)"
assert_eq "$out" "" "(d) sha from another repo with no trailer leaves the binding empty"

# --- direct run: malformed --fleet-task must exit 2 before any spawn -------------
# Validation happens in the arg loop, before any runner is needed; `--runner bogus` would die later
# with a different code, so keep it a valid shape and let only the flag be wrong.
rm -f "$TEST_TMP/malformed.out" "$TEST_TMP/malformed.err"
timeout 60 bash "$SCRIPT" --runner codex --model fixture --diff-file "$DIFF" --fleet-task abc \
  >"$TEST_TMP/malformed.out" 2>"$TEST_TMP/malformed.err" </dev/null
rc=$?
assert_eq "$rc" 2 "--fleet-task abc exits 2"
assert_contains "$(cat "$TEST_TMP/malformed.err")" "--fleet-task" "exit-2 message names --fleet-task"
# a well-formed id passes validation (the run may die later on the bogus model; that is not this check)
timeout 60 bash "$SCRIPT" --runner codex --model fixture --diff-file "$DIFF" --fleet-task "$TASK_ID" \
  >/dev/null 2>&1 </dev/null
rc_ok=$?
[ "$rc_ok" != 2 ] || fail "well-formed --fleet-task must not exit 2 (got 2)"

# An empty diff is refused before any reviewer runs and leaves no manifest, so the head stays reviewable.
: > "$TEST_TMP/empty.diff"
EMPTY_RUNS="$TEST_TMP/empty-runs"
SPY="$TEST_TMP/codex-spy"; SPY_MARK="$TEST_TMP/codex-spy.called"
printf '#!/bin/sh\n: > "%s"\nexit 0\n' "$SPY_MARK" > "$SPY"; chmod +x "$SPY"
AUTOPILOT_DISPATCH_RUNS_DIR="$EMPTY_RUNS" timeout 60 bash "$SCRIPT" --runner codex --bin "$SPY" --model fixture \
  --diff-file "$TEST_TMP/empty.diff" --fleet-task "$TASK_ID" >"$TEST_TMP/empty.out" 2>"$TEST_TMP/empty.err" </dev/null
assert_eq "$?" 2 "empty diff exits 2"
[ ! -e "$SPY_MARK" ] || fail "empty diff must not launch the reviewer"
assert_contains "$(cat "$TEST_TMP/empty.out" "$TEST_TMP/empty.err")" "--diff-file is empty" "empty diff names the reason"
assert_eq "$(grep -ls '"final_status": *"reviewed"' "$EMPTY_RUNS"/*.manifest.json 2>/dev/null | wc -l)" 0 "empty diff records no review"

finalize_test