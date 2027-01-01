#!/usr/bin/env bash
# scripts/tests/ticket-run-branch-tests.test.sh — 只交分支時，受影響測試有跑、有回報
# Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C
#
#   suites-green / -new-red / -old-red   結果另貼一則；紅的跟底版比，既有的不算到分支頭上
#   suites-none          沒測試可跑：「只查了語法」或「沒驗到：原因」
#   suites-detached      ticket-run 不等測試跑完就結束（不占派工名額）；整個包裝（node＋結果
#                        補註）在自己的 session，不隨派工程序群死亡
#   suites-json-fail     --json 選題失敗或解析不出：全綠也不得報測試過（涵蓋範圍確認不到）
#   suites-timeout       rc 124 的 suite 是逾時未驗到，不是紅
#   suites-base-timeout  底版重播被切斷：「底版跑不起來」，不用已跑部分斷言新增紅
#   suites-base-td       底版重播有逾時題（was.timeout 非空）、runner 退出碼 0：底版未跑完，
#                        不分得出新增；原因是逾時，不是 rc=0
#   suites-base-budget   底版重播有超預算沒跑（skipped_for_budget>0）：不完整，不判定新舊
#   suites-syntax-timeout  共享預算在語法檢查前用盡：「沒驗到：逾時」，不是「只查了語法」
#   state-dir-unwritable 狀態目錄不可寫：同步貼「啟動不了」，不許諾永遠不來的下一則
#   wrapper-write-fail   包裝腳本寫入失敗（路徑先被佔成目錄）：父程序同步貼一則
#                        「沒驗到：無法寫入測試包裝腳本」，不啟動殘缺包裝；仍 exit 0、交分支
#   fleet-shaped         courier-test.sh 在隔離裡跑：家目錄、席位變數讀不到；新增紅／既有紅／
#                        編不起來／逾時／底版逾時
#   hangar-shaped        走 bin/tests-affected.sh；沒有 bats 就是「沒驗到」；全 SKIP 不算過；
#                        題名撞名用 檔::題 身分；底版只跑完一部分算「底版跑不起來」；底版全
#                        SKIP 不接受比較（不算完整底版）
#
# All rails are fakes (hooks/tests/lib/ticket-run-prelude.sh plus the stubs below); no real
# cargo, ticket, engine or fleet. isolated-run.sh is faked too (a test already runs inside it and
# cannot nest one): the fake records what it was asked for.

__HERE="$(cd "$(dirname "$0")/../.." && pwd)"
export TEST_NAME="ticket-run-branch-tests"
SCRIPT="$__HERE/scripts/ticket-run.sh"
. "$__HERE/hooks/tests/lib.sh"
. "$__HERE/hooks/tests/lib/ticket-run-prelude.sh"

export AUTOPILOT_BRANCH_TEST_SCRATCH="$TEST_TMP/scratch"
export AUTOPILOT_BRANCH_TEST_STATE_DIR="$TEST_TMP/bt-state"
mkdir -p "$AUTOPILOT_BRANCH_TEST_SCRATCH"

# The prelude's fake suites prints rc lines only for reds; this one answers per REPORT_MODE.
# --files is the base replay: it runs the saved list in the base tree through this same
# (fake) runner, exactly like affected-suites --files --run would.
cat > "$FAKE_SUITES" <<'EOF'
const fs = require('fs');
const { spawnSync } = require('child_process');
const mode = fs.readFileSync(process.env.TICKET_RUN_FAKE_MODE_DIR + '/suites', 'utf8').trim();
const out = (s) => process.stdout.write(s);
if (process.argv.includes('--files')) {
  if (mode === 'red-base-timeout') process.exit(124); // the whole base replay is killed
  const i = process.argv.indexOf('--files');
  const files = [];
  for (let k = i + 1; k < process.argv.length && !process.argv[k].startsWith('--'); k++) files.push(process.argv[k]);
  if (mode === 'base-td') {
    // The base replay carries a timed-out suite: unverified, not a pre-existing red.
    for (const f of files) out(`rc=124 ${f}\n`);
    out(`summary: ${files.length} run, 0 failed\n`);
    process.exit(0);
  }
  if (mode === 'base-budget') {
    // The base replay skipped suites for budget: it did not finish what it was asked.
    for (const f of files) out(`rc=1 ${f}\n`);
    out(`summary: ${files.length} run, ${files.length} failed\n`);
    out('skipped_for_budget: 3\n');
    process.exit(1);
  }
  let failed = 0;
  for (const f of files) {
    const r = spawnSync(f.endsWith('.js') ? 'node' : 'bash', f.endsWith('.js') ? ['--test', f] : [f], { cwd: process.cwd() });
    const rc = r.status === null ? 137 : r.status;
    if (rc !== 0) failed += 1;
    out(`rc=${rc} ${f}\n`);
  }
  out(`summary: ${files.length} run, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}
if (process.argv.includes('--json')) {
  if (mode === 'jsonfail') process.exit(3); // the --json selection call itself failed
  if (mode === 'jsonbroken') { out('no document here\n'); process.exit(0); }
  const unreferenced = mode === 'uncovered' ? ['orphan.sh'] : [];
  // slowempty burns most of the shared budget here (the --run call that follows leaves the
  // syntax loop an exhausted deadline).
  if (mode === 'slowempty') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1000, (Number(process.env.TICKET_RUN_BRANCH_TEST_TIMEOUT || 10) - 1.5) * 1000));
  out('fast-gate: plan\n' + JSON.stringify({ unreferenced }, null, 2) + '\n');
  process.exit(0);
}
if (mode === 'slowempty') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  out('summary: 0 run, 0 failed\n');
  process.exit(0);
}
if (mode === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
if (mode === 'timeout') { out('rc=0 a.test.sh\nrc=124 b.test.sh\nsummary: 2 run, 0 failed\n'); process.exit(1); }
if (mode === 'green' || mode === 'slow' || mode === 'uncovered' || mode === 'jsonfail' || mode === 'jsonbroken') out('rc=0 a.test.sh\nrc=0 b.test.js\nsummary: 2 run, 0 failed\n');
if (mode === 'red' || mode === 'red-base-timeout' || mode === 'base-td' || mode === 'base-budget') { out('rc=0 a.test.sh\nrc=1 b.test.sh\nsummary: 2 run, 1 failed\n'); process.exit(1); }
if (mode === 'none') { out('empty suites is not a pass: not every changed file is documentation\nsummary: 0 run, 1 failed\n'); process.exit(1); }
EOF

run_mode() { # <repo-name> <suites-mode>
  make_repo "$1"
  printf 'committed' > "$MODE_DIR/hetero"
  printf '%s\n' "$2" > "$MODE_DIR/suites"
  TICKET_RUN_BRANCH_TEST_WAIT="${WAIT:-1}" run_ticket "$WORK" "$TEST_TMP/$1-out.json" --branch-only
}

run_mode sg green
assert_eq "$TICKET_RC" '0' 'green: exits 0'
assert_contains "$(fleet_log)" '沒驗到：測試另行在跑' 'green: delivery comment claims nothing yet'
assert_contains "$(fleet_log)" '測試：測試過（2 題，以測試檔計）' 'green: result comment carries the count'

run_mode sr red
assert_eq "$TICKET_RC" '0' 'new red: still exits 0 (report only)'
assert_contains "$TICKET_OUT" '"terminal": "branch_delivered"' 'new red: branch still delivered'
assert_contains "$(fleet_log)" '新增紅 1 支測試檔（共跑 2，不算測試過）' 'new red: counted against the branch'
assert_not_contains "$(fleet_log)" '測試：測試過' 'new red: not reported as passed'

make_repo so
printf 'exit 1\n' > "$WORK/b.test.sh"
git -C "$WORK" add b.test.sh && git -C "$WORK" commit -qm 'base already red'
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket && git -C "$WORK" merge -q --no-edit develop && git -C "$WORK" checkout -q develop
printf 'committed' > "$MODE_DIR/hetero"
printf 'red\n' > "$MODE_DIR/suites"
TICKET_RUN_BRANCH_TEST_WAIT=1 run_ticket "$WORK" "$TEST_TMP/so-out.json" --branch-only
assert_contains "$(fleet_log)" '沒有新增紅，底版本來就紅 1 支測試檔' 'old red: not charged to the branch'
assert_not_contains "$(fleet_log)" '測試：測試過' 'old red: still not reported as passed'

run_mode su uncovered
assert_contains "$(fleet_log)" '測試：沒驗到：1 個改動檔挑不到測試（其餘 2 支沒紅）' 'uncovered: green always-run suites do not pass the change'
assert_not_contains "$(fleet_log)" '測試：測試過' 'uncovered: not reported as passed'

run_mode sn none
assert_eq "$TICKET_RC" '0' 'none: exits 0'
assert_contains "$(fleet_log)" '測試：沒驗到：這次改動選不到任何測試' 'none: says nothing was verified'

WAIT=0 run_mode sd slow
assert_eq "$TICKET_RC" '0' 'detached: exits 0'
assert_not_contains "$(fleet_log)" '測試：測試過' 'detached: ticket-run returned before the tests ended'
# The WHOLE wrapper — the node run and the post-exit result check — must be launched under
# setsid nohup with its own three-way redirect: a wrapper left in this run's process group
# dies with the slot and the missing-result check never fires.
SCRIPT_TEXT="$(cat "$SCRIPT")"
assert_contains "$SCRIPT_TEXT" 'setsid nohup bash "$_bt_wrapper" "${_bt_args[@]}" </dev/null >/dev/null 2>>"$TESTS_LOG.err" &' 'detached: the whole wrapper is launched under setsid nohup and redirected at launch'
assert_contains "$SCRIPT_TEXT" 'disown 2>/dev/null || true' 'detached: the wrapper is disowned'
# Behaviour: the report's node is still alive after ticket-run returned, and its parent — the
# wrapper — is its own process-group leader (a new session). In the old shape only node was
# setsid'd and the wrapper subshell shared this run's process group. Match node specifically:
# the wrapper's own command line also carries branch-test-report.js (as bash's first arg).
_bt_node=""
for _ in $(seq 20); do
  _bt_node="$(pgrep -f '^node .*branch-test-report\.js' 2>/dev/null | head -1)"
  [ -n "$_bt_node" ] && break
  sleep 0.5
done
assert_neq "$_bt_node" '' 'detached: the report is still running after ticket-run returned'
_bt_wrap=""
[ -n "$_bt_node" ] && _bt_wrap="$(ps -o ppid= -p "$_bt_node" | tr -d '[:space:]')"
assert_neq "$_bt_wrap" '' 'detached: the report has a live wrapper parent'
[ -n "$_bt_wrap" ] && assert_eq "$(ps -o pgrp= -p "$_bt_wrap" | tr -d '[:space:]')" "$_bt_wrap" 'detached: the wrapper is its own process-group leader (own session, outlives the run)'
for _ in $(seq 60); do case "$(fleet_log)" in *'測試：測試過'*) break ;; esac; sleep 1; done
assert_contains "$(fleet_log)" '測試：測試過（2 題' 'detached: the result comment arrives later'

# ---- coverage is fail-closed -----------------------------------------------------------------
# The --json document is the coverage proof: a call that fails or a document that cannot be
# parsed leaves coverage unknown, and a green run over unknown coverage is not 測試過.
run_mode sjf jsonfail
assert_contains "$(fleet_log)" '測試：沒驗到：涵蓋範圍確認不到（其餘 2 支沒紅）' 'jsonfail: a failed --json selection is not a pass'
assert_not_contains "$(fleet_log)" '測試：測試過' 'jsonfail: not reported as passed'

run_mode sjb jsonbroken
assert_contains "$(fleet_log)" '測試：沒驗到：涵蓋範圍確認不到（其餘 2 支沒紅）' 'jsonbroken: an unparseable document is not a pass'
assert_not_contains "$(fleet_log)" '測試：測試過' 'jsonbroken: not reported as passed'

# A suite killed by its cap (rc 124) is unverified, never red — green or red alike it must not
# become 新增紅 on its own.
run_mode stt timeout
assert_contains "$(fleet_log)" '1 支逾時未驗到' 'timeout: the timed-out suite is named'
assert_contains "$(fleet_log)" '測試：沒驗到' 'timeout: says nothing was verified'
assert_not_contains "$(fleet_log)" '新增紅' 'timeout: not charged as a new red'
assert_not_contains "$(fleet_log)" '測試：測試過' 'timeout: not reported as passed'

# The base replay is the same list through the same runner; killed mid-replay it answers
# 底版跑不起來, and the already-run part may not assert 新增紅. (The red file must exist on
# the base so the replay actually starts.)
make_repo srt
printf 'exit 1\n' > "$WORK/b.test.sh"
git -C "$WORK" add b.test.sh && git -C "$WORK" commit -qm 'base already red'
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket && git -C "$WORK" merge -q --no-edit develop && git -C "$WORK" checkout -q develop
printf 'committed' > "$MODE_DIR/hetero"
printf 'red-base-timeout\n' > "$MODE_DIR/suites"
TICKET_RUN_BRANCH_TEST_WAIT=1 run_ticket "$WORK" "$TEST_TMP/srt-out.json" --branch-only
assert_contains "$(fleet_log)" '紅 1 支測試檔（共跑 2；沒驗到：底版跑不起來，逾時，分不出新增）' 'base timeout: the partial base cannot answer what was already red'
assert_not_contains "$(fleet_log)" '新增紅' 'base timeout: not charged as a new red'

# A base replay that carries a timed-out suite (was.timeout non-empty) did not finish: it may
# not answer what was already red — neither 新增紅 nor 沒有新增紅 (a timeout is unverified,
# never a pre-existing red).
make_repo srtt
printf 'exit 1\n' > "$WORK/b.test.sh"
git -C "$WORK" add b.test.sh && git -C "$WORK" commit -qm 'base already red'
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket && git -C "$WORK" merge -q --no-edit develop && git -C "$WORK" checkout -q develop
printf 'committed' > "$MODE_DIR/hetero"
printf 'base-td\n' > "$MODE_DIR/suites"
TICKET_RUN_BRANCH_TEST_WAIT=1 run_ticket "$WORK" "$TEST_TMP/srtt-out.json" --branch-only
assert_contains "$(fleet_log)" '沒驗到：底版跑不起來' 'base timeout-suite: a base replay with a timed-out suite cannot answer'
# The replay runner exited 0 but its single suite timed out (rc=124): the reason is 逾時,
# never rc=0 — a green exit over an unfinished base says nothing.
assert_contains "$(fleet_log)" '底版跑不起來，逾時' 'base timeout-suite: a runner exit 0 with a timed-out suite says 逾時'
assert_not_contains "$(fleet_log)" 'rc=0' 'base timeout-suite: the runner exit is not reported as rc=0'
assert_not_contains "$(fleet_log)" '沒有新增紅' 'base timeout-suite: a timed-out base is not 沒有新增紅'
assert_not_contains "$(fleet_log)" '新增紅' 'base timeout-suite: no new red is asserted'

# A base replay that skipped suites for budget (skipped_for_budget > 0) did not run everything
# it was asked: partial, never 新增紅 and never 沒有新增紅.
make_repo srtb
printf 'exit 1\n' > "$WORK/b.test.sh"
git -C "$WORK" add b.test.sh && git -C "$WORK" commit -qm 'base already red'
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket && git -C "$WORK" merge -q --no-edit develop && git -C "$WORK" checkout -q develop
printf 'committed' > "$MODE_DIR/hetero"
printf 'base-budget\n' > "$MODE_DIR/suites"
TICKET_RUN_BRANCH_TEST_WAIT=1 run_ticket "$WORK" "$TEST_TMP/srtb-out.json" --branch-only
assert_contains "$(fleet_log)" '沒驗到：底版跑不起來' 'base budget: a base replay that skipped suites for budget cannot answer'
assert_not_contains "$(fleet_log)" '新增紅' 'base budget: no red verdict is asserted'

# The state dir must hold the report's log/result: if it cannot be created, the delivery says
# 啟動不了 now instead of promising a result comment that never comes.
make_repo sl
printf 'committed' > "$MODE_DIR/hetero"
printf 'green' > "$MODE_DIR/suites"
touch "$TEST_TMP/bt-ro"
AUTOPILOT_BRANCH_TEST_STATE_DIR="$TEST_TMP/bt-ro/bt" TICKET_RUN_BRANCH_TEST_WAIT=1 run_ticket "$WORK" "$TEST_TMP/sl-out.json" --branch-only
assert_eq "$TICKET_RC" '0' 'unwritable state dir: still exits 0 (report only)'
assert_contains "$TICKET_OUT" '"terminal": "branch_delivered"' 'unwritable state dir: the branch is still delivered'
assert_contains "$(fleet_log)" '沒驗到：測試回報啟動不了' 'unwritable state dir: says the report cannot start'
assert_not_contains "$(fleet_log)" '結果下一則' 'unwritable state dir: does not promise a result comment'

# The wrapper write itself is checked (re-verify of 01MATKAC9X5G9PBB9PMWDXQ44C): a wrapper
# that cannot be written must not be launched missing/empty — that would drop the post-exit
# result check (_bt_ensure_result) with no comment at all. The parent posts one 沒驗到
# comment synchronously, still exits 0 and delivers the branch. The write fails for real:
# a baseline detached run writes the wrapper, then its path becomes a DIRECTORY before the
# second run (same repo, so the same commit, so the same path), and `cat >` hits
# "Is a directory" — not a string-level simulation.
_btwf_state="$TEST_TMP/bt-wfail"
AUTOPILOT_BRANCH_TEST_STATE_DIR="$_btwf_state" WAIT=0 run_mode sw green
assert_eq "$TICKET_RC" '0' 'wrapper-wfail baseline: a healthy run writes the wrapper and exits 0'
_btwf="$(find "$_btwf_state" -type f -name '*.log.wrapper.sh' 2>/dev/null | head -1)"
assert_neq "$_btwf" '' 'wrapper-wfail baseline: the wrapper file exists on disk'
rm -rf "$_btwf" && mkdir "$_btwf"
AUTOPILOT_BRANCH_TEST_STATE_DIR="$_btwf_state" WAIT=0 run_ticket "$WORK" "$TEST_TMP/sw2-out.json" --branch-only
assert_eq "$TICKET_RC" '0' 'wrapper-wfail: a failed wrapper write still exits 0 (report only)'
assert_contains "$TICKET_OUT" '"terminal": "branch_delivered"' 'wrapper-wfail: the branch is still delivered'
assert_contains "$(fleet_log)" '測試：沒驗到：無法寫入測試包裝腳本' 'wrapper-wfail: the parent posts the 沒驗到 comment synchronously'
assert_not_contains "$(fleet_log)" '測試回報沒有留下結果' 'wrapper-wfail: the comment names the write, not a missing result'
assert_eq "$(find "$_btwf_state" -type d -name '*.log.wrapper.sh' 2>/dev/null | wc -l | tr -d ' ')" '1' 'wrapper-wfail: the failing write left the obstacle untouched (nothing to launch)'

# The shared deadline runs out before the syntax loop can finish its checks: the answer is
# 沒驗到：逾時, never 只查了語法 (a spent budget may not be claimed as a syntax pass).
TICKET_RUN_BRANCH_TEST_TIMEOUT=9 run_mode sst slowempty
assert_contains "$(fleet_log)" '測試：沒驗到：逾時' 'syntax-timeout: an exhausted deadline says 逾時'
assert_not_contains "$(fleet_log)" '只查了語法' 'syntax-timeout: not claimed as a syntax pass'
assert_not_contains "$(fleet_log)" '語法檢查' 'syntax-timeout: no syntax verdict is claimed'

# ---- repos with their own selector -------------------------------------------------------------
FAKE_ISO="$TEST_TMP/fake-isolate.sh"
printf 'printf "ISO %%s\\n" "$*"\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n' > "$FAKE_ISO"
REPORT="$__HERE/scripts/lib/branch-test-report.js"
shaped() { # <dir>
  mkdir -p "$1"
  git -C "$1" init -q
  git -C "$1" config user.email t@t.invalid
  git -C "$1" config user.name t
}
commit() { git -C "$1" add -A && git -C "$1" commit -qm "$2"; }
report() { # <repo> [extra args]
  local repo="$1"; shift
  BT_CANARY=leak node "$REPORT" --repo "$repo" --sha "$(git -C "$repo" rev-parse HEAD)" --base base \
    --log "$TEST_TMP/shaped.log" --suites "$__HERE/scripts/affected-suites.js" \
    --isolate "$FAKE_ISO" "$@"
}


FL="$TEST_TMP/fleet-shaped"
shaped "$FL"
mkdir -p "$FL/deploy"
cat > "$FL/deploy/gate-select.sh" <<'EOF'
[ "$1" = --files-from ] && [ "$3" = --list ] || exit 2
printf 'gate-select: plan\n  dup-check\n  courier-test fleet-hook,fleet-e2e-tests\ngate-select: plan est 1s\n'
EOF
cat > "$FL/deploy/courier-test.sh" <<EOF
echo "courier-test \$*"
[ -n "\${BT_CANARY:-}" ] && echo ENV_VISIBLE || echo ENV_HIDDEN
git log -1 --format=%s >/dev/null && echo GIT_OK
[ -f mode ] && . ./mode
printf 'gate-fast: 1 binaries, 7 tests passed, 1 binaries failed, pool 4, wall 1s, scope affected\n'
printf 'gate-fast: ---- fleet-hook:all exit 101; failing: m::old\n'
exit 101
EOF
commit "$FL" base
git -C "$FL" branch base
cat > "$FL/mode" <<'EOF'
printf 'gate-fast: 1 binaries, 6 tests passed, 1 binaries failed, pool 4, wall 1s, scope affected\n'
printf 'gate-fast: ---- fleet-hook:all exit 101; failing: m::old, m::fresh\n'
exit 101
EOF
commit "$FL" change
OUT="$(report "$FL")"
assert_contains "$OUT" '新增紅 1 題、底版本來就紅 1 題（共跑 8，不算測試過）' 'fleet: only the new red is charged'
assert_contains "$OUT" '另有選到但沒跑：dup-check' 'fleet: unrun gates are named'
LOG="$(cat "$TEST_TMP/shaped.log")"
assert_contains "$LOG" 'courier-test --scope affected -p fleet-hook,fleet-e2e-tests' 'fleet: the selected crates go to courier-test.sh'
assert_not_contains "$LOG" 'ENV_VISIBLE' 'fleet: the seat environment does not go in'
assert_contains "$LOG" 'ENV_HIDDEN' 'fleet: the environment check ran'
assert_contains "$LOG" '--hide-root /fast ' 'fleet: the account data root is hidden'
assert_contains "$LOG" 'GIT_OK' 'fleet: the clone can read its history inside'
assert_eq "$(git -C "$FL" worktree list | wc -l | tr -d ' ')" '1' 'fleet: no linked worktree is made'
assert_eq "$(ls "$AUTOPILOT_BRANCH_TEST_SCRATCH" | wc -l | tr -d ' ')" '0' 'fleet: the scratch clones are removed'

printf 'echo "deploy/courier-test.sh: test BUILD FAIL"; exit 1\n' > "$FL/mode"
commit "$FL" broken
assert_contains "$(report "$FL")" '沒驗到：編不起來' 'fleet: compile failure is not a run'
printf 'sleep 60\n' > "$FL/mode"
commit "$FL" slow
assert_contains "$(report "$FL" --timeout 8)" '沒驗到：逾時' 'fleet: a timeout says so'

# A base run that times out is 底版跑不起來: the branch reds stand, but no 新增紅 may be
# asserted from a base that never finished. (The mode file plays both trees by box name;
# base is re-pointed so its tree carries the mode too.)
cat > "$FL/mode" <<'EOF'
case "$(basename "$(dirname "$PWD")")" in
  base) sleep 30 ;;
  *) printf 'gate-fast: 1 binaries, 6 tests passed, 1 binaries failed, pool 4, wall 1s, scope affected\n'
     printf 'gate-fast: ---- fleet-hook:all exit 101; failing: m::old, m::fresh\n'
     exit 101 ;;
esac
EOF
commit "$FL" base-slow
git -C "$FL" branch -f base HEAD
OUT="$(report "$FL" --timeout 8)"
assert_contains "$OUT" '沒驗到：底版跑不起來，逾時' 'fleet: a timed-out base cannot answer what was already red'
assert_not_contains "$OUT" '新增紅' 'fleet: a timed-out base is not a new red'

HG="$TEST_TMP/hangar-shaped"
shaped "$HG"
mkdir -p "$HG/bin"
: > "$HG/bin/run-tests.sh"
cat > "$HG/bin/tests-affected.sh" <<'EOF'
. ./mode
EOF
printf ':\n' > "$HG/mode"
commit "$HG" base
git -C "$HG" branch base
cat > "$HG/mode" <<'EOF'
echo 'SELECT tests/a.bats <- x (name)'
echo 'run-tests: missing-dependency: bats not installed'
exit 1
EOF
commit "$HG" nobats
assert_contains "$(report "$HG")" '沒驗到：隔離環境裡沒有 bats' 'hangar: no bats is not a pass'
cat > "$HG/mode" <<'EOF'
printf 'SELECT tests/a.bats <- x (name)\nok 1 one\nok 2 two\n# file tests/a.bats elapsed 1s\n'
EOF
commit "$HG" green
assert_contains "$(report "$HG")" '測試過（2 題）' 'hangar: counted cases'
cat > "$HG/mode" <<'EOF'
[ "${HANGAR_TESTS_ISOLATED:-}" = 1 ] || exit 9
printf 'SELECT tests/a.bats <- x (name)\nok 1 one\n# file tests/a.bats elapsed 1s\n'
EOF
commit "$HG" marker
assert_contains "$(report "$HG")" '測試過（1 題）' 'hangar: told it is already isolated'
cat > "$HG/mode" <<'EOF'
echo 'SELECT tests/a.bats <- x (name)'
echo "env: '/h/.local/libexec/bats-core/bats': No such file or directory"
echo '# file tests/a.bats elapsed 0s'
exit 1
EOF
commit "$HG" broken-bats
assert_contains "$(report "$HG")" '沒驗到：隔離環境裡沒有 bats' 'hangar: a broken bats wrapper is not a red'
cat > "$HG/mode" <<'EOF'
echo 'SELECT tests/a.bats <- x (name)'
echo 'bwrap: No permissions to create a new namespace, likely because the kernel does not allow it.'
exit 1
EOF
commit "$HG" nested-bwrap
assert_contains "$(report "$HG")" '沒驗到：hangar 的測試要自己開隔離' 'hangar: a nested sandbox that cannot start is not a run'

# ---- hangar: identity and base completeness --------------------------------------------------
# A whole-SKIP run (rc 0, nothing passed) proves nothing.
cat > "$HG/mode" <<'EOF'
printf 'SELECT tests/a.bats <- x (name)\nok 1 one # SKIP\nok 2 two # SKIP\n# file tests/a.bats elapsed 1s\n'
EOF
commit "$HG" allskip
OUT="$(report "$HG")"
assert_contains "$OUT" '2 題 SKIP 不算過' 'hangar all-SKIP: says the skips'
assert_contains "$OUT" '沒驗到' 'hangar all-SKIP: not a pass'
assert_not_contains "$OUT" '測試過' 'hangar all-SKIP: not reported as passed'

# A red case's identity is file::name: the same test name in the OTHER file is a new red,
# not absorbed by a same-named base red.
HGA="$TEST_TMP/hangar-attr"
shaped "$HGA"
mkdir -p "$HGA/bin" "$HGA/tests"
printf 'a\n' > "$HGA/tests/a.bats"
printf 'b\n' > "$HGA/tests/b.bats"
printf '. ./mode\n' > "$HGA/bin/tests-affected.sh"
cat > "$HGA/bin/run-tests.sh" <<'EOF'
case "$(basename "$(dirname "$PWD")")" in
  base) printf '# file tests/a.bats elapsed 1s\nnot ok 1 same\n# file tests/b.bats elapsed 1s\nok 9 nine\n'; exit 1 ;;
  *) . ./mode ;;
esac
EOF
printf ':\n' > "$HGA/mode"
commit "$HGA" base
git -C "$HGA" branch base
cat > "$HGA/mode" <<'EOF'
printf 'SELECT tests/a.bats <- x (name)\nSELECT tests/b.bats <- y (name)\n'
printf '# file tests/a.bats elapsed 1s\nok 1 diff\nnot ok 2 same\n'
printf '# file tests/b.bats elapsed 1s\nok 3 diff\nnot ok 4 same\n'
exit 1
EOF
commit "$HGA" red
OUT="$(report "$HGA")"
assert_contains "$OUT" '新增紅 1 題、底版本來就紅 1 題' 'hangar: a same-named test in another file is a new red'

# A red that carries no file attribution (no # file before it) matches by bare name only:
# a clean match over such names may not be claimed as 沒有新增紅.
HGU="$TEST_TMP/hangar-unattr"
shaped "$HGU"
mkdir -p "$HGU/bin" "$HGU/tests"
printf 'a\n' > "$HGU/tests/a.bats"
printf '. ./mode\n' > "$HGU/bin/tests-affected.sh"
cat > "$HGU/bin/run-tests.sh" <<'EOF'
case "$(basename "$(dirname "$PWD")")" in
  base) printf 'not ok 1 same\n# file tests/a.bats elapsed 1s\nok 2 two\n'; exit 1 ;;
  *) . ./mode ;;
esac
EOF
printf ':\n' > "$HGU/mode"
commit "$HGU" base
git -C "$HGU" branch base
cat > "$HGU/mode" <<'EOF'
printf 'SELECT tests/a.bats <- x (name)\nnot ok 1 same\n# file tests/a.bats elapsed 1s\nok 2 two\n'
exit 1
EOF
commit "$HGU" unattr
OUT="$(report "$HGU")"
assert_contains "$OUT" '分不出新增' 'hangar unattributed: says the difference cannot be told'
assert_not_contains "$OUT" '沒有新增紅' 'hangar unattributed: a bare-name match is not 沒有新增紅'

# A base that reports only some of the selected files is partial: 底版跑不起來, never 新增紅.
HG4="$TEST_TMP/hangar-partial"
shaped "$HG4"
mkdir -p "$HG4/bin" "$HG4/tests"
printf 'a\n' > "$HG4/tests/a.bats"
printf 'b\n' > "$HG4/tests/b.bats"
printf '. ./mode\n' > "$HG4/bin/tests-affected.sh"
cat > "$HG4/bin/run-tests.sh" <<'EOF'
case "$(basename "$(dirname "$PWD")")" in
  base) printf '# file tests/a.bats elapsed 1s\nnot ok 1 same\n'; exit 1 ;;
  *) . ./mode ;;
esac
EOF
printf ':\n' > "$HG4/mode"
commit "$HG4" base
git -C "$HG4" branch base
cat > "$HG4/mode" <<'EOF'
printf 'SELECT tests/a.bats <- x (name)\nSELECT tests/b.bats <- y (name)\n'
printf '# file tests/a.bats elapsed 1s\nnot ok 1 same\n'
printf '# file tests/b.bats elapsed 1s\nnot ok 2 other\n'
exit 1
EOF
commit "$HG4" red2
OUT="$(report "$HG4")"
assert_contains "$OUT" '沒驗到：底版跑不起來' 'hangar partial base: a base that ran some files is not a complete base'
assert_not_contains "$OUT" '新增紅' 'hangar partial base: no new red is asserted'

# A base replay where every case SKIPs proves nothing: an all-SKIP base (file reported, but
# nothing passed or red) is not a complete base, so the difference may not be asserted
# either way.
HGS="$TEST_TMP/hangar-skip"
shaped "$HGS"
mkdir -p "$HGS/bin" "$HGS/tests"
printf 'a\n' > "$HGS/tests/a.bats"
printf '. ./mode\n' > "$HGS/bin/tests-affected.sh"
cat > "$HGS/bin/run-tests.sh" <<'EOF'
case "$(basename "$(dirname "$PWD")")" in
  base) printf '# file tests/a.bats elapsed 1s\nok 1 one # SKIP\n'; exit 0 ;;
  *) . ./mode ;;
esac
EOF
printf ':\n' > "$HGS/mode"
commit "$HGS" base
git -C "$HGS" branch base
cat > "$HGS/mode" <<'EOF'
printf 'SELECT tests/a.bats <- x (name)\n# file tests/a.bats elapsed 1s\nnot ok 1 same\n'
exit 1
EOF
commit "$HGS" redskip
OUT="$(report "$HGS")"
assert_contains "$OUT" '沒驗到：底版跑不起來' 'hangar all-SKIP base: a base where every case skipped is not a complete base'
assert_not_contains "$OUT" '新增紅' 'hangar all-SKIP base: no new red is asserted'
assert_not_contains "$OUT" '沒有新增紅' 'hangar all-SKIP base: not claimed as no new red'

finalize_test
