#!/usr/bin/env bash
# scripts/tests/ticket-run-branch-only.test.sh — ticket-run --branch-only（自動補位只交分支）
# Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C
#
#   branch-only-commits-and-stops     --branch-only：impl 成功即終結 branch_delivered，
#                                     review/merge/push 全不跑，受影響測試只回報，單上留註記
#   branch-only-negative-control      反向對照：不帶旗標時仍走 review→merge（terminal merged）
#   branch-only-refuses-from-branch   與 --from-branch 併用是用法錯誤（exit 2）
#   branch-only-dry-run               --dry-run 印出不審、不併、不推
#   branch-only-impl-failed           impl 沒成功時行為與現在相同（terminal impl_failed）
#
# Every external rail (dispatch-hetero, dispatch-review, affected-suites, resolve-dispatch,
# fleet) is a fake executable from hooks/tests/lib/ticket-run-prelude.sh; no real ticket, no
# real merge, no real engine and no real fleet is contacted. Scratch lives under TEST_TMP,
# which hooks/tests/lib.sh allocates OUTSIDE the worktree.
__HERE="$(cd "$(dirname "$0")/../.." && pwd)"
export TEST_NAME="ticket-run-branch-only"
SCRIPT="$__HERE/scripts/ticket-run.sh"
. "$__HERE/hooks/tests/lib.sh"
. "$__HERE/hooks/tests/lib/ticket-run-prelude.sh"

# review_calls — the prelude's fake review counter (run_ticket resets it): "0" means the
# review step never ran.
review_calls() { cat "$MODE_DIR/review-calls" 2>/dev/null || printf '0'; }
# suites_called — only the fake suites writes the SHOW_CURRENT marker into the shared
# fake-args file; the fake hetero never does. Prints yes/no.
suites_called() {
  if grep -q 'SHOW_CURRENT' "$TEST_TMP/fake-args.txt" 2>/dev/null; then printf 'yes'; else printf 'no'; fi
}
# set_mode <mode> — the fake hetero's answer for the next run.
set_mode() { printf '%s' "$1" > "$MODE_DIR/hetero"; }

# ---- branch-only-commits-and-stops -------------------------------------------------------
# impl 成功（分支上有提交）→ 終結 branch_delivered，帶分支名與提交 sha，exit 0；
# review、merge、push 全不跑（測試照跑只回報）；單上留一則 [auto-refill] 分支已交 註記；不結單。
make_repo bo
DEVELOP_BEFORE="$(git -C "$WORK" rev-parse develop)"
OUT="$TEST_TMP/bo-out.json"
set_mode committed
export TICKET_RUN_BRANCH_TEST_WAIT=1
run_ticket "$WORK" "$OUT" --branch-only
assert_eq "$TICKET_RC" '0' 'branch-only: the run exits 0'
assert_contains "$TICKET_OUT" '"terminal": "branch_delivered"' 'branch-only: terminal is branch_delivered'
assert_contains "$TICKET_OUT" '"branch": "feat/ticket"' 'branch-only: state carries the branch name'
BO_SHA="$(jfield "$TICKET_OUT" commit)"
assert_eq "$BO_SHA" "$(git -C "$WORK" rev-parse feat/ticket)" 'branch-only: state commit is the branch tip (a commit is on the branch)'
assert_eq "$(review_calls)" '0' 'branch-only: review never ran'
assert_eq "$(suites_called)" 'yes' 'branch-only: affected tests run for the report'
assert_contains "$(fleet_log)" '測試：沒驗到' 'branch-only: a selector that ran no suite says so'
assert_eq "$(git -C "$WORK" rev-parse develop)" "$DEVELOP_BEFORE" 'branch-only: develop did not move (no merge)'
assert_eq "$(git -C "$BARE" rev-parse develop 2>/dev/null)" "$DEVELOP_BEFORE" 'branch-only: nothing pushed'
FLEET_LOG="$(fleet_log)"
assert_contains "$FLEET_LOG" '分支已交：feat/ticket' 'branch-only: the [auto-refill] comment names the branch'
assert_contains "$FLEET_LOG" '未審未併' 'branch-only: the comment says unreviewed and unmerged'
BO_SHA7="${BO_SHA:0:7}"
assert_contains "$FLEET_LOG" "$BO_SHA7" 'branch-only: the comment carries the 7-char sha'
assert_not_contains "$FLEET_LOG" 'task result' 'branch-only: the ticket is not closed (no task result write)'

# ---- branch-only-negative-control --------------------------------------------------------
# 反向對照：同一棵樁、不帶旗標 → review 跑了、develop 前進（合併）、terminal merged。
make_repo nc
DEVELOP_BEFORE="$(git -C "$WORK" rev-parse develop)"
OUT="$TEST_TMP/nc-out.json"
set_mode committed
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$OUT"
assert_eq "$TICKET_RC" '0' 'negative control: the full run exits 0'
assert_contains "$TICKET_OUT" '"terminal": "merged"' 'negative control: terminal is merged'
assert_neq "$(review_calls)" '0' 'negative control: review ran'
assert_eq "$(suites_called)" 'yes' 'negative control: tests ran'
assert_neq "$(git -C "$WORK" rev-parse develop)" "$DEVELOP_BEFORE" 'negative control: develop moved (merge)'

# ---- branch-only-refuses-from-branch -----------------------------------------------------
make_repo rf
OUT="$TEST_TMP/rf-out.json"
run_ticket "$WORK" "$OUT" --branch-only --from-branch feat/ticket
assert_eq "$TICKET_RC" '2' 'branch-only + --from-branch is a usage error (exit 2)'
assert_contains "$TICKET_ERR" 'cannot be combined with --from-branch' 'the refusal names the flag conflict'

# ---- branch-only-dry-run -----------------------------------------------------------------
make_repo dr
OUT="$TEST_TMP/dr-out.json"
set_mode committed
run_ticket "$WORK" "$OUT" --branch-only --dry-run
assert_eq "$TICKET_RC" '0' 'dry-run exits 0'
assert_contains "$TICKET_ERR" '不審、不併、不推' 'dry-run prints 不審、不併、不推'
assert_contains "$TICKET_OUT" '"terminal": "dry_run"' 'dry-run terminal is dry_run'
assert_not_contains "$TICKET_ERR" '[dry-run] review' 'dry-run prints no review command line'
assert_not_contains "$TICKET_ERR" '[dry-run] merge' 'dry-run prints no merge command line'

# ---- branch-only-impl-failed -------------------------------------------------------------
# impl 沒成功時行為與現在相同：terminal impl_failed，exit 1。
make_repo ifl
OUT="$TEST_TMP/ifl-out.json"
set_mode dirty
run_ticket "$WORK" "$OUT" --branch-only
assert_eq "$TICKET_RC" '1' 'impl failure under --branch-only exits 1'
assert_contains "$TICKET_OUT" '"terminal": "impl_failed"' 'impl failure under --branch-only stays impl_failed'
assert_eq "$(review_calls)" '0' 'impl failure under --branch-only never reaches review'

echo "PASS [$TEST_NAME]"
