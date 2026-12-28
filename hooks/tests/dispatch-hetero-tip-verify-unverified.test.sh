#!/usr/bin/env bash
# fast-gate: full-only (over 10s)
# Tip verify "not verified" verdicts (Fleet-Task 01MAVT43MVH272QAGS4G1MQ791): a red
# acceptance command that proves nothing about the commit is not verify_failed. Three
# kinds ride payload.unverified and end as their own outcome with exit 0, commit and
# worktree kept: no_matching_test (the command names no test for the change),
# verify_env_error (the environment never ran the test), verify_inconclusive (the base
# is red the same way). A really red command (base green, tip red) stays verify_failed / 3.
# Also: the pre-flight reminder when the brief carries no ## Acceptance fence.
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

# --- 1. no matching test: a tests-affected selector that finds nothing is not a pass ---
NO_TEST_STUB="$TEST_TMP/tests-affected.sh"
cat > "$NO_TEST_STUB" <<'EOF'
#!/usr/bin/env bash
if test -f ok.txt; then
  printf '挑不到: 任何測試 (no test maps to it; this is NOT a pass)\n'
  exit 3
fi
exit 0
EOF
chmod +x "$NO_TEST_STUB"
run_case tv-unv-nomatch --verify-cmd "bash $NO_TEST_STUB"
assert_eq "$EXIT" "0" "no matching test exits 0"
assert_eq "$(jget "$J" status)" "no_matching_test" "no matching test status"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "no matching test: tip_verify still fail"
assert_eq "$(jget "$J" tip_verify.unverified.kind)" "no_matching_test" "no matching test: unverified kind"
assert_contains "$(jget "$J" tip_verify.unverified.line)" "no test maps to it" "no matching test: the selector line rides the payload"
NOMATCH_TIP="$(git -C "$SBX" rev-parse refs/heads/tv-unv-nomatch)"
assert_eq "$(jget "$J" commit)" "$NOMATCH_TIP" "no matching test: commit stays on the branch"

# --- 2. environment error: the same normalize failure on base and tip ---
ENV_STUB="$TEST_TMP/env-fail.sh"
cat > "$ENV_STUB" <<'EOF'
#!/usr/bin/env bash
printf 'error: unable to normalize alternate object path: /x\n' >&2
exit 2
EOF
chmod +x "$ENV_STUB"
run_case tv-unv-env --verify-cmd "bash $ENV_STUB"
assert_eq "$EXIT" "0" "env error exits 0"
assert_eq "$(jget "$J" status)" "verify_env_error" "env error status"
assert_eq "$(jget "$J" error_category)" "environment" "env error category environment"
assert_contains "$(jget "$J" error)" "unable to normalize alternate object path" "env error: the result error carries the line"

# --- 3. inconclusive: base and tip red the same unnamed way ---
run_case tv-unv-inconclusive --verify-cmd 'printf "no case id\n"; exit 1'
assert_eq "$EXIT" "0" "inconclusive exits 0"
assert_eq "$(jget "$J" status)" "verify_inconclusive" "inconclusive status"

# --- 4. the pre-flight reminder: no ## Acceptance in the brief → one stderr line, run proceeds ---
run_case tv-unv-remind
assert_eq "$EXIT" "0" "reminder case still exits 0"
assert_eq "$(jget "$J" status)" "committed" "reminder case with no source is committed"
assert_eq "$(printf '%s\n' "$OUT" | grep -F -c '提醒：任務書沒有 ## Acceptance')" "1" "reminder prints exactly once when the brief has no Acceptance"
CASE_PROMPT="$PROMPT_ACC_PASS"
run_case tv-unv-remind-acc
CASE_PROMPT="$PROMPT_PLAIN"
assert_eq "$EXIT" "0" "brief-acceptance case exits 0"
assert_eq "$(printf '%s\n' "$OUT" | grep -F -c '提醒：任務書沒有 ## Acceptance')" "0" "no reminder when the brief has a fenced command"

# --- 5. negative control: base green, tip red (named and unnamed) stays verify_failed / 3 ---
run_case tv-unv-real-red-named --verify-cmd 'if test -f ok.txt; then printf "FAIL: real_red\n"; exit 1; fi; exit 0'
assert_eq "$EXIT" "3" "named real red exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "named real red is verify_failed"
assert_eq "$(jget "$J" tip_verify.unverified.kind)" "" "named real red carries no unverified kind"
run_case tv-unv-real-red-unnamed --verify-cmd 'if test -f ok.txt; then exit 1; fi; exit 0'
assert_eq "$EXIT" "3" "unnamed real red exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "unnamed real red is verify_failed"

# --- 6. negative control: a new rc line in the affected-suites shape is a real new red ---
run_case tv-unv-rc-new --verify-cmd 'printf "rc=0 hooks/tests/a.test.sh\n"; if test -f ok.txt; then printf "rc=1 hooks/tests/new.test.sh\n"; fi; exit 1'
assert_eq "$EXIT" "3" "new rc line exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "new rc line is verify_failed"

# --- 7. negative control: one inconclusive command plus one real red is verify_failed ---
run_case tv-unv-mixed --verify-cmd 'printf "no case id\n"; exit 1' --verify-cmd 'if test -f ok.txt; then printf "FAIL: real_red\n"; exit 1; fi; exit 0'
assert_eq "$EXIT" "3" "inconclusive plus real red exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "one real red keeps the whole run verify_failed"

# --- 7a. negative control: a FAIL mark beside the selector line is a real red, not no_matching_test ---
FAIL_MARK_DIR="$TEST_TMP/fail-mark"
mkdir -p "$FAIL_MARK_DIR"
FAIL_MARK_STUB="$FAIL_MARK_DIR/tests-affected.sh"
cat > "$FAIL_MARK_STUB" <<'EOF'
#!/usr/bin/env bash
if test -f ok.txt; then
  printf 'FAIL: broke_by_this_commit\n'
  printf '挑不到: x (no test maps to it; this is NOT a pass)\n'
  exit 3
fi
exit 0
EOF
chmod +x "$FAIL_MARK_STUB"
run_case tv-unv-fail-mark --verify-cmd "bash $FAIL_MARK_STUB"
assert_eq "$EXIT" "3" "FAIL mark beside the selector line exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "FAIL mark beside the selector line is verify_failed"

# --- 7b. negative control: an AssertionError beside the selector line is a real red too ---
ASSERT_MARK_DIR="$TEST_TMP/assert-mark"
mkdir -p "$ASSERT_MARK_DIR"
ASSERT_MARK_STUB="$ASSERT_MARK_DIR/tests-affected.sh"
cat > "$ASSERT_MARK_STUB" <<'EOF'
#!/usr/bin/env bash
if test -f ok.txt; then
  printf 'AssertionError [ERR_ASSERTION]: nope\n'
  printf '挑不到: x (no test maps to it; this is NOT a pass)\n'
  exit 3
fi
exit 0
EOF
chmod +x "$ASSERT_MARK_STUB"
run_case tv-unv-assert-mark --verify-cmd "bash $ASSERT_MARK_STUB"
assert_eq "$EXIT" "3" "AssertionError beside the selector line exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "AssertionError beside the selector line is verify_failed"

# --- 7b2. negative control: a lowercase failed count beside the selector line is a real red too ---
LOWERCASE_MARK_DIR="$TEST_TMP/lowercase-mark"
mkdir -p "$LOWERCASE_MARK_DIR"
LOWERCASE_MARK_STUB="$LOWERCASE_MARK_DIR/tests-affected.sh"
cat > "$LOWERCASE_MARK_STUB" <<'EOF'
#!/usr/bin/env bash
if test -f ok.txt; then
  printf '1 test failed\n'
  printf '挑不到: x (no test maps to it; this is NOT a pass)\n'
  exit 3
fi
exit 0
EOF
chmod +x "$LOWERCASE_MARK_STUB"
run_case tv-unv-lowercase-mark --verify-cmd "bash $LOWERCASE_MARK_STUB"
assert_eq "$EXIT" "3" "lowercase failed count beside the selector line exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "lowercase failed count beside the selector line is verify_failed"

# --- 7c. the missing-program env error quotes the command's own not-found line ---
run_case tv-unv-missing-prog --verify-cmd 'no-such-prog-zzz --run'
assert_eq "$EXIT" "0" "missing program exits 0"
assert_eq "$(jget "$J" status)" "verify_env_error" "missing program status"
assert_contains "$(jget "$J" error)" "原文：" "missing program: the error quotes the original line"
assert_contains "$(jget "$J" error)" "no-such-prog-zzz" "missing program: the error names the program"

# --- 8. dispatch-strike: the three unverified statuses neither count nor break the streak ---
STRIKE_DIR="$TEST_TMP/strike-runs"
rm -rf "$STRIKE_DIR"
mkdir -p "$STRIKE_DIR"
write_manifest_fixture() { # <index> <status>
  node -e '
    const fs = require("fs");
    const [dir, i, status] = process.argv.slice(1);
    fs.writeFileSync(`${dir}/${i}.manifest.json`, JSON.stringify({
      run_id: `run-${i}`, runner: "fixture", fleet_task: "task",
      started_at: `2026-01-01T00:00:0${i}Z`, final_status: status,
      commit: status === "committed" ? "abc" : null,
    }));
  ' "$STRIKE_DIR" "$1" "$2"
}
write_manifest_fixture 0 failure
write_manifest_fixture 1 no_matching_test
write_manifest_fixture 2 verify_env_error
write_manifest_fixture 3 verify_inconclusive
write_manifest_fixture 4 failure
STRIKE_OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$STRIKE_DIR" node "$REPO_ROOT/scripts/lib/dispatch-strike.js" --task task --json)"
assert_contains "$STRIKE_OUT" '"strikes":2' "strike: the two failures count"
assert_contains "$STRIKE_OUT" '"run-0"' "strike: the failure before the unverified rounds still counts"
assert_contains "$STRIKE_OUT" '"run-4"' "strike: the failure after the unverified rounds still counts"
assert_not_contains "$STRIKE_OUT" '"run-1"' "strike: no_matching_test is skipped whole"
assert_not_contains "$STRIKE_OUT" '"run-2"' "strike: verify_env_error is skipped whole"
assert_not_contains "$STRIKE_OUT" '"run-3"' "strike: verify_inconclusive is skipped whole"
assert_eq "$STRIKE_OUT" '{"rounds":[{"run_id":"run-0","runner":"fixture","status":"failure","commit":null},{"run_id":"run-4","runner":"fixture","status":"failure","commit":null}],"strikes":2}' \
  "strike: unverified manifests are skipped whole (not counted, streak not broken)"

finalize_test
