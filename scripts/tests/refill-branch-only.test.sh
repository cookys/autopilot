#!/usr/bin/env bash
# scripts/tests/refill-branch-only.test.sh — dispatch-refill 自動補位只交分支
# Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C
#
#   auto-dry-run-branch-only    自動入口的 dry-run would-dispatch 參數含 --branch-only
#   auto-dispatch-branch-only   自動入口實際派出的 ticket-run 參數含 --branch-only
#   manual-no-branch-only       --manual 派出的參數不含 --branch-only
#   branch-delivered-holds      上一輪 branch_delivered 的單，下一輪不再派（reason=branch_delivered）
#   hold-negative-control       反向對照：同一紀錄 terminal=merged 時照常派
#   newest-record-across-runs-dirs  跨 runs 目錄只認最新一筆：舊 branch_delivered＋新 merged 不扣住；反過來扣住
#
# The fleet binary and ticket-run are fakes (the dispatch-refill.test.sh stub shape); no real
# fleet, no real ticket and no real engine is contacted. Scratch lives under TEST_TMP, which
# hooks/tests/lib.sh allocates OUTSIDE the worktree.
. "$(dirname "$0")/../../hooks/tests/lib.sh"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/state" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TEST_TMP/repo"
# The classic single-shot path reads the local gateway's free slots before the lease.
export AUTOPILOT_LOCAL_SLOTS_CMD="printf '{\"free\":9,\"draining\":false}'"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet" DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/ticket" DISPATCH_REFILL_RESOLVE_DISPATCH="$TEST_TMP/resolve"
git -C "$TEST_TMP/repo" init -q
git -C "$TEST_TMP/repo" -c user.name=test -c user.email=t@t commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo" update-ref refs/remotes/origin/develop HEAD

# The ticket-run fake records its argv; the dry-run prints the would-dispatch line.
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
all="$*"   # the whole argv: the --out scan below shifts it away
while [ "$#" -gt 0 ]; do
  if [ "$1" = --out ] && [ "$#" -ge 2 ]; then
    printf '%s' '{"terminal":"merged"}' > "$2"
    break
  fi
  shift
done
printf '%s\n' "$all" > "$HOME/args"
STUB
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"local","model":"qwen-local"}'
STUB
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","title":"test","state":"open","priority":"P1","refill_ok":true}]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
  'task show') echo '{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","title":"test","state":"open","revision":"rev-branchonly","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN" "$DISPATCH_REFILL_RESOLVE_DISPATCH" "$DISPATCH_REFILL_TICKET_RUN"
wait_nonempty() {
  local file="$1" i
  for ((i=0; i<50; i++)); do
    [ -s "$file" ] && return 0
    sleep 0.1
  done
  return 1
}

# ---- auto-dry-run-branch-only ------------------------------------------------------------
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'auto dry-run exits 0'
assert_contains "$out" 'would dispatch' 'auto dry-run prints the would-dispatch line'
assert_contains "$out" '--branch-only' 'auto dry-run ticket-run args include --branch-only'

# ---- auto-dispatch-branch-only -----------------------------------------------------------
rm -f "$HOME/args"
bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" >/dev/null 2>&1
wait_nonempty "$HOME/args" || echo "timed out waiting for ticket arguments" >&2
assert_contains "$(cat "$HOME/args" 2>/dev/null)" '--branch-only' 'auto dispatch ticket-run args include --branch-only'
# Let the detached wrapper finish before the next case: its ticket-run child writes the same
# $HOME/args file, and a racing writer would poison the following assertions.
sleep 2

# ---- manual-no-branch-only ---------------------------------------------------------------
# The dry-run print is the round's own ticket-run arg assembly: with --manual it must NOT
# carry --branch-only (a human dispatch rides the full pipeline), unlike the auto cases above.
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01AAAAAAAAAAAAAAAAAAAAAAAA --manual --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'manual dry-run exits 0'
assert_contains "$out" 'would dispatch' 'manual dry-run prints the would-dispatch line'
assert_contains "$out" '--fleet-task 01AAAAAAAAAAAAAAAAAAAAAAAA' 'manual dry-run names the pinned ticket'
assert_not_contains "$out" '--branch-only' 'manual dry-run ticket-run args do NOT include --branch-only'

rm -f "$HOME/args"
bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01AAAAAAAAAAAAAAAAAAAAAAAA --manual >/dev/null 2>&1
wait_nonempty "$HOME/args" || echo "timed out waiting for manual ticket arguments" >&2
assert_contains "$(cat "$HOME/args" 2>/dev/null)" '--fleet-task 01AAAAAAAAAAAAAAAAAAAAAAAA' 'manual dispatch really calls ticket-run'
assert_not_contains "$(cat "$HOME/args" 2>/dev/null)" '--branch-only' 'manual dispatch ticket-run args do NOT include --branch-only'
sleep 2

# ---- branch-delivered-holds --------------------------------------------------------------
# The run's own --out under the runs dir records terminal=branch_delivered: the next auto
# round must not re-dispatch the ticket (reason=branch_delivered printed, nothing dispatched).
printf '%s\n' '{"terminal":"branch_delivered","branch":"feat/auto-aaaaaaaa","commit":"0123456789abcdef0123456789abcdef01234567"}' \
  > "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-01AAAAAAAAAAAAAAAAAAAAAAAA.json"
rm -f "$HOME/args"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'held dry-run exits 0'
assert_contains "$out" 'reason=branch_delivered' 'branch-delivered ticket is skipped with the reason'
assert_not_contains "$out" 'would dispatch' 'branch-delivered ticket is not re-dispatched'

# ---- hold-negative-control ---------------------------------------------------------------
# 反向對照：同一紀錄 terminal=merged（完整管線跑完的單）不擋——照常進入 would-dispatch。
printf '%s\n' '{"terminal":"merged","branch":"feat/auto-aaaaaaaa","commit":"0123456789abcdef0123456789abcdef01234567"}' \
  > "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-01AAAAAAAAAAAAAAAAAAAAAAAA.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'negative-control dry-run exits 0'
assert_contains "$out" 'would dispatch' 'a merged-terminal record does not hold the pick'
assert_not_contains "$out" 'reason=branch_delivered' 'no branch_delivered skip on a merged record'

# ---- newest-record-across-runs-dirs --------------------------------------------------------
# Two runs dirs (the AUTOPILOT_REFILL_DISPATCH_RUN_DIRS seam): only the NEWEST record decides
# the hold — by the record's own time field (its steps' ISO instants), file mtime only when a
# record carries no time field. A stale branch_delivered in an old dir must not hold a ticket
# whose newest record is merged (the branch already landed); the reverse must hold.
# write_record <dir> <terminal> <started-iso> <ended-iso> — one refill record, ticket-run shape.
write_record() {
  node -e '
    const fs = require("fs"), path = require("path");
    const [dir, terminal, start, end] = process.argv.slice(1);
    const doc = {
      terminal,
      branch: "feat/auto-aaaaaaaa",
      commit: "0123456789abcdef0123456789abcdef01234567",
      steps: [{ step: "impl", status: "ok", sha: null, log: null, started_at: start, ended_at: end }],
    };
    fs.writeFileSync(path.join(dir, "refill-01AAAAAAAAAAAAAAAAAAAAAAAA.json"), JSON.stringify(doc, null, 2) + "\n");
  ' "$1" "$2" "$3" "$4"
}
rm -rf "$TEST_TMP/runs-old" "$TEST_TMP/runs-new"
mkdir -p "$TEST_TMP/runs-old" "$TEST_TMP/runs-new"
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-old:$TEST_TMP/runs-new"

# (a) old dir branch_delivered + new dir merged → NOT held (red on the pre-fix code, which
# held on ANY dir's branch_delivered and stuck this ticket forever).
write_record "$TEST_TMP/runs-old" branch_delivered 2026-12-20T00:00:00Z 2026-12-20T01:00:00Z
write_record "$TEST_TMP/runs-new" merged 2026-12-28T00:00:00Z 2026-12-28T01:00:00Z
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'newest-merged dry-run exits 0'
assert_contains "$out" 'would dispatch' 'a newer merged record releases a stale branch_delivered hold'
assert_not_contains "$out" 'reason=branch_delivered' 'a stale branch_delivered in an old runs dir does not hold'

# (b) reversed: old dir merged + new dir branch_delivered → HELD (a freshly delivered branch
# holds re-dispatch even when an older merged record exists).
write_record "$TEST_TMP/runs-old" merged 2026-12-20T00:00:00Z 2026-12-20T01:00:00Z
write_record "$TEST_TMP/runs-new" branch_delivered 2026-12-28T00:00:00Z 2026-12-28T01:00:00Z
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'newest-branch-delivered dry-run exits 0'
assert_contains "$out" 'reason=branch_delivered' 'a newer branch_delivered record holds despite an older merged record'
assert_not_contains "$out" 'would dispatch' 'a newest branch_delivered ticket is not re-dispatched'

# (c) same whole-second step stamps: the later-written file wins, whatever the dir order.
write_record "$TEST_TMP/runs-old" merged 2026-12-28T00:00:00Z 2026-12-28T01:00:00Z
write_record "$TEST_TMP/runs-new" branch_delivered 2026-12-28T00:00:00Z 2026-12-28T01:00:00Z
touch -d '2026-12-28 01:00:00.1' "$TEST_TMP/runs-old/refill-01AAAAAAAAAAAAAAAAAAAAAAAA.json"
touch -d '2026-12-28 01:00:00.9' "$TEST_TMP/runs-new/refill-01AAAAAAAAAAAAAAAAAAAAAAAA.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"
assert_contains "$out" 'reason=branch_delivered' 'a same-second tie is broken by the later file write'

finalize_test
