# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Failure lines from dispatch-hetero: one counted implementer failure, one uncounted
# engine_unavailable, no call on committed, missing stage-event script keeps the exit
# code, and AUTOPILOT_TASK_FAIL_WRITE=0 writes nothing.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID \
  AUTOPILOT_FLEET_TASK AUTOPILOT_TASK_FAIL_WRITE AUTOPILOT_STAGE_EVENT_JS 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
export AUTOPILOT_DISPATCH_USAGE=off
export AUTOPILOT_CODEFORGE_COLLECT=off
export AUTOPILOT_GROK_PROBE=off
export DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
# dispatch-hetero's per-ticket lock lives at /tmp/autopilot-ticket-locks-<uid> by design
# (environment-independent: every dispatcher of one ticket must lock the SAME directory). The
# override seam exists for tests only; without it a suite whose environment cannot write the
# shared /tmp dir dies precondition_failed ("cannot open ticket lock metadata") before any
# failure line is exercised. Same shape as dispatch-hetero-digest-lock.test.sh.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

FLEET_STUB="$TEST_TMP/fleet-stub"
cat > "$FLEET_STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
printf '%s\n' '{"status":"open"}'
exit 0
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB"
export AUTOPILOT_FLEET_BIN="$FLEET_STUB"

TASK_ID="01M9JF50W3QDSR0S8R7F1K98EV"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email fixture
git -C "$SBX" config user.name fixture
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'update repo file\n' > "$PROMPT"

FAKE="$TEST_TMP/stage-event.js"
ARGS="$TEST_TMP/stage-event-args.jsonl"
cat > "$FAKE" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
const dest = process.env.STAGE_EVENT_ARGS;
if (dest) fs.appendFileSync(dest, JSON.stringify(process.argv.slice(2)) + '\n');
process.stdout.write('{"ok":true,"line":"recorded"}\n');
EOF
chmod +x "$FAKE"

reset_args() { rm -f "$ARGS"; }

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

assert_status() {
  local json="$1" expected="$2" label="$3"
  node -e '
    const o = JSON.parse(process.argv[1]);
    if (o.status !== process.argv[2]) {
      console.error("status", JSON.stringify(o.status));
      process.exit(1);
    }
  ' "$json" "$expected" || fail "$label"
}

arg_rows() {
  [ -f "$ARGS" ] || return 0
  cat "$ARGS"
}

assert_one_call() {
  local mode="$1" kind="$2" label="$3"
  local n
  n="$(arg_rows | wc -l | tr -d ' ')"
  assert_eq "$n" "1" "$label call count"
  node -e '
    const row = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").pop());
    const want = process.argv.slice(2);
    const mode = want[0], kind = want[1], task = want[2];
    const flag = mode === "counted" ? "--counted" : "--uncounted";
    const need = ["fail", "--task", task, "--phase", "實作", "--kind", kind, "--engine", "cc-shim/mini", flag];
    for (let i = 0; i < need.length; i++) {
      if (row[i] !== need[i] && !(need[i] === flag && row.includes(flag))) {
        if (!row.includes(need[i]) && need[i] !== flag) {
          console.error("missing", need[i], JSON.stringify(row));
          process.exit(1);
        }
      }
    }
    if (row[0] !== "fail" || !row.includes(flag) || !row.includes("--kind") || row[row.indexOf("--kind") + 1] !== kind) {
      console.error(JSON.stringify(row));
      process.exit(1);
    }
    if (row[row.indexOf("--phase") + 1] !== "實作") process.exit(1);
    if (row[row.indexOf("--task") + 1] !== task) process.exit(1);
    if (row[row.indexOf("--engine") + 1] !== "cc-shim/mini") process.exit(1);
    if (!row.includes("--event")) { console.error("no event flag"); process.exit(1); }
    const ev = row[row.indexOf("--event") + 1] || "";
    if (!ev || ev.startsWith("--")) { console.error("no event"); process.exit(1); }
    const detail = row[row.indexOf("--detail") + 1] || "";
    if (!detail.startsWith("/")) { console.error("detail", detail); process.exit(1); }
  ' "$ARGS" "$mode" "$kind" "$TASK_ID" || fail "$label argv"
}

run_cc() {
  local stub="$1" branch="$2"
  shift 2
  local bindir="$TEST_TMP/bin-$branch"
  mkdir -p "$bindir"
  ln -sfn "$stub" "$bindir/claude"
  local out err rc
  out="$TEST_TMP/out-$branch"
  err="$TEST_TMP/err-$branch"
  set +e
  (cd "$SBX" && env PATH="$bindir:$PATH" \
      STAGE_EVENT_ARGS="$ARGS" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="test-token" \
      AUTOPILOT_STAGE_EVENT_JS="${AUTOPILOT_STAGE_EVENT_JS:-$FAKE}" \
      "$@" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini \
      --branch "$branch" --fleet-task "$TASK_ID" --prompt-file "$PROMPT" --context-window off \
      --timeout 60s) >"$out" 2>"$err"
  rc=$?
  set +e
  RUN_RC="$rc"
  RUN_OUT="$(cat "$out")"
  RUN_ERR="$(cat "$err")"
}

STUB_FAIL="$TEST_TMP/claude-fail"
cat > "$STUB_FAIL" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$STUB_FAIL"

STUB_QUOTA="$TEST_TMP/claude-quota"
cat > "$STUB_QUOTA" <<'EOF'
#!/usr/bin/env bash
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:true,api_error_status:529,terminal_reason:"api_error",result:"overloaded"})+"\n")'
exit 1
EOF
chmod +x "$STUB_QUOTA"

STUB_OK="$TEST_TMP/claude-ok"
cat > "$STUB_OK" <<'EOF'
#!/usr/bin/env bash
printf 'ok\n' > ok.txt
git add ok.txt
git -c user.email=fixture -c user.name=fixture -c core.hooksPath=/dev/null commit -q -m smoke
node -e 'process.stdout.write(JSON.stringify({type:"result",is_error:false,subtype:"success",result:"done"})+"\n")'
exit 0
EOF
chmod +x "$STUB_OK"

# counted: no commit, worker exit 1 -> question_suspected
reset_args
run_cc "$STUB_FAIL" "feat-fail-counted"
assert_eq "$RUN_RC" "1" "counted failure exit"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "question_suspected" "counted failure status"
assert_one_call counted question_suspected "counted question_suspected"
assert_not_contains "$RUN_OUT" "task fail line" "fail line stays off stdout"

# uncounted: engine_unavailable
reset_args
run_cc "$STUB_QUOTA" "feat-fail-uncounted"
assert_eq "$RUN_RC" "1" "engine_unavailable exit"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "engine_unavailable" "engine_unavailable status"
assert_one_call uncounted engine_unavailable "uncounted engine_unavailable"

# success: committed, stage-event not called
reset_args
run_cc "$STUB_OK" "feat-fail-ok"
assert_eq "$RUN_RC" "0" "committed exit"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "committed" "committed status"
assert_eq "$(arg_rows | wc -l | tr -d ' ')" "0" "committed does not call stage-event"

# missing stage-event script: exit code unchanged
reset_args
run_cc "$STUB_FAIL" "feat-fail-missing" AUTOPILOT_STAGE_EVENT_JS="$TEST_TMP/no-such-stage-event.js"
assert_eq "$RUN_RC" "1" "missing script keeps exit 1"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "question_suspected" "missing script keeps status"
assert_eq "$(arg_rows | wc -l | tr -d ' ')" "0" "missing script does not call"
_miss_n="$(printf '%s\n' "$RUN_ERR" | grep -c 'task fail line not written' || true)"
assert_eq "$_miss_n" "1" "missing script is one stderr line"

# kill switch
reset_args
run_cc "$STUB_FAIL" "feat-fail-off" AUTOPILOT_TASK_FAIL_WRITE=0
assert_eq "$RUN_RC" "1" "kill switch keeps exit 1"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "question_suspected" "kill switch keeps status"
assert_eq "$(arg_rows | wc -l | tr -d ' ')" "0" "kill switch does not call"
assert_not_contains "$RUN_ERR" "task fail line" "kill switch is silent"

# --- review-class no_op tests ---

# Helper: run cc-shim with a custom prompt file and capture the stage-event args.
run_cc_prompt() {
  local stub="$1" branch="$2" prompt_file="$3"
  shift 3
  local bindir="$TEST_TMP/bin-$branch"
  mkdir -p "$bindir"
  ln -sfn "$stub" "$bindir/claude"
  local out err rc
  out="$TEST_TMP/out-$branch"
  err="$TEST_TMP/err-$branch"
  set +e
  (cd "$SBX" && env PATH="$bindir:$PATH" \
      STAGE_EVENT_ARGS="$ARGS" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="test-token" \
      AUTOPILOT_STAGE_EVENT_JS="${AUTOPILOT_STAGE_EVENT_JS:-$FAKE}" \
      "$@" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model mini \
      --branch "$branch" --fleet-task "$TASK_ID" --prompt-file "$prompt_file" --context-window off \
      --timeout 60s) >"$out" 2>"$err"
  rc=$?
  set +e
  RUN_RC="$rc"
  RUN_OUT="$(cat "$out")"
  RUN_ERR="$(cat "$err")"
}

# Stub: reviewer no_op with VERDICT: SHIP-AS-IS (exits 0, no commit, prints VERDICT to stdout→LOG)
STUB_REVIEW_NOOP_VERDICT="$TEST_TMP/claude-review-noop-verdict"
cat > "$STUB_REVIEW_NOOP_VERDICT" <<'EOF'
#!/usr/bin/env bash
printf 'VERDICT: SHIP-AS-IS\n'
exit 0
EOF
chmod +x "$STUB_REVIEW_NOOP_VERDICT"

# Stub: reviewer no_op without VERDICT (exits 0, no commit, no VERDICT line)
STUB_REVIEW_NOOP_NO_VERDICT="$TEST_TMP/claude-review-noop-no-verdict"
cat > "$STUB_REVIEW_NOOP_NO_VERDICT" <<'EOF'
#!/usr/bin/env bash
printf 'no changes needed\n'
exit 0
EOF
chmod +x "$STUB_REVIEW_NOOP_NO_VERDICT"

# Prompt with Role: reviewer
PROMPT_REVIEWER="$TEST_TMP/prompt-reviewer.txt"
printf 'Role: reviewer\nReview the branch and report.\n' > "$PROMPT_REVIEWER"

# Prompt without Role: reviewer (plain implementer prompt)
PROMPT_PLAIN="$TEST_TMP/prompt-plain.txt"
printf 'Implement the feature described here.\n' > "$PROMPT_PLAIN"

# (a) Review-class (Role: reviewer in brief) + no_op stub + log has VERDICT → review call, no fail
reset_args
run_cc_prompt "$STUB_REVIEW_NOOP_VERDICT" "feat-review-noop-verdict" "$PROMPT_REVIEWER"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "no_op" "review no_op status"
_n_rows="$(arg_rows | wc -l | tr -d ' ')"
assert_eq "$_n_rows" "1" "review no_op: one stage-event call"
_review_arg="$(arg_rows | tail -n 1)"
node -e '
  const row = JSON.parse(process.argv[1]);
  if (row[0] !== "review") { console.error("expected review, got", row[0]); process.exit(1); }
  if (!row.includes("--verdict")) { console.error("no --verdict"); process.exit(1); }
  if (row[row.indexOf("--verdict") + 1] !== "SHIP-AS-IS") { console.error("verdict wrong:", row[row.indexOf("--verdict")+1]); process.exit(1); }
  if (row.includes("fail")) { console.error("unexpected fail in args"); process.exit(1); }
' "$_review_arg" || fail "review no_op verdict call"

# (b) Negative control: no Role: reviewer in brief → fail line (not review)
reset_args
run_cc_prompt "$STUB_REVIEW_NOOP_VERDICT" "feat-review-noop-no-role" "$PROMPT_PLAIN"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "no_op" "no-role no_op status"
_n_rows_b="$(arg_rows | wc -l | tr -d ' ')"
assert_eq "$_n_rows_b" "1" "no-role no_op: one stage-event call"
_norole_arg="$(arg_rows | tail -n 1)"
node -e '
  const row = JSON.parse(process.argv[1]);
  if (row[0] !== "fail") { console.error("expected fail, got", row[0]); process.exit(1); }
' "$_norole_arg" || fail "no-role no_op writes fail not review"

# (c) Review-class (Role: reviewer) but log has no VERDICT → fail line (not review)
reset_args
run_cc_prompt "$STUB_REVIEW_NOOP_NO_VERDICT" "feat-review-noop-no-verdict" "$PROMPT_REVIEWER"
JSON="$(last_json "$RUN_OUT")"
assert_status "$JSON" "no_op" "reviewer no-verdict no_op status"
_n_rows_c="$(arg_rows | wc -l | tr -d ' ')"
assert_eq "$_n_rows_c" "1" "reviewer no-verdict: one stage-event call"
_noVerdict_arg="$(arg_rows | tail -n 1)"
node -e '
  const row = JSON.parse(process.argv[1]);
  if (row[0] !== "fail") { console.error("expected fail, got", row[0]); process.exit(1); }
' "$_noVerdict_arg" || fail "reviewer no-verdict writes fail not review"

finalize_test
