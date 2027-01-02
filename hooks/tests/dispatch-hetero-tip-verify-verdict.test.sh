#!/usr/bin/env bash
# Tip verify says which of three things happened (Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E):
# tests ran and passed, only static checks ran, or nothing was verified. A test command
# that could not start (nested bwrap refused) is verify_env_error, never verify_failed or pass.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export DISPATCH_QUIET=1
export AUTOPILOT_GROK_EFFORT_PROBE=0
mkdir -p "$TEST_TMP/engine-capability"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE

# The bwrap Claude-home deny probe fails closed where user namespaces are
# blocked; the documented override keeps the fixture runnable there (same
# knob tip-verify-timeout-class.test.sh and dispatch-hetero-tip-verify-host-skip.test.sh use).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

# Stub engine: commits ok.txt on the tip only, then answers green. The base worktree
# every --verify-cmd runs against has no ok.txt, so `test -f ok.txt` splits tip from base.
AGY_FIXTURE_HELPER="$TEST_TMP/emit-agy-envelope"
cat > "$AGY_FIXTURE_HELPER" <<'EOF'
#!/usr/bin/env bash
response="${1:-self-report: DONE}"
RESPONSE="$response" node -e '
  process.stdout.write(JSON.stringify({
    conversation_id: "fixture",
    duration_seconds: 1,
    num_turns: 1,
    response: process.env.RESPONSE,
    status: "SUCCESS",
    usage: { cache_read_tokens: 0, input_tokens: 1, output_tokens: 1, thinking_tokens: 0, total_tokens: 2 }
  }));
'
EOF
chmod +x "$AGY_FIXTURE_HELPER"

MARKER="$TEST_TMP/stub-ran"
STUB="$TEST_TMP/agy-commit"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
echo ran > "$MARKER"
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
"$AGY_FIXTURE_HELPER" "self-report: all green"
exit 0
EOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"

PROMPT_PLAIN="$TEST_TMP/prompt-plain.txt"
printf 'edit the tree\n' > "$PROMPT_PLAIN"
PROMPT_ACC_PASS="$TEST_TMP/prompt-acc-pass.txt"
cat > "$PROMPT_ACC_PASS" <<'EOF'
edit the tree

## Acceptance
```bash
true
```
EOF

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() {
  printf '%s' "$1" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let o;
  try { o = JSON.parse(s); } catch (e) { process.stdout.write(""); return; }
  let c = o;
  for (const k of process.argv[1].split(".")) {
    if (c === null || c === undefined) { c = ""; break; }
    c = c[k];
  }
  if (c === undefined || c === null) process.stdout.write("");
  else if (typeof c === "object") process.stdout.write(JSON.stringify(c));
  else process.stdout.write(String(c));
});
' "$2"
}

# run_case <branch> [extra args...] — prompt is $CASE_PROMPT (default plain).
run_case() {
  local br="$1"; shift
  local prompt="${CASE_PROMPT:-$PROMPT_PLAIN}"
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$prompt" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@" 2>&1)" || EXIT=$?
  J="$(last_json "$OUT")"
}

NS='bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.'
export NS
MANIFEST_DIR="$TEST_TMP/runs"
export AUTOPILOT_DISPATCH_RUNS_DIR="$MANIFEST_DIR"

expect_not_run() { # <label>
  assert_eq "$EXIT" "0" "$1: exits 0"
  assert_eq "$(jget "$J" status)" "verify_env_error" "$1: status"
  assert_eq "$(jget "$J" verify_verdict.cause)" "not_run" "$1: cause"
  assert_contains "$(jget "$J" verify_verdict.text)" "沒驗到：bwrap 開不了隔離，多半是驗收已在隔離裡、測試自己又包一層，測試沒有跑；bwrap: No permissions" "$1: sentence"
  assert_contains "$(jget "$J" error)" "沒驗到：bwrap 開不了隔離，多半是驗收已在隔離裡、測試自己又包一層，測試沒有跑；bwrap" "$1: result error"
}

# --- the tip's test command never started ---
run_case vv-base-green --verify-cmd 'if test -f ok.txt; then echo "SELECT x; selected tests RED (rc=1)"; echo "$NS" >&2; exit 1; fi'
expect_not_run "base exits 0"
run_case vv-both-not-run --verify-cmd 'echo "$NS" >&2; exit 1'
expect_not_run "base did not run either"
run_case vv-base-red --verify-cmd 'if test -f ok.txt; then echo "$NS"; exit 1; fi; echo "not ok 1 old"; exit 1'
expect_not_run "both fail, base differently"
run_case vv-piped --verify-cmd 'echo "$NS" | tail -10'
expect_not_run "exit 0 through a pipe"
run_case vv-mixed-static --verify-cmd 'test -f ok.txt' --verify-cmd 'echo "$NS"; exit 1'
expect_not_run "static checks pass, test never starts"

# --- tests ran: a test that mentions the bwrap line is a real red ---
run_case vv-ran-red --verify-cmd 'if test -f ok.txt; then printf "1..2\nok 1 a\nnot ok 2 b\n# %s\n%s\n" "$NS" "$NS"; exit 1; fi'
assert_eq "$EXIT" "3" "ran and red exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "ran and red is verify_failed"
assert_eq "$(jget "$J" verify_verdict)" "" "a real failure carries no verdict sentence"
run_case vv-real-plus-not-run --verify-cmd 'echo "$NS"; exit 1' --verify-cmd 'if test -f ok.txt; then echo "FAIL: real"; exit 1; fi'
assert_eq "$(jget "$J" status)" "verify_failed" "one real red beside a command that never started stays verify_failed"

# --- the three sentences ---
run_case vv-tested --verify-cmd 'printf "1..3\nok 1 a\nok 2 b\nok 3 c # skip no tool\n"' --verify-cmd 'echo "PASS [x] 4 assertions"'
assert_eq "$(jget "$J" status)" "committed" "tested: committed"
assert_eq "$(jget "$J" verify_verdict.text)" "測試過（6 題）" "tested: count"
assert_eq "$(jget "$J" verify_verdict.count)" "6" "tested: count field"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "tested: tip_verify unchanged"
run_case vv-unknown --verify-cmd 'echo "rc=0 hooks/tests/a.test.sh"'
assert_eq "$(jget "$J" verify_verdict.text)" "測試過（題數不明）" "ran without a number"
run_case vv-static --verify-cmd 'test -f ok.txt' --verify-cmd 'bash -n ok.txt || true' --verify-cmd 'git diff --check HEAD' --verify-cmd 'echo "Summary: 34 skills found, 34 passed, 0 failed"'
assert_eq "$(jget "$J" status)" "committed" "static: committed"
assert_eq "$(jget "$J" verify_verdict.text)" "只查了語法" "static only"
run_case vv-no-source
assert_eq "$(jget "$J" status)" "committed" "no source: committed"
assert_eq "$(jget "$J" tip_verify)" "no_source" "no source: tip_verify unchanged"
assert_eq "$(jget "$J" verify_verdict.text)" "沒驗到：沒有驗證指令" "no source sentence"
assert_eq "$(jget "$J" verify_verdict.cause)" "no_source" "no source is not held"

# --- the manifest and dispatch-status carry the same sentence ---
MF="$(grep -l '"branch": *"vv-tested"' "$MANIFEST_DIR"/*.manifest.json | head -n 1)"
assert_eq "$(jget "$(cat "$MF")" verify_verdict.text)" "測試過（6 題）" "manifest sentence"
assert_eq "$(jget "$(node "$REPO_ROOT/scripts/dispatch-status.js" --manifest "$MF")" verify_verdict.text)" "測試過（6 題）" "dispatch-status sentence"

# --- a failure mark keeps a red a red; a wrapper's rc=N line does not hide "not run" ---
run_case vv-ran-failed --verify-cmd 'if test -f ok.txt; then echo "$NS"; echo "FAILED tests/test_x.py::test_y - AssertionError"; exit 1; fi'
assert_eq "$(jget "$J" status)" "verify_failed" "a FAILED line beside the bwrap line is a red test"
run_case vv-wrapper-rc --verify-cmd 'echo "$NS"; echo "rc=1 hooks/tests/a.test.sh"; exit 1'
expect_not_run "wrapper rc=1 only"
run_case vv-wrapper-green --verify-cmd 'if test -f ok.txt; then echo "$NS"; echo "rc=0 hooks/tests/b.test.sh"; echo "rc=1 hooks/tests/a.test.sh"; exit 1; fi'
assert_eq "$(jget "$J" status)" "verify_failed" "a wrapper suite that passed means tests ran"

# --- some tests ran and some never did: not verified, with how many ran ---
DECL='mods: claude is not on PATH; the engine tests did NOT run (set AUTOPILOT_MODS_REAL_CLAUDE or fix PATH)'
export DECL
expect_partial() { # <label> <needle>
  assert_eq "$EXIT" "0" "$1: exits 0"
  assert_eq "$(jget "$J" status)" "verify_env_error" "$1: status"
  assert_eq "$(jget "$J" verify_verdict.cause)" "not_run" "$1: cause"
  assert_contains "$(jget "$J" verify_verdict.text)" "$2" "$1: reason"
  assert_contains "$(jget "$J" verify_verdict.text)" "（已跑 1 題）" "$1: how many ran"
}
run_case vv-part-green --verify-cmd 'echo "ok 1 a"; echo "$DECL" >&2'
expect_partial "rc 0, one part declared not run" "沒驗到：mods: claude is not on PATH"
run_case vv-part-baseline --verify-cmd 'echo "ok 1 a"; echo "not ok 2 old"; echo "$DECL" >&2; exit 1'
expect_partial "red as the base, one part declared not run" "沒驗到：mods: claude is not on PATH"
run_case vv-part-bwrap --verify-cmd 'echo "ok 1 a"; echo "$NS" >&2'
expect_partial "rc 0, a nested sandbox refused beside a test that ran" "沒驗到：bwrap 開不了隔離，多半是驗收已在隔離裡、測試自己又包一層，這部分沒有跑；bwrap: No permissions"
run_case vv-own-skip --verify-cmd 'printf "1..2\nok 1 a\nok 2 b # skip no sandbox\n"; echo "$NS" >&2'
assert_eq "$(jget "$J" status)" "committed" "a skip the framework reports is not a lost test"

run_case vv-part-dots --verify-cmd ': node --test --test-reporter=dot; echo ".."; echo "$NS" >&2'
assert_eq "$(jget "$J" verify_verdict.cause)" "not_run" "a refused sandbox beside a dot reporter's tests"
run_case vv-skip-pytest --verify-cmd 'echo "s.                    [100%]"; echo "$NS" >&2'
assert_eq "$(jget "$J" status)" "committed" "pytest's s marker is its own skip"
run_case vv-skip-unittest --verify-cmd 'echo "Ran 2 tests in 0.001s"; echo "OK (skipped=1)"; echo "$NS" >&2'
assert_eq "$(jget "$J" status)" "committed" "unittest's skip count is its own skip"
GONE="$(node -e 'const l=require(process.argv[1]);process.stdout.write(["bash: line 1: x: command not found","bash: x: command not found","sh: 1: x: not found","sh: x: not found","zsh:1: command not found: x","x: command not found"].filter((t)=>!l.missingProgramLine(t,127,true)).join(","))' "$REPO_ROOT/scripts/lib/tip-verify-verdict.js")"
assert_eq "$GONE" "" "every shell's command-not-found wording is a missing program"

# --- a missing program is not a red test ---
run_case vv-no-program --verify-cmd 'if test -f ok.txt; then echo "$DECL" >&2; echo "rc=127 mods/x/run-tests.sh"; exit 1; fi'
assert_eq "$(jget "$J" status)" "verify_env_error" "declared missing program, base green"
assert_eq "$(jget "$J" verify_verdict.cause)" "not_run" "declared missing program: cause"
run_case vv-no-program-red --verify-cmd 'if test -f ok.txt; then echo "$DECL" >&2; echo "rc=1 hooks/tests/a.test.sh"; echo "rc=127 mods/x/run-tests.sh"; exit 1; fi'
assert_eq "$(jget "$J" status)" "verify_failed" "a suite red for another reason stays a failure"

# --- progress dots are tests that ran, with no number ---
run_case vv-dots-pytest --verify-cmd 'echo "....                                     [100%]"'
assert_eq "$(jget "$J" verify_verdict.text)" "測試過（題數不明）" "pytest dots"
run_case vv-dots-node --verify-cmd ': node --test --test-reporter=dot; echo ".."'
assert_eq "$(jget "$J" verify_verdict.text)" "測試過（題數不明）" "node dot reporter"
run_case vv-ellipsis --verify-cmd 'test -f ok.txt; echo "..."'
assert_eq "$(jget "$J" verify_verdict.text)" "只查了語法" "an ellipsis is not a test"

# --- before the worker starts: one line about the commands, never a refusal ---
NOTE='要補測試指令'
BRIEF_TEST="$TEST_TMP/prompt-brief-test.txt"
printf 'edit the tree\n\n## Acceptance\n```bash\ntest -f ok.txt\n./run-tests.sh || true\n```\n' > "$BRIEF_TEST"
BRIEF_STATIC="$TEST_TMP/prompt-brief-static.txt"
printf 'edit the tree\n\n## Acceptance\n```bash\ntest -f ok.txt\nbash -n ok.txt || true\ngrep -q "a|b;c" ok.txt || true\n```\n' > "$BRIEF_STATIC"
CASE_PROMPT="$BRIEF_TEST" run_case vv-note-test
assert_eq "$(printf '%s\n' "$OUT" | grep -c "$NOTE")" "0" "a brief with a test command: no reminder"
CASE_PROMPT="$BRIEF_STATIC" run_case vv-note-static
assert_eq "$(printf '%s\n' "$OUT" | grep -c "^dispatch-hetero: 提醒：驗收指令只有字面或語法檢查，$NOTE")" "1" "static only: reminded once"
assert_eq "$(jget "$J" status)" "committed" "static only: still dispatched and collected"
mkdir -p "$SBX/.claude"
printf '## Test Command\n```bash\ntrue_suite=1 ./run-tests.sh || true\n./run-tests.sh || true\n```\n' > "$SBX/.claude/quality-gate-config.md"
run_case vv-note-default
assert_eq "$(printf '%s\n' "$OUT" | grep -c '^dispatch-hetero: 帶上 repo 預設驗收指令：./run-tests.sh || true$')" "1" "the repo default is named"
rm -rf "$SBX/.claude"

# --- the ticket's closing line: line 1 keeps its grammar, the sentence is line 2 ---
TICKET_LOG="$TEST_TMP/ticket-fleet.log"
TICKET_FLEET="$TEST_TMP/ticket-fleet"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s"\nexit 0\n' "$TICKET_LOG" > "$TICKET_FLEET"
chmod +x "$TICKET_FLEET"
FLEET_BIN="$TICKET_FLEET" AUTOPILOT_FLEET_BIN="$TICKET_FLEET" AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59 \
  AUTOPILOT_DISPATCH_USAGE=off run_case vv-ticket --verify-cmd 'printf "1..1\nok 1 a\n"'
assert_eq "$(grep -c '^task update [^ ]* \[dispatch:implementer\] [^ ]* committed sha=[^ ]* log=[^ $]*$' "$TICKET_LOG")" "1" "closing line 1 keeps its grammar"
assert_eq "$(grep -cx '驗證：測試過（1 題）' "$TICKET_LOG")" "1" "closing line 2 is the sentence"

# --- no matching test is collected as before; a command that never started outranks it ---
NM_OUT="$(printf '%s' '{"status":"fail","unverified":{"kind":"no_matching_test","line":"no suites selected"}}' | node "$REPO_ROOT/scripts/lib/tip-verify-verdict.js")"
assert_eq "$(jget "$NM_OUT" cause)" "no_matching_test" "no matching test is not held"
RANKED="$(node -e 'const l=require(process.argv[1]);process.stdout.write(l.verdict([{cmd:"node scripts/affected-suites.js",rc:1,tipText:"x: empty suites is not a pass: not every changed file is documentation"},{cmd:"t",rc:1,notRun:"bwrap: no"}]).kind)' "$REPO_ROOT/scripts/lib/tip-verify-verdict.js")"
assert_eq "$RANKED" "env_error" "a command that never started outranks no-matching-test"

# --- isolation that never starts is "not run" too ---
ISO_OUT="$(printf '%s' '{"status":"fail","unverified":{"kind":"env_error","line":"隔離起不來"}}' | node "$REPO_ROOT/scripts/lib/tip-verify-verdict.js")"
assert_eq "$(jget "$ISO_OUT" cause)" "not_run" "env_error summarizes as not_run"

finalize_test
