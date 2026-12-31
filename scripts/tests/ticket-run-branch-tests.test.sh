#!/usr/bin/env bash
# scripts/tests/ticket-run-branch-tests.test.sh — 只交分支時，受影響測試有跑、有回報
# Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C
#
#   suites-ran-green     有跑到：單上註記寫跑了幾支、幾支紅，tests 步驟 ok
#   suites-ran-red       有紅：照樣交分支、exit 0，註記寫紅幾支，tests 步驟 rc=1
#   suites-none          沒跑到：註記明寫「沒跑到測試」，tests 步驟 skipped
#   fleet-rust           帶 deploy/gate-select.sh 的 repo：用 sandbox-cargo.sh 跑、數題數、列出沒跑的關卡
#   fleet-rust-nocompile 編不起來：沒跑到測試
#
# All rails are fakes (hooks/tests/lib/ticket-run-prelude.sh plus the stubs below); no real
# cargo, ticket, engine or fleet.
__HERE="$(cd "$(dirname "$0")/../.." && pwd)"
export TEST_NAME="ticket-run-branch-tests"
SCRIPT="$__HERE/scripts/ticket-run.sh"
. "$__HERE/hooks/tests/lib.sh"
. "$__HERE/hooks/tests/lib/ticket-run-prelude.sh"

# The prelude's fake suites prints rc lines only for reds; this one answers per REPORT_MODE.
cat > "$FAKE_SUITES" <<'EOF'
const mode = require('fs').readFileSync(process.env.TICKET_RUN_FAKE_MODE_DIR + '/suites', 'utf8').trim();
const out = (s) => process.stdout.write(s);
if (mode === 'green') out('rc=0 a.test.sh\nℹ tests 4\nℹ fail 0\nrc=0 b.test.js\nsummary: 2 run, 0 failed\n');
if (mode === 'red') { out('rc=0 a.test.sh\nrc=1 b.test.sh\nsummary: 2 run, 1 failed\n'); process.exit(1); }
if (mode === 'none') { out('empty suites is not a pass: not every changed file is documentation\nsummary: 0 run, 1 failed\n'); process.exit(1); }
EOF

tests_status() {
  node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.steps.find((s)=>s.step==="tests").status)' "$1"
}

run_mode() { # <repo-name> <suites-mode>
  make_repo "$1"
  printf 'committed' > "$MODE_DIR/hetero"
  printf '%s\n' "$2" > "$MODE_DIR/suites"
  run_ticket "$WORK" "$TEST_TMP/$1-out.json" --branch-only
}

run_mode sg green
assert_eq "$TICKET_RC" '0' 'green: exits 0'
assert_eq "$(tests_status "$TICKET_OUT")" 'ok' 'green: tests step ok'
assert_contains "$(fleet_log)" '跑了 2 支測試檔、紅 0 支' 'green: comment carries the counts'
assert_contains "$(fleet_log)" 'node 題目 4 題' 'green: comment carries node case count'
assert_not_contains "$(fleet_log)" '沒跑到測試' 'green: comment does not claim nothing ran'

run_mode sr red
assert_eq "$TICKET_RC" '0' 'red: still exits 0 (report only)'
assert_contains "$TICKET_OUT" '"terminal": "branch_delivered"' 'red: branch still delivered'
assert_eq "$(tests_status "$TICKET_OUT")" 'rc=1' 'red: tests step rc=1'
assert_contains "$(fleet_log)" '跑了 2 支測試檔、紅 1 支' 'red: comment carries the red count'

run_mode sn none
assert_eq "$TICKET_RC" '0' 'none: exits 0'
assert_eq "$(tests_status "$TICKET_OUT")" 'skipped' 'none: tests step skipped'
assert_contains "$(fleet_log)" '沒跑到測試：這次改動選不到任何測試' 'none: comment says no test ran'

# ---- fleet-shaped repo ---------------------------------------------------------------------
REPORT="$__HERE/scripts/lib/branch-test-report.js"
FL="$TEST_TMP/fleet-shaped"
mkdir -p "$FL/deploy"
git -C "$FL" init -q
git -C "$FL" config user.email t@t.invalid
git -C "$FL" config user.name t
cat > "$FL/deploy/gate-select.sh" <<'EOF'
[ "$1" = --files-from ] && [ "$3" = --list ] || exit 2
printf 'gate-select: plan\n  dup-check\n  courier-test fleet-hook,fleet-e2e-tests\n  deploy-unit-a\ngate-select: plan est 1s\n'
EOF
cat > "$FL/deploy/sandbox-cargo.sh" <<'EOF'
echo "sandbox-cargo $*"
[ -f nocompile ] && { echo 'error[E0001]' >&2; exit 101; }
[ "$1" = build ] && exit 0
printf 'test result: ok. 7 passed; 0 failed; 0 ignored;\ntest result: FAILED. 1 passed; 1 failed; 0 ignored;\n'
exit 101
EOF
git -C "$FL" add -A && git -C "$FL" commit -qm base
git -C "$FL" branch base
echo x > "$FL/a.rs" && git -C "$FL" add -A && git -C "$FL" commit -qm change
report() { node "$REPORT" --repo "$FL" --sha "$1" --base base --log "$TEST_TMP/fl.log" --suites /nonexistent; }
OUT="$(report "$(git -C "$FL" rev-parse HEAD)")"
assert_contains "$OUT" '"status":"ran"' 'fleet: tests ran'
assert_contains "$OUT" '跑了 9 題、紅 1 題' 'fleet: cases summed across crates'
assert_contains "$OUT" '另有選到但沒跑：dup-check、deploy-unit-a' 'fleet: unrun gates are named'
assert_contains "$(cat "$TEST_TMP/fl.log")" 'sandbox-cargo test -p fleet-hook -p fleet-e2e-tests' 'fleet: the selected crates go to sandbox-cargo.sh'
assert_eq "$(git -C "$FL" worktree list | wc -l | tr -d ' ')" '1' 'fleet: the scratch worktree is removed'

: > "$FL/nocompile" && git -C "$FL" add -A && git -C "$FL" commit -qm broken
OUT="$(report "$(git -C "$FL" rev-parse HEAD)")"
assert_contains "$OUT" '"status":"not_run"' 'fleet: compile failure is not a run'
assert_contains "$OUT" '沒跑到測試：cargo 沒編起來' 'fleet: compile failure says so'

finalize_test
