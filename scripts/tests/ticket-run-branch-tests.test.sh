#!/usr/bin/env bash
# scripts/tests/ticket-run-branch-tests.test.sh — 只交分支時，受影響測試有跑、有回報
# Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C
#
#   suites-green / -new-red / -old-red   結果另貼一則；紅的跟底版比，既有的不算到分支頭上
#   suites-none          沒測試可跑：「只查了語法」或「沒驗到：原因」
#   suites-detached      ticket-run 不等測試跑完就結束（不占派工名額）
#   fleet-shaped         courier-test.sh 在隔離裡跑：家目錄、席位變數讀不到；新增紅／既有紅／
#                        編不起來／逾時
#   hangar-shaped        走 bin/tests-affected.sh；沒有 bats 就是「沒驗到」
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
cat > "$FAKE_SUITES" <<'EOF'
const mode = require('fs').readFileSync(process.env.TICKET_RUN_FAKE_MODE_DIR + '/suites', 'utf8').trim();
const out = (s) => process.stdout.write(s);
if (process.argv.includes('--json')) {
  const unreferenced = mode === 'uncovered' ? ['orphan.sh'] : [];
  out('fast-gate: plan\n' + JSON.stringify({ unreferenced }, null, 2) + '\n');
  process.exit(0);
}
if (mode === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
if (mode === 'green' || mode === 'slow' || mode === 'uncovered') out('rc=0 a.test.sh\nrc=0 b.test.js\nsummary: 2 run, 0 failed\n');
if (mode === 'red') { out('rc=0 a.test.sh\nrc=1 b.test.sh\nsummary: 2 run, 1 failed\n'); process.exit(1); }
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
for _ in $(seq 60); do case "$(fleet_log)" in *'測試：測試過'*) break ;; esac; sleep 1; done
assert_contains "$(fleet_log)" '測試：測試過（2 題' 'detached: the result comment arrives later'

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

finalize_test
